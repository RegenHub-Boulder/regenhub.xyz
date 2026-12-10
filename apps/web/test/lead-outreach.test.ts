import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "./pgDb";
import { makeSupabaseMock } from "./mockSupabase";

// Warm leads (T-661) against a real Postgres with every migration applied (078 included): the aggregation, the
// exclusions, the notes and claims (078's SQL functions), the site routes and the CSV. Faked: only the signed-in
// session for the routes.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));

import { createServiceClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { annotateLead, boulderDate, checkAnnotation, claimLead, csvCell, filterFromParams, filterLeads, leadsCsv, readLeads } from "@/lib/leadOutreach";
import { GET as listRoute, POST as writeRoute } from "@/app/api/admin/leads/route";
import { GET as exportRoute } from "@/app/api/admin/leads/export/route";

let db: PgDb;
afterAll(async () => { await db?.close(); });

beforeAll(async () => {
  db = await makePgDb();
  await db.exec(`
    insert into members (id, name, email, member_type, is_coop_member, is_admin, disabled, day_passes_balance) values
      (1, 'Jose Coop', 'jose@example.test', 'day_pass', true, false, false, 0),
      (2, 'Mia Coop', 'mia@example.test', 'day_pass', true, false, false, 0),
      (3, 'Hal Desk', 'hal@example.test', 'hot_desk', false, false, false, 0),
      (4, 'Cleo Paying', 'cleo@example.test', 'day_pass', false, false, false, 0),
      (5, 'Pia Pass', 'pia@example.test', 'day_pass', false, false, false, 3),
      (6, 'Dex Disabled', 'dex@example.test', 'day_pass', false, false, true, 0),
      (7, 'Vic Visitor', 'vic@example.test', 'day_pass', false, false, false, 0),
      (8, 'Dora Disabled Coop', 'dora@example.test', 'day_pass', true, false, true, 0);
    select setval('members_id_seq', 100);
    insert into subscriptions (member_id, payment_rail, stripe_subscription_id, stripe_customer_id, stripe_price_id, plan_key, monthly_cents, net_cents, status)
      values (4, 'stripe', 'sub_cleo', 'cus_cleo', 'price_b', 'member_basic', 3000, 3000, 'active');
    -- Sam: the same person in three places, with messy emails.
    insert into free_day_claims (email, name, status, created_at) values
      ('  Sam@Example.TEST ', 'Sam Lee', 'reserved', now() - interval '20 days'),
      ('vic@example.test', 'Vic Visitor', 'activated', now() - interval '10 days'),
      ('hal@example.test', 'Hal Desk', 'activated', now() - interval '90 days'),
      ('unsub@example.test', 'Una Unsub', 'reserved', now() - interval '5 days'),
      ('bounce@example.test', 'Bo Bounce', 'reserved', now() - interval '5 days'),
      ('declined@example.test', 'Dee Declined', 'cancelled', now() - interval '6 days'),
      ('pia@example.test', 'Pia Pass', 'reserved', now() - interval '14 days');
    -- Pia: 2 bought passes left + her approved free day's pass (the free-day trigger set it; pin it to 3).
    update members set day_passes_balance = 3 where id = 5;
    insert into interests (email, name, created_at) values
      ('sam@example.test', null, now() - interval '30 days'),
      ('cleo@example.test', 'Cleo Paying', now() - interval '40 days'),
      ('=HYPERLINK("http://evil.test")@example.test', '=HYPERLINK("http://evil.test","x")', now() - interval '1 day'),
      ('jose@example.test', 'Jose Coop', now() - interval '50 days');
    insert into applications (email, name, about, status, created_at) values
      ('SAM@example.test', 'Sam Lee', 'Builds solar co-ops', 'pending', now() - interval '2 days'),
      ('rex@example.test', 'Rex Rejected', null, 'rejected', now() - interval '3 days');
    insert into purchases (member_id, email, kind, amount_cents, passes_granted, created_at)
      values (5, 'pia@example.test', 'five_pack', 12500, 5, now() - interval '15 days');
    insert into email_unsubscribes (email) values ('unsub@example.test');
    insert into email_suppressions (email, reason) values ('bounce@example.test', 'bounce');
    -- Vic came in on two different days (three entries).
    insert into access_logs (member_id, method, result, created_at) values
      (7, 'pin', 'granted', now() - interval '10 days'), (7, 'pin', 'granted', now() - interval '10 days' + interval '1 hour'),
      (7, 'pin', 'granted', now() - interval '3 days'), (7, 'pin', 'denied', now() - interval '2 days');
  `);
  vi.mocked(createServiceClient).mockReturnValue(db as never);
});

const signInAs = (member: object | null) => {
  const session = makeSupabaseMock({ auth: { user: member ? { id: "u1", email: "x@example.test" } : null }, selects: { members: { data: member } } });
  vi.mocked(createClient).mockResolvedValue(session as never);
};
const JOSE = { id: 1, name: "Jose Coop", is_admin: false, is_coop_member: true, disabled: false };

describe("aggregation", () => {
  it("one lead per normalized email; members, co-op, disabled, unsubscribed, bounced and rejected left out", async () => {
    const { leads, ready } = await readLeads(db as never);
    expect(ready).toBe(true);
    const emails = leads.map((l) => l.email).sort();
    // Not declined@ (a turned-down free day), as a rejected application isn't.
    expect(emails).toEqual(['=hyperlink("http://evil.test")@example.test', "pia@example.test", "sam@example.test", "vic@example.test"]);
    const sam = leads.find((l) => l.email === "sam@example.test")!;
    expect(sam.name).toBe("Sam Lee");
    expect(sam.sources.map((s) => s.source).sort()).toEqual(["application", "free_day", "interest"]);
    expect(sam.freeDay).toBe("unused");
    expect(sam.about).toBe("Builds solar co-ops");
    const vic = leads.find((l) => l.email === "vic@example.test")!;
    expect(vic.visits).toBe(2);
    expect(vic.freeDay).toBe("visited");
    const pia = leads.find((l) => l.email === "pia@example.test")!;
    // Balance 3 = 2 bought passes left + her approved, unused free day's pass.
    expect(pia.passesLeft).toBe(2);
    expect(pia.freeDay).toBe("unused");
    expect(pia.sources[0].label).toBe("Bought a 5-pack");
  });

  it("filters by source, visits and search", async () => {
    const { leads } = await readLeads(db as never);
    expect(filterLeads(leads, { source: "free_day_unused" }).map((l) => l.email).sort()).toEqual(["pia@example.test", "sam@example.test"]);
    expect(filterLeads(leads, { source: "free_day_visited" }).map((l) => l.email)).toEqual(["vic@example.test"]);
    expect(filterLeads(leads, { source: "day_pass" }).map((l) => l.email)).toEqual(["pia@example.test"]);
    expect(filterLeads(leads, { hasVisited: true }).map((l) => l.email)).toEqual(["vic@example.test"]);
    expect(filterLeads(leads, { q: "solar" }).map((l) => l.email)).toEqual(["sam@example.test"]);
    // A repeated query parameter takes the first value rather than crashing the page.
    expect(filterFromParams({ q: ["solar", "x"], status: ["all"] })).toMatchObject({ q: "solar", status: "all" });
  });

  it("follow-up dates must be real dates", () => {
    for (const bad of ["Dec 15", "2026-02-30", "15/12/2026", "tomorrow", "2026-02-30T10:00Z", "2026-12-15T24:00Z", "2026-12-15T23:59:60Z", "2026-12-15T10:00+25:00"]) expect(checkAnnotation({ nextFollowupAt: bad })).toHaveProperty("error");
    expect(checkAnnotation({ nextFollowupAt: "2026-12-15" })).toMatchObject({ p_next_followup_at: "2026-12-15T18:00:00.000Z" });
    expect(checkAnnotation({ nextFollowupAt: "" })).toMatchObject({ p_clear_followup: true });
    // An evening in Boulder is that day there, not the next UTC day (the page, the MCP and the CSV all use this).
    const evening = checkAnnotation({ nextFollowupAt: "2026-12-15T20:00-07:00" });
    expect(evening).toMatchObject({ p_next_followup_at: "2026-12-16T03:00:00.000Z" });
    expect(boulderDate("2026-12-16T03:00:00.000Z")).toBe("2026-12-15");
    expect(boulderDate("2026-12-15")).toBe("2026-12-15");
    expect(checkAnnotation({ nextFollowupAt: "2026-12-15T10:00+14:59" })).toHaveProperty("error");
  });
});

describe("notes and claims", () => {
  it("a note is signed by the member who wrote it; status and location stick", async () => {
    const r = await annotateLead(db as never, { id: 1, isAdmin: false }, " SAM@example.test", {
      status: "prime_boulder", locationNote: "Boulder", note: "Met at Boulder Blockchain",
    });
    expect(r.ok).toBe(true);
    expect(await db.sql("select lead_email, author_member_id, note from lead_outreach_notes")).toEqual([
      { lead_email: "sam@example.test", author_member_id: 1, note: "Met at Boulder Blockchain" },
    ]);
    const sam = (await readLeads(db as never)).leads.find((l) => l.email === "sam@example.test")!;
    expect(sam).toMatchObject({ status: "prime_boulder", locationNote: "Boulder" });
    expect(sam.notes).toEqual([expect.objectContaining({ by: "Jose Coop", byId: 1, text: "Met at Boulder Blockchain", kind: "note" })]);
    expect(filterLeads((await readLeads(db as never)).leads, { status: "prime_boulder" }).map((l) => l.email)).toEqual(["sam@example.test"]);
  });

  it("refuses an email that isn't a lead, and a bad status", async () => {
    expect(await annotateLead(db as never, { id: 1, isAdmin: false }, "stranger@example.test", { note: "hi" })).toMatchObject({ ok: false, status: 404 });
    expect(await annotateLead(db as never, { id: 1, isAdmin: false }, "sam@example.test", { status: "vip" })).toMatchObject({ ok: false, status: 400 });
  });

  it("a claim is one member's; another can't take or drop it; a site admin can let it go", async () => {
    expect(await claimLead(db as never, { id: 1, isAdmin: false }, "vic@example.test", "claim")).toMatchObject({ ok: true });
    expect(await claimLead(db as never, { id: 2, isAdmin: false }, "vic@example.test", "claim")).toMatchObject({ ok: false, status: 409, error: "Jose Coop has claimed this lead." });
    expect(await claimLead(db as never, { id: 2, isAdmin: false }, "vic@example.test", "unclaim")).toMatchObject({ ok: false, status: 409 });
    // A site admin can let it go, but can't claim over it.
    expect(await claimLead(db as never, { id: 2, isAdmin: true }, "vic@example.test", "claim")).toMatchObject({ ok: false, status: 409 });
    const contacted = await claimLead(db as never, { id: 2, isAdmin: false }, "vic@example.test", "contacted");
    expect(contacted.ok && contacted.lead).toMatchObject({ status: "contacted", claimedBy: { id: 1 } });
    expect(contacted.ok && contacted.lead && contacted.lead.lastContactedAt).toBeTruthy();
    expect(await claimLead(db as never, { id: 2, isAdmin: true }, "vic@example.test", "unclaim")).toMatchObject({ ok: true, lead: { claimedBy: null } });
  });
});

describe("CSV", () => {
  it("escapes cells a spreadsheet would run as a formula", () => {
    for (const bad of ["=1+1", "+1", "-1", "@SUM(A1)", "\tx", "\rx"]) expect(csvCell(bad).replace(/^"/, "").startsWith("'")).toBe(true);
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell("plain")).toBe("plain");
  });

  it("the export holds no live formula", async () => {
    const csv = leadsCsv((await readLeads(db as never)).leads);
    const cells = csv.split("\r\n").filter(Boolean).flatMap((line) => line.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/));
    expect(cells.length).toBeGreaterThan(10);
    for (const c of cells) expect(c.replace(/^"/, "")).not.toMatch(/^[=+\-@\t\r]/);
    expect(csv).toContain(`"'=HYPERLINK(""http://evil.test"",""x"")"`);
  });
});

describe("routes (People → Outreach)", () => {
  beforeEach(() => { vi.mocked(createServiceClient).mockReturnValue(db as never); });

  it("a co-op member lists, writes (signed as themself) and downloads", async () => {
    signInAs(JOSE);
    const list = await listRoute(new Request("http://localhost/api/admin/leads?source=free_day_unused"));
    expect(list.status).toBe(200);
    expect((await list.json()).leads.map((l: { email: string }) => l.email).sort()).toEqual(["pia@example.test", "sam@example.test"]);

    const write = await writeRoute(new Request("http://localhost/api/admin/leads", {
      method: "POST", body: JSON.stringify({ email: "pia@example.test", action: "annotate", note: "Works in AI", location_note: "Lives in Denver now", status: "not_in_boulder" }),
    }));
    expect(write.status).toBe(200);
    expect(await db.sql("select author_member_id from lead_outreach_notes where lead_email = 'pia@example.test'")).toEqual([{ author_member_id: 1 }]);

    const csv = await exportRoute(new Request("http://localhost/api/admin/leads/export?status=out"));
    expect(csv.headers.get("content-type")).toMatch(/text\/csv/);
    const text = await csv.text();
    expect(text).toContain("pia@example.test");
    expect(text).not.toContain("sam@example.test");
  });

  it("a disabled co-op member and a plain member are refused", async () => {
    for (const m of [{ ...JOSE, id: 8, disabled: true }, { id: 7, name: "Vic", is_admin: false, is_coop_member: false, disabled: false }, null]) {
      signInAs(m);
      expect((await listRoute(new Request("http://localhost/api/admin/leads"))).status).toBe(403);
      expect((await exportRoute(new Request("http://localhost/api/admin/leads/export"))).status).toBe(403);
      expect((await writeRoute(new Request("http://localhost/api/admin/leads", { method: "POST", body: JSON.stringify({ email: "sam@example.test", action: "claim" }) }))).status).toBe(403);
    }
  });
});
