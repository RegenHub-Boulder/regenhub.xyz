/**
 * "I'd like them here" (T-538), through the real route, page and MCP tool against a real Postgres (PGlite) with every
 * migration applied, 075 included. Faked: only the network edge (Techne's public reads, Telegram) and which user the
 * Supabase session says is signed in. Every person here is fictional.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { renderToStaticMarkup } from "react-dom/server";
import { makePgDb, type PgDb } from "./pgDb";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
// No admin preview cookie: the page renders for the signed-in member.
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, getAll: () => [], set() {}, delete() {} }),
}));
vi.mock("next/navigation", async (orig) => ({
  ...(await orig<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: () => undefined }),
}));

import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { DELETE as unmarkRoute, POST as markRoute } from "@/app/api/portal/people/marks/route";
import PeoplePage from "@/app/portal/people/page";
import { readPeopleBoard, readReachOut } from "@/lib/memberMarksData";
import { reachOutListHandler } from "@/lib/mcp/peopleTools";
import type { McpAuthInfo } from "@/lib/mcp/oauth";

const TECHNE = "http://techne.test";
const HUB = "did:plc:hubmarks";
const EV = "community.lexicon.calendar.event";
const RSVP = "community.lexicon.calendar.rsvp";
const EMAIL = /[^\s@(]+@[^\s@]+\.[a-z]{2,}/i;
const PHONE = "303-555-0142";

const USERS = {
  ana: "00000000-0000-4000-8000-00000000000a", // hub friend, in the directory
  ben: "00000000-0000-4000-8000-00000000000b", // cold desk, not in the directory → "Ben S."
  cy: "00000000-0000-4000-8000-00000000000c", // co-op owner on a day-pass row
  dee: "00000000-0000-4000-8000-00000000000d", // lapsed: canceled subscription
};

const day = 86_400_000;
const iso = (offsetDays: number) => new Date(Date.now() + offsetDays * day).toISOString();
const night = { uri: `at://${HUB}/${EV}/3n2nightaaaa2`, cid: "bafynight", author: HUB, collection: EV,
  value: { $type: EV, name: "Agents Building Night", startsAt: iso(-6), endsAt: iso(-5.9) } };
const rsvp = (did: string) => ({ uri: `at://${did}/${RSVP}/r1`, cid: `bafy${did.slice(-4)}`, author: did, collection: RSVP,
  value: { $type: RSVP, subject: { uri: night.uri, cid: night.cid }, status: `${RSVP}#going`, createdAt: iso(-7) } });
// Rae (confirmed email), Vic (unconfirmed, on techne.town: a contact email all the same), Ola (another PDS: never
// used), Eve (a member, by her Techne account).
const RSVPS = [rsvp("did:plc:rae"), rsvp("did:plc:vic"), rsvp("did:plc:ola"), rsvp("did:plc:eve")];

let techneUp = true;
let telegramOk = true;
const telegram: string[] = [];
function fakeNetwork(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const json = (body: unknown, status = 200) =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  if (url.origin === "https://api.telegram.org") {
    telegram.push(JSON.parse(String(init?.body)).text);
    return json({ ok: telegramOk }, telegramOk ? 200 : 502);
  }
  if (url.origin !== TECHNE) return Promise.reject(new Error(`unexpected network call: ${url}`));
  if (!techneUp) return json({ error: "down" }, 503);
  if (url.pathname === "/xrpc/pub.techne.draft.query.listRecords") {
    const where = JSON.stringify(JSON.parse(url.searchParams.get("query") ?? "{}").where);
    if (where.includes(RSVP)) return json({ records: RSVPS });
    if (where.includes(EV)) return json({ records: [night] });
    return json({ records: [] });
  }
  return json({ error: "NotFound" }, 404);
}

let db: PgDb;

async function world() {
  db = await makePgDb();
  await db.exec(`
    insert into auth.users (id, email) values
      ('${USERS.ana}', 'ana@example.test'), ('${USERS.ben}', 'ben@example.test'),
      ('${USERS.cy}', 'cy@example.test'), ('${USERS.dee}', 'dee@example.test');
    insert into members (id, name, email, member_type, is_coop_member, disabled, supabase_user_id, did, is_admin) values
      (1, 'Ana Sample', 'ana@example.test', 'hub_friend', false, false, '${USERS.ana}', null, false),
      (2, 'Ben Sample', 'ben@example.test', 'cold_desk', false, false, '${USERS.ben}', null, false),
      (3, 'Cy Sample', 'cy@example.test', 'day_pass', true, false, '${USERS.cy}', null, false),
      (4, 'Dee Sample', 'dee@example.test', 'day_pass', false, false, '${USERS.dee}', null, false),
      (5, 'Eve Sample', 'eve@example.test', 'hot_desk', false, false, null, 'did:plc:eve', false);
    update members set show_in_directory = (id = 1);
    insert into subscriptions (member_id, plan_key, monthly_cents, status, stripe_subscription_id, stripe_customer_id, stripe_price_id)
      values (4, 'member_basic', 3000, 'canceled', 'sub_dee', 'cus_dee', 'price_x');
    insert into free_day_claims (id, email, name, status, about, telegram, created_at) values
      (11, 'sam@example.test', 'Sam Rivera', 'activated', 'Building a seed library app. Text me at ${PHONE}', 'samtg', '${iso(-20)}');
    insert into applications (id, email, name, about, status, created_at) values
      (21, 'wes@example.test', 'Wes Park', 'Civic data tools, 2019-2024', 'pending', '${iso(-15)}'),
      (22, 'zed@example.test', 'Zed Turned-Down', 'Nope', 'rejected', '${iso(-15)}');
    insert into interests (id, email, name, source_path, created_at) values
      (31, 'SAM@Example.test', 'Sam R.', '/interest', '${iso(-30)}'),
      (32, 'uma@example.test', 'Uma Unsubscribed', '/interest', '${iso(-10)}'),
      (33, 'eve@example.test', 'Eve Sample', '/interest', '${iso(-10)}'),
      (34, 'noname@example.test', null, 'luma', '${iso(-10)}'),
      (35, 'opt@example.test', 'Otto Optout', '/interest', '${iso(-10)}'),
      (36, 'zed@example.test', 'Zed Turned-Down', '/interest', '${iso(-9)}'),
      (37, 'wes@example.test', 'Wes Park (@wes, wes@example.test)', '/interest', '${iso(-1)}'),
      (38, 'dev@example.test', 'Dev Anand (303) 555-1234', '/interest', '${iso(-30)}');
    insert into email_unsubscribes (email, source) values ('uma@example.test', 'link');
    insert into night_followup_optouts (email) values ('opt@example.test');
    insert into techne_people (did, handle, name, email, email_confirmed, home_pds) values
      ('did:plc:rae', 'rae.techne.town', 'Rae Moss (@raetg)', 'rae@example.test', true, true),
      ('did:plc:vic', 'vic.techne.town', 'Vic Unconfirmed', 'vic@example.test', false, true),
      ('did:plc:ola', 'ola.other.test', 'Ola Elsewhere', 'ola@example.test', false, false),
      ('did:plc:eve', 'eve.techne.town', 'Eve Sample', 'eve@example.test', true, true);`);
  vi.mocked(createServiceClient).mockReturnValue(db as never);
}

function signIn(userId: string | null) {
  vi.mocked(createClient).mockResolvedValue({
    from: db.from,
    auth: { getUser: async () => ({ data: { user: userId ? { id: userId, email: "x@example.test" } : null } }) },
  } as never);
}

const call = (method: "POST" | "DELETE", body: unknown) =>
  (method === "POST" ? markRoute : unmarkRoute)(new Request("http://localhost/api/portal/people/marks", {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
const mark = (who: keyof typeof USERS, ref: string, note?: string) => { signIn(USERS[who]); return call("POST", { ref, note }); };
const unmark = (who: keyof typeof USERS, ref: string) => { signIn(USERS[who]); return call("DELETE", { ref }); };
const marker = (id: number, name: string, listed = false) => ({ id, name, listed });
const board = () => readPeopleBoard(db as never, marker(1, "Ana Sample", true));
const refOf = async (name: string) => (await board()).people.find((p) => p.name.startsWith(name))!.ref;

beforeEach(async () => {
  vi.clearAllMocks();
  telegram.length = 0;
  techneUp = true;
  telegramOk = true;
  vi.stubEnv("REGENOS_BASE_URL", TECHNE);
  vi.stubEnv("REGENOS_COLLECTIVE_DID", HUB);
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-token");
  vi.stubEnv("TELEGRAM_GROUP_CHAT_ID", "-100");
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://preview.test");
  vi.stubGlobal("fetch", vi.fn(fakeNetwork));
  await world();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await db.close();
});

describe("migration 075", () => {
  it("runs clean on a database at 074 and allows one mark per member per person", async () => {
    const fresh = await makePgDb({ before: "075" });
    await fresh.exec(await readFile(new URL("../../../supabase/migrations/075_member_marks.sql", import.meta.url), "utf8"));
    await fresh.exec(`insert into members (id, name) values (1, 'A');
      insert into member_marks (person_email, member_id) values ('p@example.test', 1);`);
    await expect(fresh.exec(`insert into member_marks (person_email, member_id) values ('p@example.test', 1)`)).rejects.toThrow(/unique/);
    await expect(fresh.exec(`insert into member_marks (person_email, member_id) values ('P@example.test', 1)`)).rejects.toThrow(/check/);
    await fresh.close();
  });
});

describe("who members see", () => {
  it("non-members, once each across free days, applications, the list and RSVPs; nobody who asked out", async () => {
    const people = (await board()).people;
    // Sam: free day + the list (same email, other case) → one person, named from the newest source with a name.
    // Rae: RSVP'd, confirmed Techne email. Vic: RSVP'd, unconfirmed techne.town email. Wes: applied.
    // Not: Uma (unsubscribed), Otto (opted out of notes), Eve (a hot desk member, by email and by Techne account),
    // Ola (an email from another PDS), the nameless list entry, Zed (application turned down, though also on the list),
    // and the members themselves.
    // Rae typed her handle into her name ("Rae Moss (@raetg)"): it's taken out.
    expect(people.map((p) => p.name).sort()).toEqual(["Dev Anand", "Rae Moss", "Sam Rivera", "Vic Unconfirmed", "Wes Park"]);
    const sam = people.find((p) => p.name === "Sam Rivera")!;
    expect(sam.sources.map((s) => s.label)).toEqual(["Free day, came in", "Stay-in-touch list"]);
    expect(sam.about).toContain("seed library");
    // A year range isn't taken for a phone number.
    expect(people.find((p) => p.name === "Wes Park")!.about).toBe("Civic data tools, 2019-2024");
    expect(people.find((p) => p.name.startsWith("Rae Moss"))!.sources[0].label).toBe("RSVP'd to Agents Building Night");
  });

  it("still lists everyone else when Techne is down, and says RSVPs may be missing", async () => {
    techneUp = false;
    const b = await board();
    expect(b.rsvpsUnread).toBe(true);
    expect(b.people.map((p) => p.name).sort()).toEqual(["Dev Anand", "Sam Rivera", "Wes Park"]);
  });
});

describe("privacy", () => {
  it("no email, Telegram handle or door data reaches a member: not in the page, the route answers or the chat", async () => {
    const sam = await refOf("Sam Rivera");
    expect(sam).not.toMatch(/@/);
    expect(await (await mark("ana", sam, "met at Agents night")).json()).toEqual({ ok: true, posted: false });
    expect(await (await mark("ben", sam)).json()).toEqual({ ok: true, posted: true });

    signIn(USERS.ben);
    const html = renderToStaticMarkup(await PeoplePage());
    expect(html).toContain("Sam Rivera");
    expect(html).toContain("met at Agents night");
    for (const text of [html, JSON.stringify(await board()), telegram.join("\n")]) {
      expect(text).not.toMatch(EMAIL);
      expect(text).not.toContain("samtg");
      expect(text).not.toContain("did:plc:");
      expect(text).not.toContain(PHONE);
    }
    // Sam typed a phone number into the "about" box: it's taken out before any member sees the line.
    expect(html).not.toContain(PHONE);
    expect(html).toContain("Building a seed library app. Text me at [contact removed]");
  });

  it("shows a member outside the directory as first name and initial", async () => {
    const sam = await refOf("Sam Rivera");
    await mark("ben", sam);
    const p = (await board()).people.find((x) => x.name === "Sam Rivera")!;
    expect(p.marks.map((m) => m.by)).toEqual(["Ben S."]);
    expect(telegram).toEqual([]);
  });
});

describe("marking", () => {
  it("one mark per member per person: marking again changes the note; taking it back removes it", async () => {
    const wes = await refOf("Wes Park");
    await mark("ana", wes, "first");
    await mark("ana", wes, "  second   note ");
    expect(await db.sql("select member_id, note from member_marks")).toEqual([{ member_id: 1, note: "second note" }]);
    await unmark("ana", wes);
    expect(await db.sql("select * from member_marks")).toEqual([]);
  });

  it("posts to the chat exactly once when two different members mark the same person", async () => {
    const rae = await refOf("Rae Moss");
    await mark("ana", rae);
    await mark("ana", rae, "again, same member");
    expect(telegram).toEqual([]);
    await mark("cy", rae, "co-op owner counts");
    expect(telegram).toHaveLength(1);
    expect(telegram[0]).toBe("🌱 2 members would like Rae Moss here: Ana Sample and Cy S.\nCould someone reach out personally? https://preview.test/portal/people");
    // A third mark, a mark taken back and given again: never a second post.
    await mark("ben", rae);
    await unmark("cy", rae);
    await mark("cy", rae);
    expect(telegram).toHaveLength(1);
    // Two marks at once on someone new: still one post.
    const wes = await refOf("Wes Park");
    await Promise.all([mark("ana", wes), mark("ben", wes)].map(async (p) => p));
    await mark("cy", wes);
    expect(telegram.filter((t) => t.includes("Wes Park"))).toHaveLength(1);
  });

  it("a lapsed member's old mark is neither shown nor counted", async () => {
    await db.exec(`insert into member_marks (person_email, member_id, note) values ('rae@example.test', 4, 'from before Dee lapsed')`);
    const rae = await refOf("Rae Moss");
    expect(await (await mark("ana", rae)).json()).toEqual({ ok: true, posted: false });
    const p = (await board()).people.find((x) => x.name.startsWith("Rae Moss"))!;
    expect([p.marks.map((m) => m.by), p.reachOut]).toEqual([["Ana Sample"], false]);
    expect(await (await mark("cy", rae)).json()).toEqual({ ok: true, posted: true });
    expect(telegram[0]).toContain("Ana Sample and Cy S.");
  });

  it("someone known only by an RSVP can't be marked while Techne is down, and the answer says so", async () => {
    const rae = await refOf("Rae Moss");
    techneUp = false;
    const res = await mark("ana", rae);
    expect([res.status, (await res.json()).error]).toEqual([503, "Techne didn't answer. Try again in a minute."]);
  });

  it("a chat post that timed out may have gone, so it's never tried again", async () => {
    const rae = await refOf("Rae Moss");
    vi.mocked(fetch).mockImplementation((input, init) =>
      String(input).startsWith("https://api.telegram.org")
        ? Promise.reject(Object.assign(new Error("timed out"), { name: "TimeoutError" }))
        : fakeNetwork(input as RequestInfo, init));
    await mark("ana", rae);
    expect(await (await mark("ben", rae)).json()).toEqual({ ok: true, posted: false });
    vi.mocked(fetch).mockImplementation(fakeNetwork as typeof fetch);
    await mark("cy", rae);
    expect(telegram).toEqual([]);
    expect(await db.sql("select count(*)::int n from member_mark_alerts")).toEqual([{ n: 1 }]);
  });

  it("a failed chat post is tried again on the next mark", async () => {
    const rae = await refOf("Rae Moss");
    telegramOk = false;
    await mark("ana", rae);
    expect(await (await mark("ben", rae)).json()).toEqual({ ok: true, posted: false });
    telegramOk = true;
    expect(await (await mark("cy", rae)).json()).toEqual({ ok: true, posted: true });
    expect(telegram).toHaveLength(2);
    expect(await db.sql("select member_ids from member_mark_alerts")).toEqual([{ member_ids: [1, 2, 3] }]);
  });

  it("refuses anyone who isn't a member in standing or co-op, and people not on the list", async () => {
    const sam = await refOf("Sam Rivera");
    signIn(null);
    expect((await call("POST", { ref: sam })).status).toBe(401);
    expect((await mark("dee", sam)).status).toBe(403);
    signIn(USERS.dee);
    expect(renderToStaticMarkup(await PeoplePage())).toContain("people-members-only");
    // Uma unsubscribed: her list row is not a ref anyone can mark. A made-up ref neither.
    expect((await mark("ana", "i32")).status).toBe(404);
    expect((await mark("ana", "x1")).status).toBe(404);
    expect(await db.sql("select * from member_marks")).toEqual([]);
  });
});

describe("the reach-out list", () => {
  it("is on the admin read and the MCP tool, by full name, without contact details", async () => {
    const sam = await refOf("Sam Rivera");
    await mark("ana", sam, "met at Agents night");
    await mark("ben", sam, "building seed libraries");
    await mark("ana", await refOf("Wes Park"));
    const reach = await readReachOut(db as never);
    expect(reach.map((p) => [p.name, p.marks.map((m) => m.by)])).toEqual([["Sam Rivera", ["Ana Sample", "Ben Sample"]]]);
    const auth: McpAuthInfo = { token: "t", clientId: "c", scopes: ["read"], extra: { memberId: 1, email: "ana@example.test", isAdmin: true, isOpsAdmin: true } };
    const text = (await reachOutListHandler(db as never, auth)).content.map((c) => c.text).join("\n");
    expect(text).toContain("**Sam Rivera**");
    expect(text).toContain("Ben Sample, ");
    expect(text).not.toMatch(EMAIL);
    expect(text).not.toContain("Wes Park");
  });
});
