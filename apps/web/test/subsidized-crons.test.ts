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
import { clearSlotSafely, clearUserCode, withLockWriter } from "@regenhub/shared";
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
afterEach(() => db.close());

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
      // Matches endSubsidy on followups-post-177 (holds withLockWriter, checks doorTaken),
      // run outside the sweep's AsyncLocalStorage scope like a separate request.
      ending = runAsSeparateRequest(() => withLockWriter(db, async () => {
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
      }, "End subsidy"));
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
