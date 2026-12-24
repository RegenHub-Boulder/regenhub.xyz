/** The daily nudges on a real Postgres that cuts lists at 1000 rows as PostgREST does; SES faked at the network. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "../../../../../test/pgDb";
import { cronRequest, failingReads, fakeSes, rejected, unclear } from "../../../../../test/support/cronMail";
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
import { createServiceClient } from "@/lib/supabase/admin";
import { unsubscribeUrl } from "@/lib/newsletter";
import { POST } from "./route";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
const NOW = Date.parse("2026-12-10T16:00:00Z");
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString();
let db: PgDb;
let ses: ReturnType<typeof fakeSes>;
const run = async () => { const res = await POST(cronRequest("/api/cron/lifecycle-nudges")); return { status: res.status, body: await res.json() }; };
const mailed = () => ses.mails.map((m) => m.to.split("@")[0]);

/** A day-pass member made 60 days ago, with passes left and visits that many days ago. */
async function person(name: string, passes: number, visits: number[] = []) {
  const [{ id }] = await db.sql<{ id: number }>(
    "insert into members (name, email, member_type, day_passes_balance, created_at) values ($1, $2, 'day_pass', $3, $4) returning id",
    [name, `${name.toLowerCase()}@example.test`, passes, daysAgo(60)]);
  for (const v of visits) await db.sql("insert into access_logs (member_id, method, result, created_at) values ($1, 'pin', 'granted', $2)", [id, daysAgo(v)]);
  return id;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, "error").mockImplementation(() => {});
  ses = fakeSes();
  db = await makePgDb({ maxRows: 1000 });
  vi.mocked(createServiceClient).mockReturnValue(db as never);
});
afterEach(async () => {
  vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  await db.close();
});

describe("POST /api/cron/lifecycle-nudges", () => {
  it("sends at most 5, the most engaged first; the rest go the next day and nobody hears twice", async () => {
    for (const n of ["Never1", "Never2", "Never3"]) await person(n, 1);
    await person("Back1", 2, [10]);
    await person("Back2", 2, [10]);
    await person("Empty1", 0, [5]);
    await person("TooSoon", 0, [1]);
    expect((await run()).body).toMatchObject({ nudged: 5, eligible: 6, deferred_to_next_run: 1 });
    expect(mailed()).toEqual(["empty1", "back1", "back2", "never1", "never2"]);
    vi.setSystemTime(NOW + 86_400_000);
    await run();
    expect(mailed().slice(5)).toEqual(["toosoon", "never3"]);
  });

  it("14 days of quiet after any nudge, and the same nudge never comes twice", async () => {
    const id = await person("Ana", 2, [10]);
    await run();
    expect(ses.mails).toHaveLength(1);
    await db.sql("update members set day_passes_balance = 0 where id = $1", [id]);
    vi.setSystemTime(NOW + 13 * 86_400_000);
    await run();
    expect(ses.mails).toHaveLength(1);
    vi.setSystemTime(NOW + 15 * 86_400_000);
    expect((await run()).body.results).toMatchObject([{ type: "balance_empty", sent: true }]);
    vi.setSystemTime(NOW + 40 * 86_400_000);
    await run();
    expect(ses.mails).toHaveLength(2);
  });

  it("leaves out people who unsubscribed, bounced or have a plan; the rest get their own unsubscribe link and headers", async () => {
    for (const n of ["Left", "Bounced", "Ok"]) await person(n, 1);
    await db.exec(`update members set email = ' Left@Example.test ' where name = 'Left';
      insert into email_unsubscribes (email) values ('left@example.test');
      insert into email_suppressions (email, reason) values ('bounced@example.test', 'bounce');`);
    await run();
    expect(mailed()).toEqual(["ok"]);
    const link = unsubscribeUrl("ok@example.test", "https://regenhub.test");
    expect(ses.mails[0].headers).toEqual({ "List-Unsubscribe": `<${link}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
    expect(ses.mails[0].text).toContain(link);
    // Left out before claiming: nothing recorded against them.
    expect(await db.sql("select 1 from admin_actions where action like 'nudge_%'")).toHaveLength(1);
  });

  it("past 1000 visits and 1000 members: a regular isn't told they've never been in, and the last member is seen", async () => {
    await db.exec(`
      insert into members (name, email, member_type, day_passes_balance, created_at)
        select 'M' || g, 'm' || g || '@example.test', 'day_pass', 0, '${daysAgo(60)}' from generate_series(1, 1100) g;
      insert into access_logs (member_id, method, result, created_at)
        select id, 'pin', 'granted', '${daysAgo(0)}' from members;`);
    await person("Regular", 3, [1]); // in yesterday: no nudge is due, unless that visit is cut off
    await person("Empty", 0, [5]);
    const { body } = await run();
    expect(body.checked).toBe(1102);
    expect(mailed()).toEqual(["empty"]);
  });

  it("a send SES refused gives the nudge back, so the next day's run sends it", async () => {
    await person("Ana", 1);
    ses.answer = (_m, n) => (n === 0 ? new Response("{}", { status: 429, headers: { "x-amzn-ErrorType": "TooManyRequestsException" } }) : rejected());
    expect((await run()).body).toMatchObject({ nudged: 0, results: [{ sent: false }] });
    expect((await run()).body).toMatchObject({ nudged: 0 });
    ses.answer = null;
    expect((await run()).body).toMatchObject({ nudged: 1 });
    expect((await run()).body).toMatchObject({ nudged: 0 });
    expect(ses.mails).toHaveLength(3);
  });

  it("a send SES may have taken keeps the nudge: never a second copy", async () => {
    await person("Ana", 1);
    ses.answer = unclear;
    await run();
    ses.answer = null;
    vi.setSystemTime(NOW + 20 * 86_400_000);
    await run();
    expect(ses.mails).toHaveLength(1);
  });

  it("on Resend, an unclear answer is asked again at once with the same key", async () => {
    await person("Ana", 1);
    vi.stubEnv("EMAIL_PROVIDER", "resend");
    vi.stubEnv("RESEND_API_KEY", "re_test_only");
    const keys: (string | null)[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      keys.push(new Headers(init.headers).get("idempotency-key"));
      if (keys.length === 1) throw new Error("socket hang up");
      return new Response(JSON.stringify({ id: "r1" }), { status: 200, headers: { "content-type": "application/json" } });
    }));
    expect((await run()).body).toMatchObject({ nudged: 1 });
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/^nudge:never_visited:\d+$/);
    expect(keys[1]).toBe(keys[0]);
  });

  it("on Resend, an unclear answer then a refusal keeps the nudge: the first copy may have gone", async () => {
    await person("Ana", 1);
    vi.stubEnv("EMAIL_PROVIDER", "resend");
    vi.stubEnv("RESEND_API_KEY", "re_test_only");
    let asked = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      if (++asked === 1) throw new Error("socket hang up");
      return new Response(JSON.stringify({ name: "validation_error", statusCode: 422, message: "Refused" }), { status: 422, headers: { "content-type": "application/json" } });
    }));
    await run();
    expect(asked).toBe(2);
    vi.setSystemTime(NOW + 20 * 86_400_000);
    await run();
    expect(asked).toBe(2);
  });

  it("the daily quota ends the run and gives the nudge back", async () => {
    for (const n of ["Ana", "Ben"]) await person(n, 1);
    ses.answer = () => new Response(JSON.stringify({ message: "Daily message quota exceeded" }), { status: 400, headers: { "x-amzn-ErrorType": "LimitExceededException" } });
    await run();
    expect(ses.mails).toHaveLength(1);
    ses.answer = null;
    expect((await run()).body).toMatchObject({ nudged: 2 });
  });

  it.each(["members", "subscriptions", "access_logs", "email_unsubscribes", "email_suppressions"])(
    "a failed read of %s is a 500 with nothing sent", async (table) => {
      await person("Ana", 1);
      vi.mocked(createServiceClient).mockReturnValue(failingReads(db, table) as never);
      expect((await run()).status).toBe(500);
      expect(ses.mails).toEqual([]);
    });
});
