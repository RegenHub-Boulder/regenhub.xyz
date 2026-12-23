import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "../../../../../../../test/pgDb";

/**
 * Revoke (T-1512): against every migration applied. The member is disabled and loses desk access, every live
 * membership ends (USDC and subsidized ones without Stripe configured), the door code and the guest codes they issued
 * are cleared on the locks and marked, and one member_revoked audit row says what happened.
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
vi.mock("@regenhub/shared", async (importOriginal) => ({
  ...await importOriginal<typeof import("@regenhub/shared")>(),
  clearUserCode: vi.fn(),
}));

import { POST } from "./route";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { clearSlotSafely, clearUserCode } from "@regenhub/shared";

const ACTOR = "00000000-0000-4000-8000-0000000000a1";
const WRITER = "00000000-0000-4000-8000-000005eed000";
let db: PgDb;

const asWriter = (sql: string) => db.exec(`select acquire_lock_writer('${WRITER}');
  select set_config('request.headers', '{"x-lock-writer-token":"${WRITER}"}', false);
  ${sql}
  select set_config('request.headers', '{}', false); select release_lock_writer('${WRITER}');`);

/** Admin #1 signed in (or someone else), member #7 on a past-due USDC hot desk with an open invoice and guest codes. */
async function world(actor: { is_admin: boolean; disabled: boolean } | null = { is_admin: true, disabled: false }) {
  await db.exec(`insert into auth.users (id, email) values ('${ACTOR}', 'ada@example.test');`);
  await asWriter(`insert into members (id, name, member_type, pin_code_slot, pin_code, desk_access) values (7, 'Pat Example', 'hot_desk', 12, '482913', true);
    insert into day_codes (id, member_id, label, code, pin_slot, expires_at, is_active) values
      (61, 7, 'Guest by Pat', '424242', 150, now() + interval '1 day', true),
      (62, 7, 'Guest by Pat', '434343', 151, now() + interval '1 day', true);
    insert into day_codes (id, member_id, label, code, pin_slot, expires_at, is_active, revoked_at) values
      (63, 7, 'Old guest', '444444', 152, now() - interval '1 day', false, now() - interval '2 days');`);
  await db.exec(`insert into member_wallets (id, member_id, address, verification_method) values (3, 7, '0x1111111111111111111111111111111111111111', 'signature');
    insert into subscriptions (id, member_id, payment_rail, wallet_id, plan_key, monthly_cents, status, current_period_end, past_due_since)
      values (50, 7, 'onchain', 3, 'hot_desk', 25000, 'past_due', now() - interval '20 days', now() - interval '20 days');
    insert into onchain_invoices (id, subscription_id, member_id, period_start, period_end, due_at, base_amount_cents, amount_cents, amount_usdc_micros)
      values (801, 50, 7, now() - interval '20 days', now() + interval '10 days', now() - interval '20 days', 25000, 25000, 250000000);`);
  if (actor) {
    await db.sql("insert into members (id, name, member_type, is_admin, disabled, supabase_user_id) values (1, 'Ada Admin', 'hot_desk', $1, $2, $3)",
      [actor.is_admin, actor.disabled, ACTOR]);
  }
  const session = { from: db.from, auth: { getUser: async () => ({ data: { user: actor ? { id: ACTOR, email: "ada@example.test" } : null } }) } };
  vi.mocked(createClient).mockResolvedValue(session as never);
  vi.mocked(createServiceClient).mockReturnValue(db as never);
}

const call = (memberId: number, body: unknown = {}) => POST(
  new Request(`http://localhost/api/admin/members/${memberId}/revoke`, { method: "POST", body: JSON.stringify(body) }),
  { params: Promise.resolve({ id: String(memberId) }) },
);
const one = async (text: string) => (await db.sql(text))[0];
const cleared = () => vi.mocked(clearUserCode).mock.calls.map(([slot]) => slot).sort((a, b) => a - b);

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv("STRIPE_SECRET_KEY", ""); // Stripe not configured: USDC and subsidized rows must still end
  db = await makePgDb();
  vi.mocked(clearUserCode).mockImplementation((slot) =>
    clearSlotSafely(slot, async () => [{ entity: "lock.front_door_lock", ok: true }], ["lock.front_door_lock"]));
});
afterEach(() => { vi.unstubAllEnvs(); return db.close(); });

describe("POST /api/admin/members/[id]/revoke", () => {
  it.each([
    ["logged out", null, 401],
    ["a non-admin", { is_admin: false, disabled: false }, 403],
    ["a disabled admin", { is_admin: true, disabled: true }, 403],
  ] as const)("refuses %s and changes nothing", async (_label, actor, status) => {
    await world(actor);
    expect((await call(7)).status).toBe(status);
    expect(await one("select disabled, pin_code_slot from members where id = 7")).toEqual({ disabled: false, pin_code_slot: 12 });
    expect(clearUserCode).not.toHaveBeenCalled();
  });

  it("disables, ends the USDC membership without Stripe, clears the door code and guest codes, and audits it", async () => {
    await world();
    const res = await call(7, { reason: "  Asked to leave  " });
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(await one("select disabled, desk_access, pin_code_slot, pin_code from members where id = 7"))
      .toEqual({ disabled: true, desk_access: false, pin_code_slot: null, pin_code: null });
    expect((await one("select status from subscriptions where id = 50")).status).toBe("canceled");
    expect((await one("select status from onchain_invoices where id = 801")).status).toBe("void");
    expect(await db.sql("select id, is_active, revoked_at is not null as revoked from day_codes order by id")).toEqual([
      { id: 61, is_active: false, revoked: true },
      { id: 62, is_active: false, revoked: true },
      { id: 63, is_active: false, revoked: true },
    ]);
    expect(cleared()).toEqual([12, 150, 151]); // the inactive code is left alone

    expect(body).toMatchObject({ revoked: true, cleared_pin_slot: 12, cancel_errors: [], lock_warnings: [] });
    const audit = await one("select actor_member_id, target_table, target_id, payload from admin_actions where action = 'member_revoked'");
    expect(audit).toMatchObject({
      actor_member_id: 1, target_table: "members", target_id: "7",
      payload: {
        reason: "Asked to leave",
        cleared_pin_slot: 12,
        canceled_subscriptions: [{ subscription_id: 50, rail: "onchain" }],
        revoked_day_codes: [{ id: 61, pin_slot: 150 }, { id: 62, pin_slot: 151 }],
        cancel_errors: [],
        lock_warnings: [],
      },
    });
  });

  it("ends a subsidized desk without Stripe and reports a card row it can't cancel, never skipping it silently", async () => {
    await world();
    await db.exec(`update subscriptions set status = 'canceled', canceled_at = now() where id = 50;
      insert into subscriptions (id, member_id, payment_rail, plan_key, monthly_cents, status, subsidy_reason)
        values (70, 7, 'subsidized', 'hot_desk', 0, 'active', 'Facilities');
      insert into subscriptions (id, member_id, payment_rail, plan_key, monthly_cents, status, stripe_subscription_id, stripe_customer_id, stripe_price_id)
        values (71, 7, 'stripe', 'day_30', 3000, 'active', 'sub_live', 'cus_1', 'price_1');`);
    const res = await call(7);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect((await one("select status from subscriptions where id = 70")).status).toBe("canceled");
    expect((await one("select status from subscriptions where id = 71")).status).toBe("active");
    expect(body.cancel_errors).toEqual([expect.objectContaining({ subscription_id: 71, rail: "stripe", stripe_subscription_id: "sub_live" })]);
    expect(body.cancel_errors[0].error).toMatch(/Stripe isn't configured/);
    expect(await one("select disabled, pin_code_slot from members where id = 7")).toEqual({ disabled: true, pin_code_slot: null });
    expect(cleared()).toContain(12);
  });

  it("doesn't call a membership canceled when an earlier period-end cancel was resumed instead", async () => {
    await world();
    const begun = await db.rpc("begin_admin_cancel", { p_subscription_id: 50, p_mode: "period_end", p_actor: 1, p_reason: "End of month", p_void_open: false });
    expect(begun.error).toBeNull();
    const body = await (await call(7)).json();
    expect(body.canceled_subscriptions).toEqual([]);
    expect(body.cancel_errors).toEqual([expect.objectContaining({ subscription_id: 50, error: expect.stringMatching(/stays live until/) })]);
    // The door still closes: the member is disabled and their code is gone whatever the membership does.
    expect(await one("select disabled, pin_code_slot from members where id = 7")).toEqual({ disabled: true, pin_code_slot: null });
  });

  it("stops before anything else when disabling the member fails", async () => {
    await world();
    await db.exec(`create function rh_refuse_disable() returns trigger language plpgsql as $$
      begin if new.disabled then raise exception 'refused in test'; end if; return new; end $$;
      create trigger rh_refuse_disable before update on members for each row execute function rh_refuse_disable();`);
    const res = await call(7);
    expect(res.status).toBe(500);
    expect((await res.json()).error).toMatch(/Couldn't disable/);
    expect((await one("select status from subscriptions where id = 50")).status).toBe("past_due");
    expect((await one("select count(*)::int n from day_codes where is_active")).n).toBe(2);
    expect(clearUserCode).not.toHaveBeenCalled();
    expect((await one("select count(*)::int n from admin_actions where action = 'member_revoked'")).n).toBe(0);
  });

  it("says so when a guest code's lock doesn't confirm, and leaves that code active", async () => {
    await world();
    vi.mocked(clearUserCode).mockImplementation((slot) =>
      clearSlotSafely(slot, async () => [{ entity: "lock.front_door_lock", ok: slot !== 151 }], ["lock.front_door_lock"]));
    const body = await (await call(7)).json();
    expect(body.lock_warnings).toEqual([expect.stringMatching(/slot 151 .*stays active/)]);
    expect(await db.sql("select id, is_active from day_codes where id in (61, 62) order by id")).toEqual([
      { id: 61, is_active: false }, { id: 62, is_active: true },
    ]);
    expect((await one("select payload from admin_actions where action = 'member_revoked'")).payload)
      .toMatchObject({ lock_warnings: [expect.stringMatching(/slot 151/)] });
  });
});
