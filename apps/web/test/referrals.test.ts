/**
 * Referrals, one level (T-662, migration 079), through the real routes, pages and SQL against a real Postgres (PGlite)
 * with every migration applied. Faked: which user the Supabase session says is signed in, Supabase Auth's sign-in
 * email, the admin guard's answer (adminGuard.test.ts covers the guard itself), and the network (nothing leaves).
 * Every person here is fictional.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { renderToStaticMarkup } from "react-dom/server";
import { makePgDb, type PgDb } from "./pgDb";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
vi.mock("@/lib/admin", async (orig) => ({ ...(await orig<typeof import("@/lib/admin")>()), requireAdminMember: vi.fn() }));
const browserCookies = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({
    get: (name: string) => (browserCookies.has(name) ? { name, value: browserCookies.get(name)! } : undefined),
    getAll: () => [...browserCookies].map(([name, value]) => ({ name, value })),
    set() {},
    delete() {},
  }),
}));
vi.mock("next/navigation", async (orig) => ({
  ...(await orig<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: () => undefined }),
}));
vi.mock("next/image", () => ({
  default: ({ alt = "", src }: { alt?: string; src: unknown }) => `<img alt="${alt}" src="${String(src)}" />`,
}));

import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { requireAdminMember } from "@/lib/admin";
import { GET as referralLink } from "@/app/r/[code]/route";
import { GET as portalInviteRoute } from "@/app/api/portal/invite/route";
import { POST as claimRoute } from "@/app/api/freeday/route";
import FreeDayPage from "@/app/freeday/page";
import { POST as applyRoute } from "@/app/api/portal/application/route";
import { POST as driRoute } from "@/app/api/portal/referrals/dri/route";
import { DELETE as inviteDelete, PATCH as invitePatch, POST as invitePost } from "@/app/api/portal/referrals/invites/route";
import { GET as ledgerCsvRoute, POST as attributeRoute } from "@/app/api/admin/referrals/route";
import ReferralsPage from "@/app/portal/referrals/page";
import AdminReferralsPage from "@/app/admin/(staff)/referrals/page";
import { ensureReferralCode, readLedger, readReferralHub, readReferralCookie, referralCookieValue } from "@/lib/referralsData";
import { codeCandidates, creditFor, csvCell, leaderboard, safeReferralTarget } from "@/lib/referrals";

const USERS = {
  ana: "00000000-0000-4000-8000-0000000000a1", // hub friend, in the directory; refers
  ben: "00000000-0000-4000-8000-0000000000b2", // cold desk; refers
  lee: "00000000-0000-4000-8000-0000000000c3", // lapsed: may not refer
  fran: "00000000-0000-4000-8000-0000000000f4", // came through Ana's link
};
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

let db: PgDb;
let signedIn: { id: string; email: string } | null = null;

beforeEach(async () => {
  vi.clearAllMocks();
  browserCookies.clear();
  db = await makePgDb();
  await db.exec(`
    insert into auth.users (id, email) values
      ('${USERS.ana}', 'ana@example.test'), ('${USERS.ben}', 'ben@example.test'),
      ('${USERS.lee}', 'lee@example.test'), ('${USERS.fran}', 'fran@example.test');
    insert into members (id, name, email, member_type, disabled, supabase_user_id, show_in_directory) values
      (1, 'Ana Sample', 'ana@example.test', 'hub_friend', false, '${USERS.ana}', true),
      (2, 'Ben Sample', 'ben@example.test', 'cold_desk', false, '${USERS.ben}', false),
      (3, 'Dee Gone', 'dee@example.test', 'hub_friend', true, null, false),
      (4, 'Lee Lapsed', 'lee@example.test', 'day_pass', false, '${USERS.lee}', false);
    select setval('members_id_seq', 100);
    insert into member_referral_codes (member_id, code) values (1, 'ana'), (2, 'ben'), (3, 'dee');`);
  signedIn = null;
  vi.mocked(createServiceClient).mockReturnValue({ ...db, auth: { signInWithOtp: async () => ({ error: null }) } } as never);
  vi.mocked(createClient).mockImplementation(async () => ({
    auth: { getUser: async () => ({ data: { user: signedIn }, error: null }) },
    from: db.from,
  }) as never);
  (globalThis as { __regenhubStagingOutbox?: unknown[] }).__regenhubStagingOutbox = [];
  vi.stubEnv("EMAIL_PROVIDER", "outbox");
  vi.stubEnv("EMAIL_FROM", "RegenHub <hello@regenhub.test>");
  vi.stubEnv("TECHNE_STAGING_STANDIN", "1");
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://preview.test");
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
  vi.stubGlobal("fetch", vi.fn(async (url: unknown) => { throw new Error(`unexpected network call: ${String(url)}`); }));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await db.close();
});

const as = (who: keyof typeof USERS | null) => {
  signedIn = who ? { id: USERS[who], email: `${who}@example.test` } : null;
};
const json = (method: string, body: unknown, cookie?: string) => new Request("https://preview.test/api", {
  method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
});
const visit = (path: string) => referralLink(new Request(`https://preview.test${path}`),
  { params: Promise.resolve({ code: decodeURIComponent(path.split("?")[0].split("/")[2]) }) });
const referralsOf = () => db.sql<{ referrer_member_id: number; referred_email: string; source: string; status: string; converted_at: string | null }>(
  "select referrer_member_id, referred_email, source, status, converted_at from referrals order by id");

describe("migration 079", () => {
  it("runs clean on a database before it, and refuses a self-referral and a bad code", async () => {
    const fresh = await makePgDb({ before: "079" });
    await fresh.exec(await readFile(new URL("../../../supabase/migrations/079_referrals.sql", import.meta.url), "utf8"));
    await fresh.exec(`insert into members (id, name, email) values (1, 'A', 'a@example.test'), (2, 'B', 'b@example.test')`);
    await expect(fresh.exec(`insert into member_referral_codes (member_id, code) values (1, 'A')`)).rejects.toThrow(/check/);
    await expect(fresh.exec(`insert into member_referral_codes (member_id, code) values (1, 'x')`)).rejects.toThrow(/check/);
    await expect(fresh.exec(`insert into referrals (referrer_member_id, referred_email, source) values (1, 'a@example.test', 'manual')`))
      .rejects.toThrow(/themselves/);
    await expect(fresh.exec(`insert into referrals (referrer_member_id, referred_email, referred_member_id, source)
      values (1, 'other@example.test', 1, 'manual')`)).rejects.toThrow(/themselves|referrals_not_self/);
    // A brought B, so B can't be credited for A.
    await fresh.exec(`insert into referrals (referrer_member_id, referred_email, source) values (1, 'b@example.test', 'manual')`);
    await expect(fresh.exec(`insert into referrals (referrer_member_id, referred_email, source) values (2, 'a@example.test', 'manual')`))
      .rejects.toThrow(/other way/);
    await fresh.close();
  }, 300_000); // builds a second database from the migrations
});

describe("/r/<code>", () => {
  it("keeps a known code in an HttpOnly, SameSite=Lax, 30-day cookie and lands on the free day", async () => {
    const res = await visit("/r/ana");
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("/freeday");
    const cookie = res.headers.get("set-cookie") ?? "";
    // The code, when the link was followed, and a signature: nobody can backdate a visit.
    const value = /^rh_ref=([^;]+);/.exec(cookie)![1];
    expect(readReferralCookie(decodeURIComponent(value))).toMatchObject({ code: "ana" });
    expect(readReferralCookie(decodeURIComponent(value).replace(/\.(\d+)\./, (_m, t) => `.${Number(t) - 86_400}.`))).toBeNull();
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=lax/i);
    expect(cookie).toMatch(/Max-Age=2592000/);
    expect(cookie).toMatch(/Secure/i);
    expect((await visit("/r/ANA")).headers.get("set-cookie")).toMatch(/^rh_ref=ana\./);
    // A second click keeps the first visit time.
    const firstVisit = Date.now() - 3 * DAY;
    const again = await referralLink(new Request("https://preview.test/r/ana", {
      headers: { cookie: `rh_ref=${referralCookieValue("ana", new Date(firstVisit))}` } }), { params: Promise.resolve({ code: "ana" }) });
    const kept = /^rh_ref=([^;]+);/.exec(again.headers.get("set-cookie") ?? "")![1];
    expect(readReferralCookie(decodeURIComponent(kept))!.visitedAt.getTime()).toBe(Math.floor(firstVisit / 1000) * 1000);
    // …and the cookie lives only as long as that visit counts: 27 days left, not a fresh 30.
    const age = Number(/Max-Age=(\d+)/i.exec(again.headers.get("set-cookie") ?? "")![1]);
    expect(Math.abs(age - 27 * 86_400)).toBeLessThan(5);
  });

  it("sends only to the four listed paths; anything else, other sites included, goes to /freeday", async () => {
    for (const to of ["/membership", "/apply", "/", "/freeday"]) {
      expect((await visit(`/r/ana?to=${encodeURIComponent(to)}`)).headers.get("location")).toBe(to);
    }
    for (const to of ["https://evil.com", "//evil.com", "/\\evil.com", "/membership/../x", "/membership?x=1", " /apply", "javascript:alert(1)"]) {
      expect((await visit(`/r/ana?to=${encodeURIComponent(to)}`)).headers.get("location"), to).toBe("/freeday");
    }
    expect(safeReferralTarget("https://evil.com/membership")).toBe("/freeday");
  });

  it("an unknown, malformed or disabled member's code sets no cookie", async () => {
    for (const path of ["/r/nobody", "/r/dee", `/r/${encodeURIComponent("../evil")}`, "/r/a"]) {
      const res = await visit(path);
      expect(res.headers.get("location"), path).toBe("/freeday");
      expect(res.headers.get("set-cookie"), path).toBeNull();
    }
  });
});

describe("capture: free day and application", () => {
  const claim = (email: string, cookie?: string) => claimRoute(json("POST",
    { name: "Fran Friend", email, about: "Building a garden map.", why_join: "To meet people." }, cookie));

  it("a free day through Ana's link is Ana's but waits for review, and a later application through Ben's link doesn't move it", async () => {
    // S-02: /r/<code> codes are first names, so anyone can follow one. The link credits; it never approves, and the
    // questions stay required.
    const bare = await claimRoute(json("POST", { name: "Fran Friend", email: "fran@example.test" }, `rh_ref=${referralCookieValue("ana")}`));
    expect(bare.status).toBe(400);
    expect(bare.headers.get("set-cookie")).toBeNull(); // kept: it credits the real request
    const first = await claim("fran@example.test", `rh_ref=${referralCookieValue("ana")}`);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ submitted: true, status: "pending" });
    // Used once, then dropped: a shared device doesn't go on crediting Ana.
    expect(first.headers.get("set-cookie")).toMatch(/^rh_ref=;.*Max-Age=0/i);
    expect(await db.sql("select status, invited_by_member_id, approved_by, day_code_id from free_day_claims where email = 'fran@example.test'"))
      .toEqual([{ status: "pending", invited_by_member_id: null, approved_by: null, day_code_id: null }]);
    expect(await referralsOf()).toMatchObject([{ referrer_member_id: 1, referred_email: "fran@example.test", source: "free_day", status: "invited" }]);

    as("fran");
    const res = await applyRoute(json("POST", { name: "Fran Friend", about: "Maps", how_found: "Ana" }, `theme=x; rh_ref=${referralCookieValue("ben")}`));
    expect(res.status).toBe(200);
    await db.rpc("refresh_referrals"); // statuses are brought up to date when the hub or the ledger is read
    expect(await referralsOf()).toMatchObject([{ referrer_member_id: 1, source: "free_day", status: "applied" }]);
  });

  it("bridges legacy ?ref=<invite_code> claims into referrals and unifies /api/portal/invite to /r/<code>", async () => {
    await db.exec(`update members set is_coop_member = true, invite_code = 'ANALEG01' where id = 1`);
    // /api/portal/invite hands out the canonical /r/ana link (same code as /portal/referrals).
    as("ana");
    const inviteRes = await portalInviteRoute();
    expect(inviteRes.status).toBe(200);
    expect(await inviteRes.json()).toMatchObject({ referral_code: "ana", invite_url: "https://preview.test/r/ana" });
    as(null);

    // /freeday through /r/ana names Ana, but promises no approval and asks the questions (S-02).
    browserCookies.set("rh_ref", referralCookieValue("ana"));
    const referredHtml = renderToStaticMarkup(await FreeDayPage({ searchParams: Promise.resolve({}) }));
    expect(referredHtml).toContain("Referred by ");
    expect(referredHtml).toContain(">Ana<");
    expect(referredHtml).not.toContain("Invited by ");
    expect(referredHtml).not.toContain("pre-approved");
    expect(referredHtml).toContain('id="about"');
    expect(referredHtml).toContain('id="why_join"');
    browserCookies.clear();

    // A disabled referrer's link names nobody.
    browserCookies.set("rh_ref", referralCookieValue("dee"));
    const disabledHtml = renderToStaticMarkup(await FreeDayPage({ searchParams: Promise.resolve({}) }));
    expect(disabledHtml).not.toMatch(/Invited by |Referred by /);
    expect(disabledHtml).toContain('id="about"');
    browserCookies.clear();

    // The old ?ref= link of an active co-op member is the one invite that pre-approves: questions hidden.
    const legacyHtml = renderToStaticMarkup(await FreeDayPage({ searchParams: Promise.resolve({ ref: "analeg01" }) }));
    expect(legacyHtml).toContain("Invited by ");
    expect(legacyHtml).toContain("pre-approved");
    expect(legacyHtml).not.toContain('id="about"');

    // Legacy invite_code submission without rh_ref cookie still auto-approves AND records a referral.
    const legacy = await claimRoute(json("POST", { name: "Nora Legacy", email: "nora@example.test", invite_code: "ANALEG01" }));
    expect(legacy.status).toBe(200);
    expect(await legacy.json()).toMatchObject({ submitted: true, status: "reserved" });
    expect(await referralsOf()).toMatchObject([{ referrer_member_id: 1, referred_email: "nora@example.test", source: "free_day" }]);

    // One referrer per claim: an old ?ref= link with Ben's /r/ cookie in the browser credits Ana, whose link it is,
    // and Ben's cookie is done with.
    const both = await claimRoute(json("POST", { name: "Olga Both", email: "olga@example.test", invite_code: "ANALEG01" },
      `rh_ref=${referralCookieValue("ben")}`));
    expect(both.headers.get("set-cookie")).toMatch(/^rh_ref=;.*Max-Age=0/i);
    expect(await db.sql("select invited_by_member_id from free_day_claims where email = 'olga@example.test'"))
      .toEqual([{ invited_by_member_id: 1 }]);
    expect((await referralsOf()).find((r) => r.referred_email === "olga@example.test")).toMatchObject({ referrer_member_id: 1 });

    // Someone the hub knew before the old link (on the list since an hour ago) earns no credit.
    await db.exec(`insert into interests (email, created_at) values ('pat@example.test', now() - interval '1 hour')`);
    await claimRoute(json("POST", { name: "Pat Known", email: "pat@example.test", invite_code: "ANALEG01" }));
    expect((await referralsOf()).some((r) => r.referred_email === "pat@example.test")).toBe(false);
  });

  it("a disabled co-op member's old invite code approves nothing", async () => {
    await db.exec(`update members set is_coop_member = true, invite_code = 'DEELEG01' where id = 3`);
    const bad = await claimRoute(json("POST", { name: "Uma Late", email: "uma@example.test", invite_code: "DEELEG01" }));
    expect(bad.status).toBe(400);
    // A form that showed the invite before Dee was disabled: review, never a door code.
    const late = await claimRoute(json("POST", { name: "Uma Late", email: "uma@example.test", invite_code: "DEELEG01", invited: true }));
    expect(await late.json()).toMatchObject({ submitted: true, status: "pending" });
    expect(await db.sql("select status, invited_by_member_id, day_code_id from free_day_claims where email = 'uma@example.test'"))
      .toEqual([{ status: "pending", invited_by_member_id: null, day_code_id: null }]);
  });

  it("a form shown as invited whose link lapsed before Send waits for review instead of asking for hidden answers", async () => {
    const res = await claimRoute(json("POST", { name: "Quinn Late", email: "quinn@example.test", invited: true },
      `rh_ref=${referralCookieValue("dee")}`));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ submitted: true, status: "pending" });
    // An old ?ref= link whose member left between page load and Send: review too, not "Invalid invite link".
    const gone = await claimRoute(json("POST", { name: "Sid Late", email: "sid@example.test", invite_code: "NOSUCH01", invited: true }));
    expect(await gone.json()).toMatchObject({ submitted: true, status: "pending" });
    // A cookie gone by Send (expired, or cleared by another tab): review too. The flag never approves.
    expect(await (await claimRoute(json("POST", { name: "Tom Gone", email: "tom@example.test", invited: true }))).json())
      .toMatchObject({ submitted: true, status: "pending" });
    // Without the flag, the questions are still required.
    expect((await claimRoute(json("POST", { name: "Ray Plain", email: "ray@example.test" }))).status).toBe(400);
  });

  it("a member through their own link: answered like anyone, no claim and no referral", async () => {
    const selfAttempt = await claim("ana@example.test", `rh_ref=${referralCookieValue("ana")}`);
    // The answer never depends on the email typed (no telling who is a member), and a member gets no free day.
    expect(selfAttempt.status).toBe(200);
    expect(await selfAttempt.json()).toMatchObject({ submitted: true, status: "pending" });
    expect(await db.sql("select id from free_day_claims where email = 'ana@example.test'")).toEqual([]);
    expect(await referralsOf()).toEqual([]);
  });

  it("an application through a link is recorded too", async () => {
    as("fran");
    expect((await applyRoute(json("POST", { name: "Fran Friend", about: "Maps" }, `rh_ref=${referralCookieValue("ben")}`))).status).toBe(200);
    expect(await referralsOf()).toMatchObject([{ referrer_member_id: 2, source: "application" }]);
  });

  it("a member can't refer themselves; a bad cookie or a failing record never fails the claim", async () => {
    expect((await db.rpc("record_referral", { p_code: "ana", p_email: "ANA@example.test", p_name: "Ana", p_source: "free_day" })).data).toBeNull();
    expect((await claim("gus@example.test", "rh_ref=..%2Fevil")).status).toBe(200);
    db.beforeNextWrite("rpc:record_referral", () => { throw new Error("database down"); });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = await claim("hal@example.test", `rh_ref=${referralCookieValue("ana")}`);
    expect(failed.status).toBe(200);
    expect(failed.headers.get("set-cookie")).toBeNull(); // kept: the next save tries again (it approves nothing)
    // A tampered cookie (another code under Ana's signature) records nothing.
    const forged = referralCookieValue("ana").replace(/^ana\./, "ben.");
    expect((await claim("ivy@example.test", `rh_ref=${forged}`)).status).toBe(200);
    expect(await db.sql("select email from free_day_claims order by id"))
      .toEqual([{ email: "gus@example.test" }, { email: "hal@example.test" }, { email: "ivy@example.test" }]);
    expect(await referralsOf()).toEqual([]);
  });
});

describe("status and credit", () => {
  it("follows the person: came in, member (converted once), left; one level only", async () => {
    await db.rpc("record_referral", { p_code: "ana", p_email: "fran@example.test", p_name: "Fran Friend", p_source: "free_day" });
    await db.exec(`insert into free_day_claims (email, name, status, activated_at) values ('fran@example.test', 'Fran Friend', 'activated', now())`);
    await db.rpc("refresh_referrals");
    expect((await referralsOf())[0].status).toBe("visited");

    // Fran becomes a member row; she refers Gus. Both referrals were made 50 days ago.
    await db.exec(`insert into members (id, name, email, member_type, supabase_user_id) values
      (5, 'Fran Friend', 'fran@example.test', 'day_pass', '${USERS.fran}')`);
    const fran = await ensureReferralCode(db as never, { id: 5, name: "Fran Friend" });
    expect(fran).toBe("fran");
    await db.rpc("record_referral", { p_code: fran, p_email: "gus@example.test", p_name: "Gus Guest", p_source: "free_day" });
    await db.exec(`update referrals set attributed_at = '${ago(50)}'`);
    // Fran joins on a $50 plan, Gus on a desk. Ana earns on Fran only.
    await db.exec(`insert into members (id, name, email, member_type) values (6, 'Gus Guest', 'gus@example.test', 'hot_desk');
      insert into subscriptions (id, member_id, plan_key, monthly_cents, net_cents, status, stripe_subscription_id, stripe_customer_id, stripe_price_id, created_at) values
        (50, 5, 'member_2day', 5000, 5000, 'active', 'sub_f', 'cus_f', 'price_x', '${ago(40)}'),
        (60, 6, 'hot_desk', 25000, 25000, 'active', 'sub_g', 'cus_g', 'price_x', '${ago(5)}');`);

    const ledger = await readLedger(db as never);
    const byReferrer = Object.fromEntries(ledger.summary.map((s) => [s.referrer, s]));
    expect(byReferrer["Ana Sample"]).toMatchObject({ referrals: 1, members: 1, monthlyCents: 1000 });
    expect(byReferrer["Fran Friend"]).toMatchObject({ referrals: 1, members: 1, monthlyCents: 5000 });
    const franRow = ledger.rows.find((r) => r.email === "fran@example.test")!;
    expect(franRow.status).toBe("active_member");
    expect(franRow.credit).toMatchObject({ state: "earning", monthlyCents: 1000, monthsCredited: 2 });
    const converted = franRow.convertedAt;
    const [{ created_at }] = await db.sql<{ created_at: string }>("select created_at from subscriptions where id = 50");
    expect(converted).toBe(created_at); // the subscription's start

    // Fran leaves: Ana's credit drops to 0 and the conversion date stays.
    await db.exec(`update subscriptions set status = 'canceled', canceled_at = now() where id = 50`);
    const after = (await readLedger(db as never)).rows.find((r) => r.email === "fran@example.test")!;
    expect(after.status).toBe("churned");
    expect(after.convertedAt).toBe(converted);
    expect(after.credit).toMatchObject({ state: "churned", monthlyCents: 0, monthsCredited: 2, accruedCents: 2000 });
  });

  it("a member who joins and leaves between two page loads still converted (stamped by the subscription itself)", async () => {
    await db.rpc("record_referral", { p_code: "ana", p_email: "bo@example.test", p_name: "Bo", p_source: "free_day" });
    await db.exec(`update referrals set attributed_at = '${ago(60)}';
      insert into members (id, name, email, member_type) values (8, 'Bo Brief', 'bo@example.test', 'day_pass');
      insert into subscriptions (id, member_id, plan_key, monthly_cents, status, stripe_subscription_id, stripe_customer_id, stripe_price_id, created_at)
        values (80, 8, 'member_2day', 5000, 'active', 'sub_b', 'cus_b', 'price_x', '${ago(50)}');
      update subscriptions set status = 'canceled', canceled_at = '${ago(10)}' where id = 80;`);
    const row = (await readLedger(db as never)).rows[0];
    expect(row).toMatchObject({ status: "churned", referredMemberId: 8 });
    expect(row.credit).toMatchObject({ monthsCredited: 2, accruedCents: 2000, monthlyCents: 0 });
  });

  it("a link brings in someone new: not an existing member, nobody we knew before, no earlier subscription", async () => {
    const rec = (email: string) => db.rpc("record_referral", { p_code: "ana", p_email: email, p_name: "X", p_source: "free_day" });
    await db.exec(`insert into members (id, name, email, member_type) values (9, 'Paid Before', 'paid@example.test', 'day_pass');
      insert into subscriptions (member_id, plan_key, monthly_cents, status, stripe_subscription_id, stripe_customer_id, stripe_price_id, canceled_at)
        values (9, 'member_2day', 5000, 'canceled', 'sub_p', 'cus_p', 'price_x', now());
      insert into interests (email, name, created_at) values ('old@example.test', 'Old', '${ago(30)}'), ('new@example.test', 'New', now());`);
    expect((await rec("ben@example.test")).data).toBeNull(); // a cold desk member
    expect((await rec("paid@example.test")).data).toBeNull(); // had a subscription
    expect((await rec("old@example.test")).data).toBeNull(); // on the list a month ago
    expect((await rec("new@example.test")).data).not.toBeNull(); // joined the list just now, through the link
    await db.exec(`insert into members (id, name, email, member_type, created_at) values (11, 'Pass Buyer', 'dp@example.test', 'day_pass', '${ago(30)}');
      insert into email_log (email, kind, subject, provider, status, sent_at) values ('lapsed@example.test', 'free_day_approved', 'x', 'outbox', 'sent', '${ago(100)}');
      insert into techne_people (did, handle, name, email, email_confirmed, first_seen) values ('did:plc:t', 't.techne.town', 'T', 'later@example.test', true, '${ago(3)}');`);
    expect((await rec("dp@example.test")).data).toBeNull(); // a day-pass member row from before
    expect((await rec("lapsed@example.test")).data).toBeNull(); // we mailed them months ago (a lapsed free day, reopened)
    // Signed in with Techne 3 days ago: known if they followed the link yesterday, new if they followed it 5 days ago.
    const recAt = (visitedDaysAgo: number) => db.rpc("record_referral",
      { p_code: "ana", p_email: "later@example.test", p_name: "L", p_source: "free_day", p_visited_at: ago(visitedDaysAgo) });
    expect((await recAt(1)).data).toBeNull();
    expect((await recAt(5)).data).not.toBeNull();

    // A subscription started before a link referral doesn't convert it; a hand-recorded one may predate its record.
    await db.exec(`insert into members (id, name, email, member_type) values (10, 'Early', 'new@example.test', 'day_pass');
      insert into subscriptions (member_id, plan_key, monthly_cents, status, stripe_subscription_id, stripe_customer_id, stripe_price_id, created_at)
        values (10, 'member_2day', 5000, 'active', 'sub_e', 'cus_e', 'price_x', '${ago(20)}');`);
    expect((await readLedger(db as never)).rows[0]).toMatchObject({ convertedAt: null, credit: { monthlyCents: 0 } });
    await db.exec(`update referrals set source = 'manual'`);
    expect((await readLedger(db as never)).rows[0]).toMatchObject({ status: "active_member", credit: { monthlyCents: 1000 } });
  });

  it("20% for 12 months: of what they pay, ending after 12 months, nothing while late or gone", () => {
    const now = new Date("2027-03-15T12:00:00Z");
    const base = { rateBps: 2000, months: 12, now };
    const active = (from: string, monthly = 5000, net: number | null = null) =>
      ({ status: "active", monthly_cents: monthly, net_cents: net, created_at: from });
    expect(creditFor({ ...base, convertedAt: null, subs: [active("2027-03-01T00:00:00Z")] })).toMatchObject({ state: "none", monthlyCents: 0 });
    expect(creditFor({ ...base, convertedAt: "2027-03-01T00:00:00Z", subs: [active("2027-03-01T00:00:00Z")] }))
      .toMatchObject({ state: "earning", monthlyCents: 1000, monthsCredited: 1, accruedCents: 1000 });
    // A discount: 20% of what they actually pay.
    expect(creditFor({ ...base, convertedAt: "2027-03-01T00:00:00Z", subs: [active("2027-03-01T00:00:00Z", 5000, 2500)] }).monthlyCents).toBe(500);
    // Month 12 still pays; after 12 months nothing more.
    expect(creditFor({ ...base, convertedAt: "2026-04-01T00:00:00Z", subs: [active("2026-04-01T00:00:00Z")] }))
      .toMatchObject({ state: "earning", monthlyCents: 1000, monthsCredited: 12 });
    expect(creditFor({ ...base, convertedAt: "2026-03-01T00:00:00Z", subs: [active("2026-03-01T00:00:00Z")] }))
      .toMatchObject({ state: "ended", monthlyCents: 0, monthsCredited: 12, accruedCents: 12000, endsAt: "2027-03-01T00:00:00.000Z" });
    // Past due since Feb 1: January counts, February and March don't.
    expect(creditFor({ ...base, convertedAt: "2027-01-01T00:00:00Z",
      subs: [{ status: "past_due", monthly_cents: 5000, created_at: "2027-01-01T00:00:00Z", past_due_since: "2027-02-01T00:00:00Z" }] }))
      .toMatchObject({ state: "paused", monthlyCents: 0, monthsCredited: 2 }); // Jan 1 and Feb 1 (the day it went late)
    expect(creditFor({ ...base, convertedAt: "2026-12-01T00:00:00Z",
      subs: [{ status: "canceled", monthly_cents: 5000, created_at: "2026-12-01T00:00:00Z", canceled_at: "2027-02-10T00:00:00Z" }] }))
      .toMatchObject({ state: "churned", monthlyCents: 0, monthsCredited: 3, accruedCents: 3000 });
    // Left in January, back in March: the gap earns nothing.
    expect(creditFor({ ...base, convertedAt: "2026-12-01T00:00:00Z", subs: [
      { status: "canceled", monthly_cents: 5000, created_at: "2026-12-01T00:00:00Z", canceled_at: "2027-01-10T00:00:00Z" },
      active("2027-03-01T00:00:00Z"),
    ] })).toMatchObject({ state: "earning", monthsCredited: 3, accruedCents: 3000 }); // Dec, Jan, Mar
    // A checkout left `incomplete` never paid: no credit months, and it isn't "late".
    // (Paid from Jan 1, left Jan 20, now partway through a new checkout: one month earned, not paying now.)
    expect(creditFor({ ...base, convertedAt: "2027-01-01T00:00:00Z", subs: [
      { status: "canceled", monthly_cents: 5000, created_at: "2027-01-01T00:00:00Z", canceled_at: "2027-01-20T00:00:00Z" },
      { status: "incomplete", monthly_cents: 5000, created_at: "2027-03-10T00:00:00Z", updated_at: "2027-03-14T00:00:00Z" },
    ] })).toMatchObject({ state: "churned", monthlyCents: 0, monthsCredited: 1, accruedCents: 1000 });
    // Unpaid with no dates: paid until its last update.
    expect(creditFor({ ...base, convertedAt: "2027-01-01T00:00:00Z", subs: [{ status: "unpaid", monthly_cents: 5000,
      created_at: "2027-01-01T00:00:00Z", updated_at: "2027-01-20T00:00:00Z" }] })).toMatchObject({ state: "paused", monthsCredited: 1 });
    // Jan 31 + 1 month is the end of February.
    expect(creditFor({ ...base, months: 1, convertedAt: "2027-01-31T00:00:00Z", subs: [active("2027-01-31T00:00:00Z")] }).endsAt).toBe("2027-02-28T00:00:00.000Z");
  });

  it("codes are readable: a first name, then an initial, then numbers", async () => {
    expect(codeCandidates("Ana Sample").slice(0, 3)).toEqual(["ana", "ana-s", "ana-2"]);
    expect(codeCandidates("Zoë")[0]).toBe("zoe");
    expect(codeCandidates("J")[0]).toBe("member-j");
    await db.exec(`insert into members (id, name, email) values (7, 'Ana Other', 'ana2@example.test')`);
    expect(await ensureReferralCode(db as never, { id: 7, name: "Ana Other" })).toBe("ana-o");
    expect(await ensureReferralCode(db as never, { id: 7, name: "Ana Other" })).toBe("ana-o");
  });
});

describe("the member's page: privacy and ownership", () => {
  async function world() {
    await db.exec(`insert into referrals (id, referrer_member_id, referred_email, referred_name, source) values
        (10, 1, 'fran@example.test', 'Fran Friend', 'free_day'), (11, 2, 'gus@example.test', 'Gus Guest', 'manual');
      insert into referral_warm_invites (member_id, invitee_name, invitee_contact) values (1, 'Priya Private', 'priya@example.test');`);
  }

  it("the leaderboard and page show counts, the viewer's own people, and never anyone's email or private list", async () => {
    await world();
    const hub = await readReferralHub(db as never, { id: 2, name: "Ben Sample", listed: false });
    expect(hub.code).toBe("ben");
    expect(hub.mine.map((r) => r.name)).toEqual(["Gus Guest"]);
    expect(hub.invites).toEqual([]);
    expect(hub.board.map((r) => [r.name, r.invited, r.mine])).toEqual([["Ana Sample", 1, false], ["Ben S.", 1, true]]);
    const wire = JSON.stringify(hub);
    expect(wire).not.toMatch(/@/);
    expect(wire).not.toMatch(/Fran|Priya/);

    as("ben");
    const html = renderToStaticMarkup(await ReferralsPage());
    expect(html).toContain("https://preview.test/r/ben");
    expect(html).toContain("https://preview.test/r/ben?to=/membership");
    expect(html).toContain('data-testid="referral-qr"');
    expect(html).toContain("Gus Guest");
    expect(html).not.toMatch(/Fran|Priya|@example\.test/);
  });

  it("shows a concise 5-step DRI welcome checklist preview when the member has 0 referrals", async () => {
    as("ana");
    const html = renderToStaticMarkup(await ReferralsPage());
    expect(html).toContain('data-testid="dri-preview"');
    for (const step of ["Welcomed", "Door code set", "Profile complete", "Joined chat", "First event"]) {
      expect(html).toContain(step);
    }
  });

  it("a lapsed member or someone signed out gets no referral page or routes", async () => {
    as("lee");
    expect(renderToStaticMarkup(await ReferralsPage())).toContain('data-testid="referrals-members-only"');
    expect((await driRoute(json("POST", { id: 10, step: "welcomed", done: true }))).status).toBe(403);
    as(null);
    expect((await invitePost(json("POST", { name: "X" }))).status).toBe(401);
  });

  it("DRI steps: only on your own referrals", async () => {
    await world();
    as("ben");
    expect((await driRoute(json("POST", { id: 10, step: "welcomed", done: true }))).status).toBe(404);
    as("ana");
    expect((await driRoute(json("POST", { id: 10, step: "nonsense", done: true }))).status).toBe(400);
    expect((await driRoute(json("POST", { id: 10, step: "welcomed", done: true }))).status).toBe(200);
    expect((await driRoute(json("POST", { id: 10, step: "door_code", done: true }))).status).toBe(200);
    expect((await driRoute(json("POST", { id: 10, step: "door_code", done: false }))).status).toBe(200);
    const [row] = await db.sql<{ dri_welcomed_at: string | null; dri_door_code_at: string | null }>(
      "select dri_welcomed_at, dri_door_code_at from referrals where id = 10");
    expect(row.dri_welcomed_at).not.toBeNull();
    expect(row.dri_door_code_at).toBeNull();
    expect((await db.sql("select dri_welcomed_at from referrals where id = 11"))[0].dri_welcomed_at).toBeNull();
  });

  it("warm invites: add, mark, remove your own; someone else's answers 404", async () => {
    as("ana");
    expect((await invitePost(json("POST", { name: "Quinn Friend", contact: "via Signal" }))).status).toBe(200);
    const [{ id }] = await db.sql<{ id: number }>("select id from referral_warm_invites where invitee_name = 'Quinn Friend'");
    as("ben");
    expect((await invitePatch(json("PATCH", { id, status: "invited" }))).status).toBe(404);
    expect((await inviteDelete(json("DELETE", { id }))).status).toBe(404);
    as("ana");
    expect((await invitePatch(json("PATCH", { id, status: "bogus" }))).status).toBe(400);
    expect((await invitePatch(json("PATCH", { id, status: "invited" }))).status).toBe(200);
    const [{ invited_at }] = await db.sql<{ invited_at: string }>("select invited_at from referral_warm_invites where id = $1", [id]);
    expect(invited_at).not.toBeNull();
    expect((await invitePatch(json("PATCH", { id, status: "visited" }))).status).toBe(200);
    expect(await db.sql("select status, invited_at from referral_warm_invites where id = $1", [id])).toEqual([{ status: "visited", invited_at }]);
    expect((await invitePatch(json("PATCH", { id, status: "to_reach_out" }))).status).toBe(200);
    expect(await db.sql("select invited_at from referral_warm_invites where id = $1", [id])).toEqual([{ invited_at: null }]);
    expect((await inviteDelete(json("DELETE", { id }))).status).toBe(200);
    expect(await db.sql("select id from referral_warm_invites")).toEqual([]);
  });
});

describe("the admin ledger", () => {
  beforeEach(() => {
    vi.mocked(requireAdminMember).mockResolvedValue({ user: { id: USERS.ana }, member: { id: 1, name: "Ana Sample", canApprove: false } } as never);
  });

  it("records by hand, keeps the first referrer unless moved (audited), and refuses a self-referral", async () => {
    const attribute = (body: object) => attributeRoute(json("POST", body));
    expect((await attribute({ referrer_member_id: 2, email: "Ivy@Example.test", name: "Ivy" })).status).toBe(200);
    expect((await attribute({ referrer_member_id: 1, email: "ivy@example.test" })).status).toBe(409);
    expect(await (await attribute({ referrer_member_id: 1, email: "ivy@example.test", reassign: true })).json())
      .toMatchObject({ ok: true, reassigned: true });
    expect((await referralsOf())[0]).toMatchObject({ referrer_member_id: 1, referred_email: "ivy@example.test", source: "manual" });
    expect(await db.sql("select action, target_id from admin_actions order by id")).toEqual([
      { action: "referral_attributed", target_id: expect.any(String) },
      { action: "referral_reassigned", target_id: expect.any(String) },
    ]);
    expect((await attribute({ referrer_member_id: 2, email: "ben@example.test" })).status).toBe(400);
    expect((await attribute({ referrer_member_id: 3, email: "x@example.test" })).status).toBe(400); // disabled
  });

  it("CSV escapes formulas, and the page shows the credit per referrer", async () => {
    await db.exec(`insert into referrals (referrer_member_id, referred_email, referred_name, source) values
      (1, 'eve@example.test', '=HYPERLINK("http://evil.test","x")', 'manual')`);
    const res = await ledgerCsvRoute();
    expect(res.headers.get("content-type")).toMatch(/text\/csv/);
    const csv = await res.text();
    expect(csv).toContain(`"'=HYPERLINK(""http://evil.test"",""x"")"`);
    expect(csvCell("-1+2")).toBe("'-1+2");
    expect(csvCell(-3)).toBe("-3");
    const html = renderToStaticMarkup(await AdminReferralsPage());
    expect(html).toContain('data-testid="credit-summary"');
    expect(html).toContain("eve@example.test");
  });

  it("the board ranks by members brought, then came in, then invited", () => {
    const r = (status: string) => ({ status, driDone: 0, monthlyCents: 0 });
    const rows = leaderboard([
      { referrerId: 1, name: "Ana Sample", listed: true, referrals: [r("invited"), r("invited"), r("invited")] },
      { referrerId: 2, name: "Ben Sample", listed: false, referrals: [r("visited")] },
      { referrerId: 3, name: "Cy Sample", listed: false, referrals: [r("active_member")] },
      { referrerId: 4, name: "Dot Sample", listed: false, referrals: [] },
    ], 2);
    expect(rows.map((x) => [x.rank, x.name, x.mine])).toEqual([[1, "Cy S.", false], [2, "Ben S.", true], [3, "Ana Sample", false]]);
  });
});
