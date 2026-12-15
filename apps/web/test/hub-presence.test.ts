/**
 * Who's in the hub (T-663, migration 080): the check-in route, the presence rules, the portal strip and the hub wall,
 * against a real Postgres (PGlite) with every migration applied. Faked: which user the Supabase session says is
 * signed in, the clock (Date only) and the network (no Techne: the wall's nights read nothing). Everyone is fictional.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { makePgDb, type PgDb } from "./pgDb";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, getAll: () => [], set() {}, delete() {} }),
}));
// DNS is the network too: the handle check's TXT lookup finds nothing.
vi.mock("node:dns/promises", () => ({ resolveTxt: async () => { throw new Error("no DNS in this test"); } }));
vi.mock("next/navigation", async (orig) => ({
  ...(await orig<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: () => undefined }),
}));

import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { DELETE as checkOutRoute, GET as getRoute, POST as postRoute } from "@/app/api/portal/presence/route";
import WallPage from "@/app/wall/page";
import { hubDay, isOwnEntry, readPresence } from "@/lib/presence";
import { wallTokenMatches } from "@/lib/wallAccess";
import { PortalHome } from "@/components/portal/PortalHome";
import { portalFixture } from "@/lib/portalFixtures";
import { loadPortalHome, type PortalMember } from "@/lib/portalHome";
import { profileGaps } from "@/components/presence/ProfileNudge";

// 10:00 AM in Boulder on Wednesday 2026-12-09 (MST, UTC-7).
const NOW = new Date("2026-12-09T17:00:00Z");
const EMAIL = /[^\s@"(]+@[^\s@"]+\.[a-z]{2,}/i;
const PINS = ["482901", "482902", "482903", "482904", "482905", "482906", "482907"];

const USERS = {
  ana: "00000000-0000-4000-8000-0000000006a1", // hub friend, listed in the directory, photo
  ben: "00000000-0000-4000-8000-0000000006b2", // cold desk, not listed → "Ben S."
  cy: "00000000-0000-4000-8000-0000000006c3", // day pass, no plan: not a hub member
  eve: "00000000-0000-4000-8000-0000000006e5", // hot desk, opted in to the wall, unlocked the door today
  fay: "00000000-0000-4000-8000-0000000006f6", // hot desk, unlocked today, not opted in
  gus: "00000000-0000-4000-8000-000000000607", // hot desk, opted in, unlocked last night (Boulder) only
};

let db: PgDb;

beforeEach(async () => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("no network in this test"))));
  db = await makePgDb();
  await db.exec(`
    insert into auth.users (id, email) values
      ('${USERS.ana}', 'ana@example.test'), ('${USERS.ben}', 'ben@example.test'), ('${USERS.cy}', 'cy@example.test'),
      ('${USERS.eve}', 'eve@example.test'), ('${USERS.fay}', 'fay@example.test'), ('${USERS.gus}', 'gus@example.test');
    insert into members (id, name, email, member_type, disabled, supabase_user_id, pin_code, bio, profile_photo_url, working_on) values
      (1, 'Ana Sample', 'ana@example.test', 'hub_friend', false, '${USERS.ana}', '${PINS[0]}', 'Bio', 'https://img.example.test/ana.jpg', 'Seed library software'),
      (2, 'Ben Sample', 'ben@example.test', 'cold_desk', false, '${USERS.ben}', '${PINS[1]}', null, 'https://img.example.test/ben.jpg', 'Private line'),
      (3, 'Cy Sample', 'cy@example.test', 'day_pass', false, '${USERS.cy}', '${PINS[2]}', null, null, null),
      (4, 'Dee Disabled', 'dee@example.test', 'hot_desk', true, null, '${PINS[3]}', null, null, null),
      (5, 'Eve Sample', 'eve@example.test', 'hot_desk', false, '${USERS.eve}', '${PINS[4]}', null, null, null),
      (6, 'Fay Sample', 'fay@example.test', 'hot_desk', false, '${USERS.fay}', '${PINS[5]}', null, null, null),
      (7, 'Gus Sample', 'gus@example.test', 'hot_desk', false, '${USERS.gus}', '${PINS[6]}', null, null, null),
      (8, 'Hal Sample', 'hal@example.test', 'hub_friend', false, null, null, null, null, null);
    update members set show_in_directory = (id = 1);
    update members set show_on_hub_wall = (id in (4, 5, 7, 8));
    insert into access_logs (member_id, method, slot, result, created_at) values
      (5, 'pin', 5, 'granted', '2026-12-09T15:05:00Z'),  -- 8:05 AM Boulder today
      (5, 'pin', 5, 'granted', '2026-12-09T16:40:00Z'),
      (6, 'pin', 6, 'granted', '2026-12-09T15:30:00Z'),
      (4, 'pin', 4, 'granted', '2026-12-09T15:00:00Z'),  -- disabled: never shown
      (7, 'pin', 7, 'granted', '2026-12-09T06:30:00Z'),  -- 11:30 PM Boulder on the 8th: yesterday
      (1, 'pin', 1, 'denied', '2026-12-09T15:00:00Z'),
      (8, 'daycode', 150, 'granted', '2026-12-09T15:10:00Z');  -- Hal's guest, on a day code Hal gave: not Hal`);
  vi.mocked(createServiceClient).mockReturnValue(db as never);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await db.close();
});

function signIn(userId: string | null) {
  vi.mocked(createClient).mockResolvedValue({
    from: db.from,
    auth: { getUser: async () => ({ data: { user: userId ? { id: userId, email: "x@example.test" } : null } }) },
  } as never);
}

const post = (who: keyof typeof USERS, body: unknown) => {
  signIn(USERS[who]);
  return postRoute(new Request("http://localhost/api/portal/presence", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
};
const checkOut = (who: keyof typeof USERS) => { signIn(USERS[who]); return checkOutRoute(); };
const names = async () => (await readPresence(db as never, new Date())).available
  ? ((await readPresence(db as never, new Date())) as { people: { name: string }[] }).people.map((p) => p.name)
  : null;

describe("migration 080", () => {
  it("runs clean on a database before it: one row per member per day, a 160-character line, service role only", async () => {
    const fresh = await makePgDb({ before: "080" });
    await fresh.exec(await readFile(new URL("../../../supabase/migrations/080_hub_presence.sql", import.meta.url), "utf8"));
    await fresh.exec(`insert into members (id, name) values (1, 'A');
      insert into hub_checkins (member_id, checked_in_date, working_on) values (1, '2026-12-09', 'x');`);
    expect((await fresh.sql(`select show_on_hub_wall from members where id = 1`))[0].show_on_hub_wall).toBe(false);
    await expect(fresh.exec(`insert into hub_checkins (member_id, checked_in_date) values (1, '2026-12-09')`)).rejects.toThrow(/unique/);
    await expect(fresh.exec(`insert into hub_checkins (member_id, checked_in_date, working_on) values (1, '2026-12-10', repeat('x', 161))`)).rejects.toThrow(/check/);
    await expect(fresh.exec(`insert into hub_checkins (member_id, checked_in_date, source) values (1, '2026-12-11', 'robot')`)).rejects.toThrow(/check/);
    await expect(fresh.exec(`set role authenticated; select * from hub_checkins;`)).rejects.toThrow(/permission denied/);
    await expect(fresh.exec(`set role anon; select * from hub_checkins;`)).rejects.toThrow(/permission denied/);
    await fresh.close();
  });
});

describe("the Boulder day", () => {
  it("turns at midnight in Boulder, not UTC", () => {
    expect(hubDay(new Date("2026-12-10T06:59:00Z")).date).toBe("2026-12-09");
    expect(hubDay(new Date("2026-12-10T07:00:00Z")).date).toBe("2026-12-10");
    expect(hubDay(NOW).start.toISOString()).toBe("2026-12-09T07:00:00.000Z");
    expect(hubDay(NOW).end.toISOString()).toBe("2026-12-10T07:00:00.000Z");
  });
});

describe("who's in", () => {
  it("a day code on a desk or hub friend is their guest's, not them; a day-pass member's own day code is them", () => {
    expect(isOwnEntry({ slot: 150 }, { member_type: "hub_friend" })).toBe(false);
    expect(isOwnEntry({ slot: 150 }, { member_type: "hot_desk" })).toBe(false);
    expect(isOwnEntry({ slot: 150 }, { member_type: "day_pass" })).toBe(true);
    expect(isOwnEntry({ slot: 12 }, { member_type: "hot_desk" })).toBe(true);
    expect(isOwnEntry({ slot: null }, { member_type: "cold_desk" })).toBe(true);
  });

  it("the door shows only members who opted in, unlocked today (Boulder) and aren't disabled", async () => {
    // Eve: opted in, unlocked at 8:05. Not Fay (not opted in), Gus (unlocked last night), Dee (disabled), Ana (denied),
    // Hal (only his guest's day code).
    expect(await names()).toEqual(["Eve S."]);
    const eve = (await readPresence(db as never, NOW)) as { people: { since: string }[] };
    expect(eve.people[0].since).toBe("2026-12-09T15:05:00.000Z");
  });

  it("a manual check-in shows a member with their line; checking out hides them at once", async () => {
    const res = await post("ben", { working_on: "  Wiring the\nnew phone booth  " });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.me).toMatchObject({ here: true, workingOn: "Wiring the new phone booth", showOnWall: false });
    // Not listed in the directory: "Ben S.", no photo, no page, never the profile's own line.
    expect(body.people.find((p: { you: boolean }) => p.you)).toEqual({
      name: "Ben S.", photoUrl: null, slug: null, workingOn: "Wiring the new phone booth", since: expect.any(String), you: true,
    });
    expect(await names()).toEqual(["Eve S.", "Ben S."]);

    const out = await checkOut("ben");
    expect(out.status).toBe(200);
    expect((await out.json()).me).toMatchObject({ here: false, checkedOut: true });
    expect(await names()).toEqual(["Eve S."]);
  });

  it("checking out hides a member the door showed, for the rest of the day; checking in brings them back", async () => {
    expect((await checkOut("eve")).status).toBe(200);
    expect(await names()).toEqual([]);
    // Another unlock later today doesn't bring her back.
    await db.exec(`insert into access_logs (member_id, method, slot, result, created_at) values (5, 'pin', 5, 'granted', '2026-12-09T16:55:00Z')`);
    expect(await names()).toEqual([]);
    expect((await post("eve", { working_on: "Back after lunch" })).status).toBe(200);
    expect(await names()).toEqual(["Eve S."]);
    // Tomorrow the slate is clean: no check-in, no unlock, nobody.
    vi.setSystemTime(new Date("2026-12-10T17:00:00Z"));
    expect(await names()).toEqual([]);
  });

  it("the wall setting alone doesn't check in; turned on, today's unlock shows the member", async () => {
    const res = await post("fay", { show_on_hub_wall: true });
    expect(res.status).toBe(200);
    expect((await res.json()).me).toMatchObject({ showOnWall: true, here: true });
    expect((await db.sql(`select count(*)::int n from hub_checkins where member_id = 6`))[0].n).toBe(0);
    expect(await names()).toEqual(["Eve S.", "Fay S."]);
    await post("fay", { show_on_hub_wall: false });
    expect(await names()).toEqual(["Eve S."]);
  });

  it("links a listed member by their verified handle, read from their DID", async () => {
    vi.stubEnv("TECHNE_PLC_URL", "https://plc.test");
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://plc.test/did:plc:anapresence") {
        return new Response(JSON.stringify({ id: "did:plc:anapresence", alsoKnownAs: ["at://ana.techne.test"],
          service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.test" }] }), { status: 200 });
      }
      if (url === "https://ana.techne.test/.well-known/atproto-did") return new Response("did:plc:anapresence", { status: 200 });
      return new Response("not found", { status: 404 });
    }));
    await db.exec(`update members set did = 'did:plc:anapresence' where id = 1`);
    await post("ana", {});
    const people = ((await readPresence(db as never, NOW)) as unknown as { people: { name: string; slug: string | null }[] }).people;
    expect(people.find((p) => p.name === "Ana Sample")!.slug).toBe("ana.techne.test");
  });

  it("a handle lookup that hangs doesn't hold the page: the id link stays", async () => {
    vi.stubEnv("TECHNE_PLC_URL", "https://plc.test");
    // Hangs until the caller gives up (its own 5 s abort), as a stalled PLC directory would.
    vi.stubGlobal("fetch", vi.fn((_: unknown, init?: RequestInit) => new Promise<Response>((_ok, fail) => {
      init?.signal?.addEventListener("abort", () => fail(new Error("aborted")));
    })));
    await db.exec(`update members set did = 'did:plc:anaslow' where id = 1`);
    await post("ana", {});
    vi.useRealTimers();
    const t0 = Date.now();
    const people = ((await readPresence(db as never, NOW)) as unknown as { people: { name: string; slug: string | null }[] }).people;
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(people.find((p) => p.name === "Ana Sample")!.slug).toBe("1");
  });

  it("a listed member shows as in the directory: full name, photo, page; their profile line until they write one", async () => {
    await post("ana", {});
    const people = ((await readPresence(db as never, NOW)) as unknown as { people: Record<string, unknown>[] }).people;
    expect(people.find((p) => p.name === "Ana Sample")).toMatchObject({
      photoUrl: "https://img.example.test/ana.jpg", slug: "1", workingOn: "Seed library software",
    });
  });

  it("only hub members check in or look; lines over 160 characters are refused", async () => {
    signIn(null);
    expect((await getRoute()).status).toBe(401);
    expect((await post("cy", { working_on: "hi" })).status).toBe(403);
    expect((await post("ben", { working_on: "x".repeat(161) })).status).toBe(400);
    expect((await post("ben", { show_on_hub_wall: "yes" })).status).toBe(400);
    expect((await db.sql(`select count(*)::int n from hub_checkins`))[0].n).toBe(0);
  });

  it("never sends an email, phone, door code or another member's id", async () => {
    await post("ben", { working_on: "Fixing the printer" });
    await post("ana", { working_on: "Grant writing" });
    signIn(USERS.ana);
    const text = JSON.stringify(await (await getRoute()).json());
    expect(text).not.toMatch(EMAIL);
    for (const pin of PINS) expect(text).not.toContain(pin);
    expect(text).not.toMatch(/memberId|member_id|"id"/);
  });

  it("before 080 runs, the route says so and the read degrades", async () => {
    const old = await makePgDb({ before: "080" });
    vi.mocked(createServiceClient).mockReturnValue(old as never);
    await old.exec(`insert into auth.users (id, email) values ('${USERS.ben}', 'ben@example.test');
      insert into members (id, name, member_type, supabase_user_id) values (2, 'Ben Sample', 'cold_desk', '${USERS.ben}');`);
    vi.mocked(createClient).mockResolvedValue({
      from: old.from,
      auth: { getUser: async () => ({ data: { user: { id: USERS.ben, email: "ben@example.test" } } }) },
    } as never);
    const res = await postRoute(new Request("http://localhost/api/portal/presence", { method: "POST", body: "{}" }));
    expect(res.status).toBe(503);
    expect(await readPresence(old as never, NOW)).toEqual({ available: false, reason: "migration" });
    await old.close();
  });
});

describe("the hub wall", () => {
  const render = async (k?: string) => renderToStaticMarkup(await WallPage({ searchParams: Promise.resolve(k ? { k } : {}) }));
  const thrown = async (k?: string) => {
    try { await render(k); } catch (e) { return String((e as { digest?: string }).digest ?? e); }
    return "rendered";
  };

  it("sends a signed-out visitor to sign in: no token set, a wrong token, or none", async () => {
    signIn(null);
    expect(await thrown()).toMatch(/^NEXT_REDIRECT;.*;\/auth\/login\?next=\/wall;/);
    expect(await thrown("anything")).toMatch(/NEXT_REDIRECT/);
    vi.stubEnv("HUB_WALL_TOKEN", "wall-token-for-tests-0123456789");
    expect(await thrown("wall-token-for-tests-012345678")).toMatch(/NEXT_REDIRECT/);
    expect(await thrown("")).toMatch(/NEXT_REDIRECT/);
  });

  it("opens for the hub's screen with the token, showing who's in and never contact details or codes", async () => {
    signIn(null);
    vi.stubEnv("HUB_WALL_TOKEN", "wall-token-for-tests-0123456789");
    await post("ben", { working_on: "Building a <b>kiosk</b>" });
    signIn(null);
    const html = await render("wall-token-for-tests-0123456789");
    expect(html).toContain("Who&#x27;s in the hub");
    expect(html).toContain("Eve S.");
    expect(html).toContain("Ben S.");
    expect(html).toContain("Building a &lt;b&gt;kiosk&lt;/b&gt;");
    expect(html).not.toContain("Fay");
    expect(html).toContain("Visiting today?");
    expect(html).toContain("regenhub.xyz/freeday");
    expect(html).toMatch(/<svg[^>]*aria-label="QR code for regenhub.xyz\/freeday"/);
    expect(html).not.toMatch(EMAIL);
    for (const pin of PINS) expect(html).not.toContain(pin);
  });

  it("opens for a signed-in hub member; a signed-in non-member gets a 404", async () => {
    signIn(USERS.fay);
    expect(await render()).toContain("Eve S.");
    signIn(USERS.cy);
    expect(await thrown()).toMatch(/NEXT_HTTP_ERROR_FALLBACK;404/);
  });

  it("compares the token timing-safely, and an unset token matches nothing", async () => {
    expect(wallTokenMatches("abc", "abc")).toBe(true);
    expect(wallTokenMatches("abd", "abc")).toBe(false);
    expect(wallTokenMatches("abc", undefined)).toBe(false);
    expect(wallTokenMatches("", "")).toBe(false);
    const src = await readFile(new URL("../src/lib/wallAccess.ts", import.meta.url), "utf8");
    expect(src).toContain("timingSafeEqual(");
  });
});

describe("the portal strip and the profile nudge", () => {
  const base = () => portalFixture("hot-desk")!.view(NOW.getTime());

  it("shows who's in, with the check-in line and the wall setting", async () => {
    await post("ben", { working_on: "Fixing the printer" });
    signIn(USERS.ana);
    const presence = await (await getRoute()).json();
    const html = renderToStaticMarkup(createElement(PortalHome, { view: { ...base(), presence } }));
    expect(html).toContain("In the hub today");
    expect(html).toContain("Ben S.");
    expect(html).toContain("Fixing the printer");
    expect(html).toContain("Show me on the hub wall when I unlock the door");
    expect(renderToStaticMarkup(createElement(PortalHome, { view: { ...base(), presence: null } }))).not.toContain("In the hub today");
  });

  it("a member with an active plan and a newer unfinished checkout still gets the strip, as the wall lets them in (T-771)", async () => {
    // Cy is a day-pass member row: in standing only by a paying plan.
    const home = async () => {
      const { data: member } = await db.from("members").select("*").eq("id", 3).single();
      return loadPortalHome({ own: db as never, service: db as never },
        { member: member as unknown as PortalMember, application: null, userId: USERS.cy, userEmail: "cy@example.test" }, NOW.getTime());
    };
    expect((await home()).presence).toBeNull();
    await db.exec(`insert into subscriptions (member_id, payment_rail, stripe_subscription_id, stripe_customer_id, stripe_price_id, plan_key, monthly_cents, status, created_at) values
      (3, 'stripe', 'sub_cy_1', 'cus_cy', 'price_1', 'community', 3000, 'active', '2026-11-01T00:00:00Z'),
      (3, 'stripe', 'sub_cy_2', 'cus_cy', 'price_2', 'community', 10000, 'incomplete', '2026-12-08T00:00:00Z')`);
    const view = await home();
    expect(view.subscription?.status).toBe("incomplete"); // the newest row, which the old check read alone
    expect(view.presence?.people.map((p) => p.name)).toContain("Eve S.");
    signIn(USERS.cy);
    expect(renderToStaticMarkup(await WallPage({ searchParams: Promise.resolve({}) }) as never)).toContain("Eve S.");
    // A plan that ended, with only dead rows after it, is not standing.
    await db.exec(`update subscriptions set status = 'canceled' where member_id = 3 and status = 'active'`);
    expect((await home()).presence).toBeNull();
  });

  it("asks for a photo, bio or working-on line only while one is missing", () => {
    expect(profileGaps({ profile_photo_url: null, bio: " ", working_on: null })).toEqual(["photo", "bio", "working_on"]);
    expect(profileGaps({ profile_photo_url: "https://x.test/a.jpg", bio: "Hi", working_on: "Stuff" })).toEqual([]);
    const v = base();
    const old = { ...v.member!, created_at: "2025-01-01T00:00:00Z", pin_code: "000000" };
    const nudged = renderToStaticMarkup(createElement(PortalHome, { view: { ...v, member: { ...old, profile_photo_url: null, bio: null, working_on: null } } }));
    expect(nudged).toContain('data-testid="profile-nudge"');
    expect(nudged).toContain("Add a photo, a short bio and what you&#x27;re working on");
    expect(nudged).toContain('href="/portal/profile"');
    const done = renderToStaticMarkup(createElement(PortalHome, { view: { ...v, member: { ...old, profile_photo_url: "https://x.test/a.jpg", bio: "Hi", working_on: "Stuff" } } }));
    expect(done).not.toContain("profile-nudge");
  });
});
