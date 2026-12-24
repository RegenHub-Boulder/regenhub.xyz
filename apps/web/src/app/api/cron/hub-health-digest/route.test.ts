/** The monthly hub pulse on a real Postgres that cuts lists at 1000 rows as PostgREST does; SES faked at the network. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "../../../../../test/pgDb";
import { accepted, cronRequest, failingReads, fakeSes, rejected } from "../../../../../test/support/cronMail";
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
import { createServiceClient } from "@/lib/supabase/admin";
import { unsubscribeUrl } from "@/lib/newsletter";
import { POST } from "./route";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
let db: PgDb;
let ses: ReturnType<typeof fakeSes>;
const run = async () => { const res = await POST(cronRequest("/api/cron/hub-health-digest")); return { status: res.status, body: await res.json() }; };
const mailed = () => ses.mails.map((m) => m.to);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-01T15:00:00Z"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  ses = fakeSes();
  db = await makePgDb({ maxRows: 1000 });
  vi.mocked(createServiceClient).mockReturnValue(db as never);
  await db.sql(`insert into members (name, email, disabled) values
    ('Ana', 'Ana@Example.test', false), ('Ben', ' ben@example.test ', false), ('Cy', 'cy@example.test', false), ('Dee', 'dee@example.test', true)`);
});
afterEach(async () => {
  vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  await db.close();
});

describe("POST /api/cron/hub-health-digest", () => {
  it("goes to each enabled member once a month; a second run is a no-op", async () => {
    expect((await run()).body).toMatchObject({ month: "2026-11", sent: 3, recipients: 3 });
    expect(mailed()).toEqual(["ana@example.test", "ben@example.test", "cy@example.test"]);
    expect((await run()).body).toMatchObject({ skipped: true, month: "2026-11" });
    expect(ses.mails).toHaveLength(3);
  });

  it("leaves out people who unsubscribed (however their address is written) and addresses that bounced", async () => {
    await db.exec(`insert into email_unsubscribes (email) values ('ben@example.test');
      insert into email_suppressions (email, reason) values ('cy@example.test', 'bounce');`);
    expect((await run()).body).toMatchObject({ sent: 1, recipients: 1 });
    expect(mailed()).toEqual(["ana@example.test"]);
  });

  it("sends before migration 077 (no suppression list yet)", async () => {
    await db.exec("drop table email_suppressions cascade");
    expect((await run()).body).toMatchObject({ sent: 3 });
  });

  it("every copy carries that person's own unsubscribe link and the one-click headers", async () => {
    await run();
    const link = unsubscribeUrl("ben@example.test", "https://regenhub.test");
    const mail = ses.mails.find((m) => m.to === "ben@example.test")!;
    expect(mail.headers).toEqual({ "List-Unsubscribe": `<${link}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
    expect(mail.text).toContain(link);
    expect(mail.html.replace(/&#38;/g, "&")).toContain(`href="${link}"`);
  });

  it("counts and reaches past 1000 rows", async () => {
    await db.exec(`
      insert into members (name, email) select 'M' || g, 'm' || g || '@example.test' from generate_series(1, 1100) g;
      insert into email_unsubscribes (email) select 'm' || g || '@example.test' from generate_series(1, 1099) g;
      insert into access_logs (member_id, method, result, created_at) select m.id, 'pin', 'granted', '2026-11-10T18:00:00Z' from members m where m.name like 'M%';
      insert into access_logs (member_id, method, result, created_at) select m.id, 'pin', 'granted', '2026-11-11T18:00:00Z' from members m where m.name = 'M1100';`);
    const { body } = await run();
    expect(body.stats).toMatchObject({ totalVisits: 1101, distinctVisitors: 1100 });
    expect(mailed()).toContain("m1100@example.test");
    expect(body.recipients).toBe(4);
  });

  it.each(["subscriptions", "members", "access_logs", "day_codes", "free_day_claims", "email_unsubscribes", "email_suppressions"])(
    "a failed read of %s is a 500 with nothing sent, and the month can still go out", async (table) => {
      vi.mocked(createServiceClient).mockReturnValue(failingReads(db, table) as never);
      expect((await run()).status).toBe(500);
      expect(ses.mails).toEqual([]);
      vi.mocked(createServiceClient).mockReturnValue(db as never);
      expect((await run()).body).toMatchObject({ sent: 3 });
    });

  it("stops at the mail service's daily quota and says how many weren't tried", async () => {
    ses.answer = (_m, n) => n === 0 ? accepted(n)
      : new Response(JSON.stringify({ message: "Daily message quota exceeded" }), { status: 400, headers: { "x-amzn-ErrorType": "LimitExceededException" } });
    expect((await run()).body).toMatchObject({ sent: 1, failed: 1, not_tried: 1 });
    expect(ses.mails).toHaveLength(2);
  });

  it("if SES refuses every copy the month stays open; if any went out it doesn't", async () => {
    ses.answer = rejected;
    expect((await run()).body).toMatchObject({ sent: 0, failed: 3 });
    ses.answer = (_m, n) => (n === 3 ? accepted(n) : rejected());
    expect((await run()).body).toMatchObject({ sent: 1, failed: 2 });
    expect((await run()).body).toMatchObject({ skipped: true });
  });
});
