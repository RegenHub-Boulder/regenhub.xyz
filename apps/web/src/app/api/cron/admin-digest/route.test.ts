/** The morning digest on a real Postgres, with SES faked at the network. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "../../../../../test/pgDb";
import { cronRequest, failingReads, fakeSes, rejected, unclear } from "../../../../../test/support/cronMail";
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
import { createServiceClient } from "@/lib/supabase/admin";
import { POST } from "./route";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
let db: PgDb;
let ses: ReturnType<typeof fakeSes>;
const run = async () => { const res = await POST(cronRequest("/api/cron/admin-digest")); return { status: res.status, body: await res.json() }; };
const at = (iso: string) => vi.setSystemTime(new Date(iso));

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at("2026-12-10T14:00:00Z"); // 7 AM in Boulder
  vi.spyOn(console, "error").mockImplementation(() => {});
  ses = fakeSes();
  db = await makePgDb();
  vi.mocked(createServiceClient).mockReturnValue(db as never);
  await db.sql("insert into members (name, email, is_admin) values ('Robin Admin', 'robin@example.test', true)");
});
afterEach(async () => {
  vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  await db.close();
});
const signup = (email: string, iso: string) => db.sql("insert into interests (email, created_at) values ($1, $2)", [email, iso]);

describe("POST /api/cron/admin-digest", () => {
  it("a quiet day sends nothing and leaves the day open", async () => {
    expect((await run()).body).toMatchObject({ skipped: "nothing to report" });
    expect(ses.mails).toEqual([]);
    expect(await db.sql("select 1 from admin_actions")).toEqual([]);
  });

  it.each([
    // [case, now, first moment of yesterday, first moment of today] in UTC
    ["winter (UTC-7)", "2026-12-10T14:00:00Z", "2026-12-09T07:00:00Z", "2026-12-10T07:00:00Z"],
    ["summer (UTC-6)", "2026-07-10T13:00:00Z", "2026-07-09T06:00:00Z", "2026-07-10T06:00:00Z"],
    ["the day after clocks go forward (23 hours)", "2026-03-09T13:00:00Z", "2026-03-08T07:00:00Z", "2026-03-09T06:00:00Z"],
    ["the day after clocks go back (25 hours)", "2026-11-02T14:00:00Z", "2026-11-01T06:00:00Z", "2026-11-02T07:00:00Z"],
    ["an evening run, already tomorrow in UTC", "2026-12-11T02:00:00Z", "2026-12-09T07:00:00Z", "2026-12-10T07:00:00Z"],
  ])("yesterday is the Boulder day: %s", async (_name, now, from, to) => {
    at(now);
    const ms = (iso: string, d: number) => new Date(Date.parse(iso) + d).toISOString();
    // 1, 2, 4 and 8 signups, so the total says which moments were counted.
    const several = async (n: number, name: string, iso: string) => { for (let i = 0; i < n; i++) await signup(`${name}${i}@example.test`, iso); };
    await several(1, "before", ms(from, -1000));
    await several(2, "first", from);
    await several(4, "last", ms(to, -1000));
    await several(8, "after", to);
    await run();
    expect(ses.mails).toHaveLength(1);
    expect(ses.mails[0].text).toContain("- 6 interest signups");
  });

  it("counts lock-sync failures in the subject, even when they're all there is", async () => {
    await db.sql("insert into lock_sync_runs (failed) values (3)");
    await run();
    expect(ses.mails[0].subject).toBe("RegenHub admin — 3 needs your attention");
  });

  it("a visitor's name is text in the HTML, and as typed in the plain text", async () => {
    const [{ id }] = await db.sql<{ id: number }>("insert into members (name, email) values ('<img src=x onerror=alert(1)>', 'x@example.test') returning id");
    await db.exec(`select acquire_lock_writer('0000000a-0000-4000-8000-00000000beef');
      select set_config('request.headers', '{"x-lock-writer-token":"0000000a-0000-4000-8000-00000000beef"}', false);
      insert into day_codes (member_id, code, pin_slot, expires_at, created_at) values (${id}, '123456', 130, now(), '2026-12-09T18:00:00Z');`);
    await run();
    expect(ses.mails[0].html).not.toContain("<img");
    expect(ses.mails[0].html).toMatch(/(&lt;|&#60;)img src=x onerror=alert\(1\)(&gt;|&#62;)/);
    expect(ses.mails[0].text).toContain("<img src=x onerror=alert(1)>");
  });

  it.each(["applications", "free_day_claims", "subscriptions", "interests", "day_codes", "lock_sync_runs", "members"])(
    "a failed read of %s is a 500 with no email, and the next run still sends", async (table) => {
      await signup("a@example.test", "2026-12-09T18:00:00Z");
      vi.mocked(createServiceClient).mockReturnValue(failingReads(db, table) as never);
      expect((await run()).status).toBe(500);
      expect(ses.mails).toEqual([]);
      vi.mocked(createServiceClient).mockReturnValue(db as never);
      expect((await run()).body).toMatchObject({ sent: 1 });
    });

  it("goes once per Boulder day, and again the next day", async () => {
    await db.sql("insert into lock_sync_runs (failed) values (1)");
    expect((await run()).body).toMatchObject({ sent: 1 });
    at("2026-12-11T06:59:00Z"); // still the 10th in Boulder
    expect((await run()).body).toMatchObject({ skipped: "already sent" });
    expect(ses.mails).toHaveLength(1);
    at("2026-12-11T14:00:00Z");
    expect((await run()).body).toMatchObject({ sent: 1 });
    expect((await db.sql<{ k: string }>("select idempotency_key k from admin_actions order by id")).map((r) => r.k))
      .toEqual(["admin-digest:2026-12-10", "admin-digest:2026-12-11"]);
  });

  it("refused outright, a re-run sends it; possibly sent, a re-run doesn't", async () => {
    await db.sql("insert into lock_sync_runs (failed) values (1)");
    ses.answer = rejected;
    expect((await run()).body).toMatchObject({ sent: 0, failed: 1 });
    ses.answer = unclear;
    expect((await run()).body).toMatchObject({ sent: 0, failed: 1 });
    expect((await run()).body).toMatchObject({ skipped: "already sent" });
    expect(ses.mails).toHaveLength(2);
  });
});
