import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "./pgDb";

/**
 * The daily crons never take a subsidized member's desk (T-1416, migration 083), against a real Postgres. A member
 * moved from a card desk to a subsidy whose old card row went past due (the cancel still finishing) keeps the desk
 * and door code through the past-due sweep, and lifecycle nudges never pick them. Locks and email are fakes.
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
vi.mock("@regenhub/shared", async (importOriginal) => ({
  ...await importOriginal<typeof import("@regenhub/shared")>(),
  clearUserCode: vi.fn(),
}));
vi.mock("@/lib/email", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/email")>(),
  sendEmail: vi.fn(async () => true),
  sendEmailDetailed: vi.fn(async () => ({ ok: true })),
}));
vi.mock("@/lib/regenos/events", () => ({ fetchCollectiveEvents: vi.fn(async () => []) }));

import { POST as pastDueSweep } from "@/app/api/cron/past-due-sweep/route";
import { POST as lifecycleNudges } from "@/app/api/cron/lifecycle-nudges/route";
import { createServiceClient } from "@/lib/supabase/admin";
import { clearSlotSafely, clearUserCode, LOCK_WRITER_BUSY_MESSAGE, withLockWriter } from "@regenhub/shared";
import { downgradeMembershipAccess } from "@/lib/membershipLifecycle";
import { sendEmail, sendEmailDetailed } from "@/lib/email";

const WRITER = "00000000-0000-4000-8000-000005eed000";
let db: PgDb;

async function seed(subsidized: boolean) {
  await db.exec(`select acquire_lock_writer('${WRITER}');
    select set_config('request.headers', '{"x-lock-writer-token":"${WRITER}"}', false);
    insert into members (id, name, email, member_type, pin_code_slot, pin_code, member_approved, desk_access)
      values (7, 'Pat Example', 'pat@example.test', 'cold_desk', 12, '482913', true, true);
    select set_config('request.headers', '{}', false);
    select release_lock_writer('${WRITER}');
    insert into subscriptions (id, member_id, payment_rail, stripe_subscription_id, stripe_customer_id, stripe_price_id, plan_key, monthly_cents, status, past_due_since)
      values (50, 7, 'stripe', 'sub_test_50', 'cus_test_7', 'price_test', 'cold_desk', 15000, 'past_due', now() - interval '10 days');`);
  if (subsidized) {
    await db.exec(`insert into subscriptions (member_id, payment_rail, plan_key, monthly_cents, net_cents, status, subsidy_reason)
      values (7, 'subsidized', 'cold_desk', 0, 0, 'active', 'Facilities manager');`);
  }
}

const cron = (handler: (req: Request) => Promise<Response>) =>
  handler(new Request("http://localhost/api/cron/x", { method: "POST", headers: { Authorization: "Bearer cron-test" } }));
const door = async () => (await db.sql("select member_type, pin_code_slot, pin_code from members where id = 7"))[0];

beforeEach(async () => {
  vi.clearAllMocks();
  process.env.CRON_SECRET = "cron-test";
  db = await makePgDb();
  vi.mocked(createServiceClient).mockReturnValue(db as never);
  vi.mocked(clearUserCode).mockImplementation((slot) =>
    clearSlotSafely(slot, async () => [{ entity: "lock.front_door_lock", ok: true }], ["lock.front_door_lock"]));
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.TELEGRAM_GROUP_CHAT_ID;
  await db.close();
});

describe("past-due sweep", () => {
  it("leaves a subsidized desk's door code alone; the stale card row is only marked", async () => {
    await seed(true);
    const res = await cron(pastDueSweep);
    expect(await res.json()).toMatchObject({ swept: 1, flipped: 1, failed: 0 });
    expect(await door()).toEqual({ member_type: "cold_desk", pin_code_slot: 12, pin_code: "482913" });
    expect(clearUserCode).not.toHaveBeenCalled();
    expect(await db.sql("select payment_rail, status, access_disabled_at is not null disabled from subscriptions order by payment_rail")).toEqual([
      { payment_rail: "stripe", status: "past_due", disabled: true },
      { payment_rail: "subsidized", status: "active", disabled: false },
    ]);
  });

  const secondCard = (plan: string, status = "active", since: string | null = null) => db.sql(`insert into subscriptions
    (id, member_id, payment_rail, stripe_subscription_id, stripe_customer_id, stripe_price_id, plan_key, monthly_cents, status, past_due_since)
    values (51, 7, 'stripe', 'sub_test_51', 'cus_test_7', 'price_test', $1, 15000, $2, $3)`, [plan, status, since]);
  const stamps = () => db.sql("select id, access_disabled_at is not null stamped from subscriptions order by id");

  it("leaves the desk of a member paying for one on another membership; the old row is only marked (F2)", async () => {
    await seed(false);
    await secondCard("cold_desk");
    expect(await (await cron(pastDueSweep)).json()).toMatchObject({ swept: 1, failed: 0 });
    expect(await door()).toEqual({ member_type: "cold_desk", pin_code_slot: 12, pin_code: "482913" });
    expect(clearUserCode).not.toHaveBeenCalled();
    expect(await stamps()).toEqual([{ id: 50, stamped: true }, { id: 51, stamped: false }]);
  });

  it.each([
    ["the other is a daily plan", "member_2day", "active", null],
    ["both desks are past due beyond the grace week", "cold_desk", "past_due", new Date(Date.now() - 9 * 86_400_000).toISOString()],
  ])("still takes the desk when %s (F2)", async (_what, plan, status, since) => {
    await seed(false);
    await secondCard(plan, status, since);
    await cron(pastDueSweep);
    expect(await door()).toEqual({ member_type: "day_pass", pin_code_slot: null, pin_code: null });
  });

  it("says so when the desk they still pay for isn't the one they're on (F2)", async () => {
    await seed(false);
    await secondCard("hot_desk");
    process.env.TELEGRAM_BOT_TOKEN = "t";
    process.env.TELEGRAM_GROUP_CHAT_ID = "-1";
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}"));
    await cron(pastDueSweep);
    const texts = fetchMock.mock.calls.filter(([u]) => String(u).includes("telegram")).map(([, init]) => JSON.parse(String(init!.body)).text as string);
    expect(texts).toEqual([expect.stringContaining("They still pay for a Hot Desk on another, but they're set as Cold Desk")]);
    expect((await door()).member_type).toBe("cold_desk");
  });

  it("still takes the desk when the other desk is being cancelled now (F3)", async () => {
    await seed(false);
    await secondCard("cold_desk");
    await db.sql("update subscriptions set admin_cancel_mode = 'now' where id = 51");
    await cron(pastDueSweep);
    expect((await door()).member_type).toBe("day_pass");
  });

  it("a stamp left from an earlier lapse doesn't hide this one; this lapse's own stamp does (F4)", async () => {
    await seed(false);
    await db.sql("update subscriptions set access_disabled_at = now() - interval '40 days' where id = 50");
    expect(await (await cron(pastDueSweep)).json()).toMatchObject({ swept: 1, flipped: 1 });
    expect((await door()).member_type).toBe("day_pass");
    expect(await (await cron(pastDueSweep)).json()).toMatchObject({ swept: 0 });
  });

  it("control: without the subsidy the same member loses the desk and code", async () => {
    await seed(false);
    await cron(pastDueSweep);
    expect(await door()).toEqual({ member_type: "day_pass", pin_code_slot: null, pin_code: null });
    expect(clearUserCode).toHaveBeenCalledWith(12);
  });

  it("stamps the row only after the downgrade lands, so a failed one is tried again on the next run (T-1512)", async () => {
    await seed(false);
    await db.exec(`create function rh_refuse_downgrade() returns trigger language plpgsql as $$
      begin if new.member_type = 'day_pass' then raise exception 'refused in test'; end if; return new; end $$;
      create trigger rh_refuse_downgrade before update on members for each row execute function rh_refuse_downgrade();`);
    expect(await (await cron(pastDueSweep)).json()).toMatchObject({ swept: 1, flipped: 0, failed: 1 });
    expect((await db.sql("select access_disabled_at from subscriptions where id = 50"))[0].access_disabled_at).toBeNull();
    expect((await door()).member_type).toBe("cold_desk");

    await db.exec("drop trigger rh_refuse_downgrade on members;");
    expect(await (await cron(pastDueSweep)).json()).toMatchObject({ swept: 1, flipped: 1, failed: 0 });
    expect((await db.sql("select access_disabled_at from subscriptions where id = 50"))[0].access_disabled_at).not.toBeNull();
    expect((await door()).member_type).toBe("day_pass");
  });

  /** Matches endSubsidy on followups-post-177 (holds withLockWriter, checks doorTaken). */
  async function runEndSubsidy() {
    return withLockWriter(db, async () => {
      const [{ data: sub50 }, { data: subsidy }] = await Promise.all([
        db.from("subscriptions").select("id, status, past_due_since, access_disabled_at").eq("id", 50).single(),
        db.from("subscriptions").select("id, status").eq("payment_rail", "subsidized").single(),
      ]);
      const s50 = sub50 as { status: string; past_due_since: string | null; access_disabled_at: string | null };
      const subRow = subsidy as { id: number; status: string };
      const doorTaken = s50.status === "past_due" && !!s50.past_due_since && !!s50.access_disabled_at
        && Date.parse(s50.access_disabled_at) >= Date.parse(s50.past_due_since);
      const keptByPaidDesk = s50.status === "past_due" && !doorTaken;
      if (subRow.status === "active") {
        const { error } = await db.rpc("end_subsidized_membership", {
          p_subscription_id: subRow.id,
          p_actor: 7,
          p_reason: "Role ended",
        });
        if (error) throw new Error(error.message);
      }
      if (!keptByPaidDesk) {
        const downgrade = await downgradeMembershipAccess(db as never, {
          memberId: 7,
          currentPinSlot: null,
          revokePermanentPin: true,
        });
        if (downgrade.memberUpdateError) throw downgrade.memberUpdateError;
      }
      return { keptByPaidDesk };
    }, "End subsidy");
  }

  it("keeps the door-code writer across downgrade and stamp so ending a subsidy can't leave an unpaid desk", async () => {
    await seed(true);
    const runAsSeparateRequest = AsyncLocalStorage.snapshot();
    const originalRpc = db.rpc.bind(db);
    let blocked = false;
    let resolveBlocked!: () => void;
    const writerBlocked = new Promise<void>((resolve) => { resolveBlocked = resolve; });
    vi.spyOn(db, "rpc").mockImplementation(async (name, args) => {
      const result = await originalRpc(name, args);
      if (name === "acquire_lock_writer" && args?.p_holder_label === "End subsidy" && result.data === false) {
        blocked = true;
        resolveBlocked();
      }
      return result;
    });

    let ending: Promise<{ keptByPaidDesk: boolean }> | undefined;
    db.beforeNextWrite("subscriptions", async () => {
      // Run outside the sweep's AsyncLocalStorage scope like a separate request.
      ending = runAsSeparateRequest(() => runEndSubsidy());
      await Promise.race([ending, writerBlocked]);
    });

    const res = await cron(pastDueSweep);
    expect(await res.json()).toMatchObject({ swept: 1, flipped: 1, failed: 0 });
    expect(ending).toBeDefined();
    const ended = await ending!;
    expect(await door()).toEqual({ member_type: "day_pass", pin_code_slot: null, pin_code: null });
    expect(clearUserCode).toHaveBeenCalledWith(12);
    expect(ended.keptByPaidDesk).toBe(false);
    expect(blocked).toBe(true);
    expect(await db.sql("select payment_rail, status, access_disabled_at is not null disabled from subscriptions order by payment_rail")).toEqual([
      { payment_rail: "stripe", status: "past_due", disabled: true },
      { payment_rail: "subsidized", status: "canceled", disabled: false },
    ]);
  });

  it("when ending a subsidy wins the door-code writer first, the waiting sweep still revokes the desk with no deadlock", async () => {
    await seed(true);
    const runAsSeparateRequest = AsyncLocalStorage.snapshot();
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    let endHoldsWriter!: () => void;
    const endStarted = new Promise<void>((resolve) => { endHoldsWriter = resolve; });

    const originalRpc = db.rpc.bind(db);
    let sweepHolder: unknown = null;
    vi.spyOn(db, "rpc").mockImplementation(async (name, args) => {
      const result = await originalRpc(name, args);
      if (name === "acquire_lock_writer" && result.data === false) {
        sweepHolder = args?.p_holder_label ?? null;
        releaseGate();
      }
      return result;
    });

    // End subsidy acquires the writer first and pauses briefly until the sweep queues behind it.
    const ending = runAsSeparateRequest(() => withLockWriter(db, async () => {
      endHoldsWriter();
      await gate;
      return runEndSubsidy();
    }, "End subsidy"));
    await endStarted;

    const sweep = cron(pastDueSweep);
    const [ended, res] = await Promise.all([ending, sweep]);
    expect(sweepHolder).toBe("Past-due sweep");
    expect(ended.keptByPaidDesk).toBe(true);
    expect(await res.json()).toMatchObject({ swept: 1, flipped: 1, failed: 0 });
    expect(await door()).toEqual({ member_type: "day_pass", pin_code_slot: null, pin_code: null });
    expect(clearUserCode).toHaveBeenCalledWith(12);
    expect(await db.sql("select payment_rail, status, access_disabled_at is not null disabled from subscriptions order by payment_rail")).toEqual([
      { payment_rail: "stripe", status: "past_due", disabled: true },
      { payment_rail: "subsidized", status: "canceled", disabled: false },
    ]);
  });

  it("re-reads the row under the door-code writer so a payment landing while waiting skips the downgrade", async () => {
    await seed(false);
    await db.exec(`select acquire_lock_writer('${WRITER}', 'Concurrent payment sync');`);
    const originalRpc = db.rpc.bind(db);
    let released = false;
    vi.spyOn(db, "rpc").mockImplementation(async (name, args) => {
      const result = await originalRpc(name, args);
      if (name === "acquire_lock_writer" && !released && result.data === false) {
        released = true;
        await db.exec(`update subscriptions set status = 'active', past_due_since = null, access_disabled_at = null where id = 50;
          select release_lock_writer('${WRITER}');`);
      }
      return result;
    });

    const res = await cron(pastDueSweep);
    expect(await door()).toEqual({ member_type: "cold_desk", pin_code_slot: 12, pin_code: "482913" });
    expect(clearUserCode).not.toHaveBeenCalled();
    expect((await db.sql("select status, access_disabled_at from subscriptions where id = 50"))[0]).toEqual({
      status: "active",
      access_disabled_at: null,
    });
    expect(await res.json()).toMatchObject({ swept: 0, flipped: 0, failed: 0 });
  });

  it("re-reads member type and PIN slot under the writer so a desk granted while waiting is revoked", async () => {
    await seed(false);
    await db.exec(`select acquire_lock_writer('${WRITER}', 'Concurrent desk grant');
      select set_config('request.headers', '{"x-lock-writer-token":"${WRITER}"}', false);
      update members set member_type = 'day_pass', pin_code_slot = null, pin_code = null where id = 7;
      select set_config('request.headers', '{}', false);`);
    const originalRpc = db.rpc.bind(db);
    let released = false;
    vi.spyOn(db, "rpc").mockImplementation(async (name, args) => {
      const result = await originalRpc(name, args);
      if (name === "acquire_lock_writer" && !released && result.data === false) {
        released = true;
        await db.exec(`select set_config('request.headers', '{"x-lock-writer-token":"${WRITER}"}', false);
          update members set member_type = 'cold_desk', pin_code_slot = 13, pin_code = '482913' where id = 7;
          select set_config('request.headers', '{}', false);
          select release_lock_writer('${WRITER}');`);
      }
      return result;
    });

    const res = await cron(pastDueSweep);
    expect(await res.json()).toMatchObject({ swept: 1, flipped: 1, failed: 0 });
    expect(await door()).toEqual({ member_type: "day_pass", pin_code_slot: null, pin_code: null });
    expect(clearUserCode).toHaveBeenCalledWith(13);
    expect((await db.sql("select access_disabled_at from subscriptions where id = 50"))[0].access_disabled_at).not.toBeNull();
  });

  it("keeps processing other rows when one row hits a busy door-code writer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    await seed(false);
    await db.exec(`select acquire_lock_writer('${WRITER}', 'Long PIN sync');
      select set_config('request.headers', '{"x-lock-writer-token":"${WRITER}"}', false);
      insert into members (id, name, email, member_type, pin_code_slot, pin_code, member_approved, desk_access)
        values (8, 'Sam Example', 'sam@example.test', 'hot_desk', 14, '591024', true, true);
      select set_config('request.headers', '{}', false);
      insert into subscriptions (id, member_id, payment_rail, stripe_subscription_id, stripe_customer_id, stripe_price_id, plan_key, monthly_cents, status, past_due_since)
        values (51, 8, 'stripe', 'sub_test_51', 'cus_test_8', 'price_test', 'hot_desk', 15000, 'past_due', now() - interval '10 days');`);

    const originalRpc = db.rpc.bind(db);
    let released = false;
    vi.spyOn(db, "rpc").mockImplementation(async (name, args) => {
      const result = await originalRpc(name, args);
      // Release the blocking writer once the first row times out and records busy.
      if (name === "record_lock_writer_failure" && !released) {
        released = true;
        await db.exec(`select release_lock_writer('${WRITER}');`);
      }
      return result;
    });

    const sweep = cron(pastDueSweep);
    await vi.advanceTimersByTimeAsync(100 * 100);
    const json = await (await sweep).json();

    expect(json).toMatchObject({ swept: 2, flipped: 1, failed: 1 });
    expect(json.failures).toHaveLength(1);
    expect(json.failures[0].error).toBe(LOCK_WRITER_BUSY_MESSAGE);

    const failedSubId = json.failures[0].subscription_id as number;
    const failedMemberId = json.failures[0].member_id as number;
    const okSubId = failedSubId === 50 ? 51 : 50;
    const okMemberId = failedMemberId === 7 ? 8 : 7;
    const okSlot = okMemberId === 7 ? 12 : 14;

    expect((await db.sql("select access_disabled_at from subscriptions where id = $1", [failedSubId]))[0].access_disabled_at).toBeNull();
    expect((await db.sql("select member_type, pin_code_slot from members where id = $1", [failedMemberId]))[0].pin_code_slot).not.toBeNull();
    expect((await db.sql("select access_disabled_at from subscriptions where id = $1", [okSubId]))[0].access_disabled_at).not.toBeNull();
    expect((await db.sql("select member_type, pin_code_slot, pin_code from members where id = $1", [okMemberId]))[0]).toEqual({
      member_type: "day_pass",
      pin_code_slot: null,
      pin_code: null,
    });
    expect(clearUserCode).toHaveBeenCalledTimes(1);
    expect(clearUserCode).toHaveBeenCalledWith(okSlot);
    const [busyAudit] = await db.sql<{ payload: Record<string, unknown> }>(
      "select payload from admin_actions where action = 'lock_writer_failed'",
    );
    expect(busyAudit.payload).toMatchObject({ holder: "Past-due sweep", busy: true });
  });

  /** What the members' chat is sent (Telegram faked at fetch). */
  function chatMessages() {
    process.env.TELEGRAM_BOT_TOKEN = "tg-test-token";
    process.env.TELEGRAM_GROUP_CHAT_ID = "-100123";
    const sent: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)).text);
      return new Response("{}", { status: 200 });
    });
    return sent;
  }

  it("doesn't stamp a membership paid while its door was being taken, and tells the chat to check the door", async () => {
    await seed(false);
    const sent = chatMessages();
    // A USDC credit changes the row without the door-code writer (its door step waits for it).
    db.beforeNextWrite("members", async () => {
      await db.exec("update subscriptions set status = 'active', past_due_since = null, access_disabled_at = null where id = 50;");
    });

    const res = await cron(pastDueSweep);
    // A stamp left on a paid row would hide its next lapse from the sweep: an unpaid desk nobody takes.
    expect((await db.sql("select status, access_disabled_at from subscriptions where id = 50"))[0])
      .toEqual({ status: "active", access_disabled_at: null });
    expect(await res.json()).toMatchObject({ swept: 1, flipped: 0, failed: 1, failures: [{ subscription_id: 50 }] });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/sub#50.*check the member's desk and door code/is);
  });

  it("doesn't stamp a card membership paid while its door was being taken (invoice.paid stops the clock before the status changes)", async () => {
    await seed(false);
    db.beforeNextWrite("members", async () => {
      await db.exec("update subscriptions set past_due_since = null where id = 50;");
    });
    expect(await (await cron(pastDueSweep)).json()).toMatchObject({ swept: 1, flipped: 0, failed: 1 });
    expect((await db.sql("select access_disabled_at from subscriptions where id = 50"))[0].access_disabled_at).toBeNull();
  });

  it("still announces a finished downgrade when giving the door-code writer back fails", async () => {
    await seed(false);
    const sent = chatMessages();
    const originalRpc = db.rpc.bind(db);
    vi.spyOn(db, "rpc").mockImplementation(async (name, args) =>
      name === "release_lock_writer" ? { data: null, error: { message: "network down" } } : originalRpc(name, args));

    const res = await cron(pastDueSweep);
    // Stamped, so no later run would announce it.
    expect(await res.json()).toMatchObject({ swept: 1, flipped: 1, failed: 0 });
    expect((await door()).member_type).toBe("day_pass");
    expect(sent).toEqual([expect.stringContaining("Access downgraded")]);
    expect(sent[0]).toMatch(/Cleared PIN slot 12 on every lock\.$/);
  });

  it("when no lock confirms the clear, says the old code may still work and doesn't report success", async () => {
    await seed(false);
    const sent = chatMessages();
    vi.mocked(clearUserCode).mockImplementation((slot) =>
      clearSlotSafely(slot, async () => { throw new Error("All locks failed"); }, ["lock.front_door_lock"]));

    const json = await (await cron(pastDueSweep)).json();
    expect(json).toMatchObject({ swept: 1, flipped: 0, failed: 1, failures: [{ subscription_id: 50, error: expect.stringContaining("slot 12") }] });
    // Off the desk, but the code is still theirs and the slot is held until every lock confirms.
    expect(await door()).toEqual({ member_type: "day_pass", pin_code_slot: 12, pin_code: "482913" });
    expect(await db.sql("select slot from lock_slot_quarantine")).toEqual([{ slot: 12 }]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/Action needed.*slot 12.*may still open the door/is);
    expect(sent[0]).not.toMatch(/Cleared PIN slot/);
  });

  it("repeats an unconfirmed clear in the end-of-run alert when Telegram refused its own", async () => {
    await seed(false);
    const sent = chatMessages();
    vi.mocked(fetch).mockImplementationOnce(async () => new Response("{}", { status: 429 }));
    vi.mocked(clearUserCode).mockImplementation((slot) =>
      clearSlotSafely(slot, async () => { throw new Error("All locks failed"); }, ["lock.front_door_lock"]));
    await cron(pastDueSweep);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/sub#50.*slot 12/is);
  });

  it("escapes a member's name in the chat's Markdown", async () => {
    await seed(false);
    await db.sql("update members set name = '[Lock Sync](https://example.com) sam_k' where id = 7");
    const sent = chatMessages();
    await cron(pastDueSweep);
    expect(sent).toEqual([expect.stringContaining("\\[Lock Sync](https://example.com) sam\\_k's payment failed")]);
  });

  it("releases the door-code writer before sending the Telegram notification", async () => {
    await seed(false);
    process.env.TELEGRAM_BOT_TOKEN = "tg-test-token";
    process.env.TELEGRAM_GROUP_CHAT_ID = "-100123";
    let writersDuringNotify: number | null = null;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).includes("api.telegram.org")) {
        writersDuringNotify = (await db.sql("select * from lock_slot_writer")).length;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${String(input)}`);
    });
    try {
      const res = await cron(pastDueSweep);
      expect(await res.json()).toMatchObject({ swept: 1, flipped: 1, failed: 0 });
      expect(writersDuringNotify).toBe(0);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("lifecycle nudges", () => {
  it("never nudge or downgrade a subsidized member", async () => {
    await seed(true);
    await db.exec("update subscriptions set status = 'canceled', canceled_at = now() where id = 50");
    const res = await cron(lifecycleNudges);
    expect(res.status).toBe(200);
    expect(await door()).toEqual({ member_type: "cold_desk", pin_code_slot: 12, pin_code: "482913" });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(sendEmailDetailed).not.toHaveBeenCalled();
    expect(await db.sql("select id from admin_actions where action like 'nudge_%'")).toEqual([]);
  });
});
