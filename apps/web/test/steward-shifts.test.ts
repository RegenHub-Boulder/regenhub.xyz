/**
 * Steward Shifts (T-664), through the real portal and admin routes and pages against a real Postgres (PGlite) with every
 * migration applied, 081 included. Faked: only which user the Supabase session says is signed in. Everyone here is
 * fictional.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { renderToStaticMarkup } from "react-dom/server";
import { makePgDb, type PgDb } from "./pgDb";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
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
import { POST as portalPost } from "@/app/api/portal/steward-shifts/route";
import { GET as adminGet, POST as adminPost } from "@/app/api/admin/steward-shifts/route";
import StewardShiftsPage from "@/app/portal/steward-shifts/page";
import AdminStewardShiftsPage from "@/app/admin/(staff)/steward-shifts/page";
import { STARTER_SHIFTS, creditCsv, creditSummary, csvCell, monthWords, periodMonth, previousMonth, slugify } from "@/lib/stewardShifts";

const USERS = {
  ana: "00000000-0000-4000-8000-00000000000a", // hub friend, in the directory; also the site admin
  ben: "00000000-0000-4000-8000-00000000000b", // cold desk, not listed → "Ben S."
  cy: "00000000-0000-4000-8000-00000000000c", // hot desk
  dee: "00000000-0000-4000-8000-00000000000d", // lapsed day-pass member (canceled subscription)
  eve: "00000000-0000-4000-8000-00000000000e", // disabled hot desk
};

let db: PgDb;

beforeEach(async () => {
  vi.clearAllMocks();
  db = await makePgDb();
  await db.exec(`
    insert into auth.users (id, email) values
      ('${USERS.ana}', 'ana@example.test'), ('${USERS.ben}', 'ben@example.test'), ('${USERS.cy}', 'cy@example.test'),
      ('${USERS.dee}', 'dee@example.test'), ('${USERS.eve}', 'eve@example.test');
    insert into members (id, name, email, member_type, disabled, supabase_user_id, is_admin) values
      (1, 'Ana Sample', 'ana@example.test', 'hub_friend', false, '${USERS.ana}', true),
      (2, 'Ben Sample', 'ben@example.test', 'cold_desk', false, '${USERS.ben}', false),
      (3, 'Cy Sample', 'cy@example.test', 'hot_desk', false, '${USERS.cy}', false),
      (4, 'Dee Sample', 'dee@example.test', 'day_pass', false, '${USERS.dee}', false),
      (5, 'Eve Sample', 'eve@example.test', 'hot_desk', true, '${USERS.eve}', false);
    update members set show_in_directory = (id = 1);
    insert into subscriptions (member_id, plan_key, monthly_cents, status, stripe_subscription_id, stripe_customer_id, stripe_price_id)
      values (4, 'member_basic', 3000, 'canceled', 'sub_dee', 'cus_dee', 'price_x');
    insert into steward_shifts (id, slug, title, description, cadence, monthly_credit_cents, max_holders) values
      (1, 'snacks', 'Snacks', 'Keep the snacks stocked', 'weekly', 2500, 1),
      (2, 'greeter', 'Greeter', 'Say hi', 'weekly', 1500, 2);
    select setval('steward_shifts_id_seq', 2);`);
  vi.mocked(createServiceClient).mockReturnValue(db as never);
});
afterEach(async () => {
  await db.close();
});

function signIn(who: keyof typeof USERS | null) {
  vi.mocked(createClient).mockResolvedValue({
    from: db.from,
    auth: { getUser: async () => ({ data: { user: who ? { id: USERS[who], email: `${who}@example.test` } : null } }) },
  } as never);
}

const json = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
async function member(who: keyof typeof USERS | null, body: Record<string, unknown>) {
  signIn(who);
  const res = await portalPost(new Request("http://localhost/api/portal/steward-shifts", json(body)));
  return { status: res.status, body: await res.json() };
}
async function adminDo(body: Record<string, unknown>) {
  signIn("ana");
  const res = await adminPost(new Request("http://localhost/api/admin/steward-shifts", json(body)));
  return { status: res.status, body: await res.json() };
}
const commitmentOf = async (memberId: number, shiftId: number) =>
  (await db.sql<{ id: number; status: string }>(
    `select id, status from steward_shift_commitments where member_id = $1 and shift_id = $2 order by id desc limit 1`, [memberId, shiftId]))[0];

describe("migration 081", () => {
  it("runs clean on a database before it, seeds nothing, and allows one open commitment per member per shift", async () => {
    const fresh = await makePgDb({ before: "081" });
    await fresh.exec(await readFile(new URL("../../../supabase/migrations/081_steward_shifts.sql", import.meta.url), "utf8"));
    expect(await fresh.sql(`select * from steward_shifts`)).toEqual([]);
    await fresh.exec(`insert into members (id, name) values (1, 'A');
      insert into steward_shifts (id, slug, title, cadence) values (1, 's', 'S', 'weekly');
      insert into steward_shift_commitments (shift_id, member_id) values (1, 1);`);
    await expect(fresh.exec(`insert into steward_shift_commitments (shift_id, member_id, status, started_at) values (1, 1, 'active', now())`))
      .rejects.toThrow(/unique/);
    // An ended one doesn't block asking again.
    await fresh.exec(`update steward_shift_commitments set status = 'ended', ended_at = now();
      insert into steward_shift_commitments (shift_id, member_id) values (1, 1);`);
    await expect(fresh.exec(`insert into steward_shifts (slug, title, cadence) values ('t', 'T', 'daily')`)).rejects.toThrow(/check/);
    await expect(fresh.exec(`insert into steward_shifts (slug, title, cadence, max_holders) values ('u', 'U', 'weekly', 0)`)).rejects.toThrow(/check/);
    // Service role only.
    const grants = await fresh.sql<{ grantee: string }>(`select distinct grantee from information_schema.role_table_grants
      where table_name like 'steward_shift%' and grantee in ('anon', 'authenticated', 'public')`);
    expect(grants).toEqual([]);
    await fresh.close();
  });
});

describe("who may use the board", () => {
  it("refuses a signed-out caller, a lapsed member and a disabled member, and writes nothing", async () => {
    expect((await member(null, { action: "commit", shiftId: 1 })).status).toBe(401);
    expect((await member("dee", { action: "commit", shiftId: 1 })).status).toBe(403);
    expect((await member("eve", { action: "commit", shiftId: 1 })).status).toBe(403);
    expect(await db.sql(`select * from steward_shift_commitments`)).toEqual([]);
  });

  it("refuses a non-JSON post (no cross-site form)", async () => {
    signIn("ben");
    const res = await portalPost(new Request("http://localhost/x", { method: "POST", body: "action=commit&shiftId=1" }));
    expect(res.status).toBe(415);
  });
});

describe("asking for a shift", () => {
  it("one place: the first ask takes it, a second member is told it's full, the same member can't ask twice", async () => {
    expect(await member("ben", { action: "commit", shiftId: 1, note: "Fridays" })).toEqual({ status: 200, body: { ok: true } });
    expect(await member("ben", { action: "commit", shiftId: 1 })).toMatchObject({ status: 409, body: { error: /already asked/ } });
    expect(await member("cy", { action: "commit", shiftId: 1 })).toMatchObject({ status: 409, body: { error: /full/ } });
    const rows = await db.sql(`select member_id, status, note from steward_shift_commitments`);
    expect(rows).toEqual([{ member_id: 2, status: "pending_approval", note: "Fridays" }]);
  });

  it("an admin confirms within max_holders, and a lowered limit refuses the next confirm", async () => {
    await member("ben", { action: "commit", shiftId: 2 });
    await member("cy", { action: "commit", shiftId: 2 });
    expect((await member("ana", { action: "commit", shiftId: 2 })).status).toBe(409); // 2 asked of 2
    expect((await adminDo({ action: "approve", commitmentId: (await commitmentOf(2, 2)).id })).status).toBe(200);
    await db.exec(`update steward_shifts set max_holders = 1 where id = 2`);
    expect(await adminDo({ action: "approve", commitmentId: (await commitmentOf(3, 2)).id })).toMatchObject({ status: 409 });
    expect((await commitmentOf(3, 2)).status).toBe("pending_approval");
  });

  it("an archived shift's holder still sees it to check in for last month", async () => {
    await db.exec(`insert into steward_shift_commitments (shift_id, member_id, status, started_at) values (1, 2, 'active', now() - interval '70 days')`);
    expect((await adminDo({ action: "archive", shiftId: 1 })).status).toBe(200);
    signIn("ben");
    const page = renderToStaticMarkup(await StewardShiftsPage());
    expect(page).toContain("Your shift ended this month.");
    expect(page).toContain(`Check in for ${monthWords(previousMonth(periodMonth()))}`);
    signIn("cy");
    expect(renderToStaticMarkup(await StewardShiftsPage())).not.toContain("Snacks");
  });

  it("an archived shift can't be asked for, and archiving ends who held it", async () => {
    await member("ben", { action: "commit", shiftId: 1 });
    await adminDo({ action: "approve", commitmentId: (await commitmentOf(2, 1)).id });
    expect((await adminDo({ action: "archive", shiftId: 1 })).status).toBe(200);
    expect((await commitmentOf(2, 1)).status).toBe("ended");
    expect((await member("cy", { action: "commit", shiftId: 1 })).status).toBe(404);
  });
});

describe("only your own shift", () => {
  it("stepping down and checking in act on the member's own commitment; someone else's is not found", async () => {
    await member("ben", { action: "commit", shiftId: 1 });
    const ben = (await commitmentOf(2, 1)).id;
    // Not confirmed yet: no check-in.
    expect((await member("ben", { action: "checkin", commitmentId: ben, note: "Did it" })).status).toBe(409);
    await adminDo({ action: "approve", commitmentId: ben });

    expect((await member("cy", { action: "checkin", commitmentId: ben, note: "Not mine" })).status).toBe(404);
    expect((await member("cy", { action: "step_down", commitmentId: ben })).status).toBe(404);
    expect((await commitmentOf(2, 1)).status).toBe("active");

    expect((await member("ben", { action: "checkin", commitmentId: ben, note: "Stocked coffee on Fridays" })).status).toBe(200);
    expect((await member("ben", { action: "checkin", commitmentId: ben, note: "Stocked coffee and tea on Fridays" })).status).toBe(200);
    const checkins = await db.sql<{ period_month: string; note: string }>(`select period_month, note from steward_shift_checkins`);
    expect(checkins).toEqual([{ period_month: periodMonth(), note: "Stocked coffee and tea on Fridays" }]);

    const [{ id: checkinId }] = await db.sql<{ id: number }>(`select id from steward_shift_checkins`);
    expect((await adminDo({ action: "verify", checkinId })).status).toBe(200);
    expect((await member("ben", { action: "checkin", commitmentId: ben, note: "Changed" })).status).toBe(409);

    // Last month: only if they held it then (confirmed just now, so no); any other month is refused.
    const last = previousMonth(periodMonth());
    expect((await member("ben", { action: "checkin", commitmentId: ben, note: "Late", month: last })).status).toBe(409);
    await db.exec(`update steward_shift_commitments set started_at = now() - interval '40 days' where id = ${ben}`);
    expect((await member("ben", { action: "checkin", commitmentId: ben, note: "Did last month too", month: last })).status).toBe(200);
    expect((await member("ben", { action: "checkin", commitmentId: ben, note: "Old", month: "2020-01" })).status).toBe(400);

    expect((await member("ben", { action: "step_down", commitmentId: ben })).status).toBe(200);
    expect((await commitmentOf(2, 1)).status).toBe("ended");
    // Ended: the place is open again.
    expect((await member("cy", { action: "commit", shiftId: 1 })).status).toBe(200);
  });
});

describe("the month's credits", () => {
  it("count only held shifts of members not disabled, and the CSV defuses formulas", async () => {
    const month = periodMonth();
    await db.exec(`update steward_shifts set title = '=HYPERLINK("http://evil.test")' where id = 2;
      insert into steward_shift_commitments (shift_id, member_id, status, started_at, ended_at) values
        (1, 2, 'active', now(), null),          -- Ben holds Snacks: counts
        (2, 2, 'active', now(), null),          -- Ben holds the greeter too: counts
        (2, 3, 'pending_approval', null, null), -- Cy asked: doesn't
        (1, 3, 'ended', now(), now()),          -- Cy stepped down: doesn't
        (2, 5, 'active', now(), null);          -- Eve is disabled: doesn't
      insert into steward_shift_checkins (commitment_id, period_month, note, verified_at, verified_by_member_id)
        select id, '${month}', '@SUM(1+1) stocked', now(), 1 from steward_shift_commitments where member_id = 2 and shift_id = 1;`);
    signIn("ana");
    const board = await (await adminGet(new Request(`http://localhost/api/admin/steward-shifts?month=${month}`))).json();
    expect(board.summary).toHaveLength(1);
    expect(board.summary[0]).toMatchObject({ memberId: 2, name: "Ben Sample", creditCents: 4000, verifiedCents: 2500 });

    const csv = await (await adminGet(new Request(`http://localhost/api/admin/steward-shifts?month=${month}&format=csv`))).text();
    const lines = csv.trim().split("\r\n");
    expect(lines).toHaveLength(3);
    expect(csv).toContain(`"'=HYPERLINK(""http://evil.test"")"`);
    expect(csv).toContain("'@SUM(1+1) stocked");
    expect(csv).not.toMatch(/,=|,@|,\+|,-/);
    expect(csv).not.toContain("@example.test");

    // A month before anyone started holds nothing.
    signIn("ana");
    const earlier = await (await adminGet(new Request(`http://localhost/api/admin/steward-shifts?month=2020-01`))).json();
    expect(earlier.summary).toEqual([]);
  });

  it("slugify never leaves a trailing hyphen (the create route appends -<suffix>, 081 refuses --)", () => {
    const slug = slugify(`${"a".repeat(59)} b and more`);
    expect(slug).toBe("a".repeat(59));
    expect(`${slug}-x1`).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
  });

  it("csvCell quotes and defuses every formula prefix", () => {
    for (const p of ["=", "+", "-", "@", "\t", "\r"]) expect(csvCell(`${p}1`).replace(/^"/, "")).toMatch(/^'/);
    expect(csvCell(-5)).toBe("-5");
    expect(csvCell('a "b", c')).toBe('"a ""b"", c"');
  });

  it("a past month keeps the credit of someone who has since stepped down or lapsed; this month doesn't", async () => {
    // Ben held Snacks from 70 days ago and stepped down today; Dee held the greeter since then and has lapsed; Eve held
    // it too and has been disabled (nothing, any month).
    await db.exec(`insert into steward_shift_commitments (shift_id, member_id, status, started_at, ended_at) values
      (1, 2, 'ended', now() - interval '70 days', now()),
      (2, 4, 'active', now() - interval '70 days', null),
      (2, 5, 'active', now() - interval '70 days', null);`);
    const last = previousMonth(periodMonth());
    signIn("ana");
    const before = await (await adminGet(new Request(`http://localhost/api/admin/steward-shifts?month=${last}`))).json();
    expect(before.summary.map((r: { memberId: number; creditCents: number }) => [r.memberId, r.creditCents]).sort())
      .toEqual([[2, 2500], [4, 1500]]);
    signIn("ana");
    const now = await (await adminGet(new Request(`http://localhost/api/admin/steward-shifts?month=${periodMonth()}`))).json();
    expect(now.summary).toEqual([]);
    // The admin sees Dee flagged.
    expect(now.shifts[1].commitments[0]).toMatchObject({ memberName: "Dee Sample", memberEligible: false });

    // Ben stepped down today, but can still check in for last month (he held it through it); not for this month.
    const ben = (await commitmentOf(2, 1)).id;
    expect((await member("ben", { action: "checkin", commitmentId: ben, note: "This month" })).status).toBe(409);
    expect((await member("ben", { action: "checkin", commitmentId: ben, note: "Stocked all month", month: last })).status).toBe(200);
    signIn("ben");
    expect(renderToStaticMarkup(await StewardShiftsPage())).toContain("Your shift ended this month.");
    // He asks again: last month's check-in stays on the card beside the new ask.
    expect((await member("ben", { action: "commit", shiftId: 1 })).status).toBe(200);
    signIn("ben");
    const again = renderToStaticMarkup(await StewardShiftsPage());
    expect(again).toContain("Withdraw");
    expect(again).toContain("Stocked all month");

    // Dee sees only her own shift: last month's check-in and Step down; she can't ask for anything.
    signIn("dee");
    const deePage = renderToStaticMarkup(await StewardShiftsPage());
    expect(deePage).toContain("Your membership has lapsed");
    expect(deePage).toContain("Greeter");
    expect(deePage).not.toContain("Snacks");
    expect(deePage).toContain(`Check in for ${monthWords(last)}`);
    expect(deePage).not.toContain(`Check in for ${monthWords(periodMonth())}`);
    const dee = (await commitmentOf(4, 2)).id;
    expect((await member("dee", { action: "commit", shiftId: 1 })).status).toBe(403);
    expect((await member("dee", { action: "checkin", commitmentId: dee, note: "Greeted all November", month: last })).status).toBe(200);
    expect((await member("dee", { action: "checkin", commitmentId: dee, note: "This month" })).status).toBe(403);
    expect((await member("eve", { action: "step_down", commitmentId: dee })).status).toBe(403);
    expect((await member("dee", { action: "step_down", commitmentId: dee })).status).toBe(200);
  });

  it("creditSummary leaves out a commitment in the month it ended", () => {
    const rows = creditSummary("2026-12",
      [{ id: 1, slug: "s", title: "S", description: "", cadence: "weekly", monthly_credit_cents: 1000, max_holders: 1, active: false, sort_order: 0 }],
      [{ id: 1, shift_id: 1, member_id: 1, status: "ended", started_at: "2026-12-01T12:00:00Z", ended_at: "2026-12-20T12:00:00Z", note: null, created_at: "2026-12-01T12:00:00Z" }],
      [{ id: 1, name: "A", disabled: false, eligible: true }], []);
    expect(rows).toEqual([]);
    expect(creditCsv("2026-12", rows)).toBe("Month,Member,Member id,Shift,Monthly credit ($),Checked in,Verified,Check-in note\r\n");
  });
});

describe("admin", () => {
  it("adds the starter shifts once, at no credit, and edits one", async () => {
    expect(await adminDo({ action: "seed" })).toEqual({ status: 200, body: { ok: true, made: STARTER_SHIFTS.length } });
    expect(await adminDo({ action: "seed" })).toEqual({ status: 200, body: { ok: true, made: 0 } });
    const seeded = await db.sql<{ id: number; monthly_credit_cents: number }>(`select id, monthly_credit_cents from steward_shifts where id > 2`);
    expect(seeded.map((s) => s.monthly_credit_cents)).toEqual([0, 0, 0, 0]);
    const res = await adminDo({ action: "update", shiftId: seeded[0].id, title: "Supplies", cadence: "monthly", monthly_credit_dollars: 30, max_holders: 1 });
    expect(res.status).toBe(200);
    expect((await db.sql(`select title, cadence, monthly_credit_cents from steward_shifts where id = $1`, [seeded[0].id]))[0])
      .toEqual({ title: "Supplies", cadence: "monthly", monthly_credit_cents: 3000 });
    expect((await adminDo({ action: "create", title: "", cadence: "weekly" })).status).toBe(400);
    const audits = await db.sql<{ n: number }>(`select count(*)::int n from admin_actions where action = 'steward_shift_changed'`);
    expect(audits[0].n).toBe(3);
  });
});

describe("pages", () => {
  it("the member board shows holders by name only and open places; no email", async () => {
    await db.exec(`insert into steward_shift_commitments (shift_id, member_id, status, started_at) values (2, 2, 'active', now())`);
    signIn("cy");
    const html = renderToStaticMarkup(await StewardShiftsPage());
    expect(html).toContain("Held by Ben S.");
    expect(html).toContain("1 place open");
    expect(html).toContain("$25");
    expect(html).not.toContain("@example.test");
    signIn("dee");
    expect(renderToStaticMarkup(await StewardShiftsPage())).toContain('data-testid="shifts-members-only"');
  });

  it("the admin page lists the asks and the month's credits", async () => {
    await member("ben", { action: "commit", shiftId: 1, note: "Fridays" });
    signIn("ana");
    const html = renderToStaticMarkup(await AdminStewardShiftsPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("1 waiting to be confirmed");
    expect(html).toContain("Ben Sample");
    expect(html).toContain("Download CSV");
  });
});
