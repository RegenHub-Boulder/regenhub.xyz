import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "../../../../../../../test/pgDb";

/**
 * "Adjust membership" (T-1416) against a real Postgres with every migration (083 included): the route, the admin
 * cancel it reuses, the shared door lifecycle and the SQL functions all run for real. Stripe and the locks are fakes.
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
vi.mock("@/lib/stripe", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/stripe")>(),
  getStripe: vi.fn(),
  isStripeConfigured: () => true,
}));
vi.mock("@/lib/email", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/email")>(),
  sendEmail: vi.fn(async () => true),
}));
vi.mock("@regenhub/shared", async (importOriginal) => ({
  ...await importOriginal<typeof import("@regenhub/shared")>(),
  clearUserCode: vi.fn(),
  setUserCode: vi.fn(),
}));

import { POST } from "./route";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { clearSlotSafely, clearUserCode, LOCK_WRITER_BUSY_MESSAGE, setUserCode } from "@regenhub/shared";
import { getStripe } from "@/lib/stripe";
import { downgradeMembershipAccess } from "@/lib/membershipLifecycle";
import { POST as stripeWebhook } from "@/app/api/webhooks/stripe/route";
import { sendEmail } from "@/lib/email";
import { membershipRevenue, REVENUE_COLUMNS, type RevenueRow } from "@/lib/membershipRevenue";

const ACTOR = "00000000-0000-4000-8000-0000000000a1";
const WRITER = "00000000-0000-4000-8000-000005eed000";
let db: PgDb;

type Actor = { is_admin: boolean; is_coop_member: boolean } | null;

/** Member #7 (synthetic) on a $150/mo card Cold Desk with door code slot 12; the actor is member #1. */
async function world(actor: Actor, { plan = "cold_desk", cents = 15000 } = {}) {
  await db.exec(`insert into auth.users (id, email) values ('${ACTOR}', 'ada@example.test');
    select acquire_lock_writer('${WRITER}');
    select set_config('request.headers', '{"x-lock-writer-token":"${WRITER}"}', false);
    insert into members (id, name, email, member_type, pin_code_slot, pin_code, member_approved, desk_access)
      values (7, 'Pat Example', 'pat@example.test', '${plan.endsWith("_desk") ? plan : "day_pass"}', 12, '482913', true, true);
    select set_config('request.headers', '{}', false);
    select release_lock_writer('${WRITER}');
    insert into subscriptions (id, member_id, payment_rail, stripe_subscription_id, stripe_customer_id, stripe_price_id, plan_key, monthly_cents, net_cents, status, current_period_end)
      values (50, 7, 'stripe', 'sub_test_50', 'cus_test_7', 'price_test', '${plan}', ${cents}, ${cents}, 'active', now() + interval '20 days');`);
  if (actor) {
    await db.sql("insert into members (id, name, member_type, is_admin, is_coop_member, supabase_user_id) values (1, 'Ada Admin', 'hot_desk', $1, $2, $3)",
      [actor.is_admin, actor.is_coop_member, ACTOR]);
  }
  const session = { from: db.from, auth: { getUser: async () => ({ data: { user: actor ? { id: ACTOR, email: "ada@example.test" } : null } }) } };
  vi.mocked(createClient).mockResolvedValue(session as never);
  vi.mocked(createServiceClient).mockReturnValue(db as never);
}

const COOP = { is_admin: true, is_coop_member: true };

function fakeStripe() {
  const stripe = {
    subscriptions: {
      cancel: vi.fn(async (id: string) => ({ id, status: "canceled" })),
      retrieve: vi.fn(async (id: string) => ({ id, status: "active", metadata: { plan_key: "cold_desk", member_id: "7" }, items: { data: [{ id: "si_1" }] } })),
      update: vi.fn(async (id: string, params: { items: { price_data: { unit_amount: number } }[] }) => ({
        id, items: { data: [{ id: "si_1", price: { id: "price_new", unit_amount: params.items[0].price_data.unit_amount } }] },
      })),
    },
    invoices: { list: vi.fn(async () => ({ data: [], has_more: false })), voidInvoice: vi.fn(), retrieve: vi.fn() },
    products: { create: vi.fn(async () => ({ id: "prod_test" })) },
    coupons: { create: vi.fn(async () => ({ id: "coupon_test" })) },
    webhooks: { constructEvent: vi.fn() },
  };
  vi.mocked(getStripe).mockReturnValue(stripe as never);
  return stripe;
}

function call(body: unknown) {
  return POST(
    new Request("http://localhost/api/admin/members/7/membership", { method: "POST", body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: "7" }) },
  );
}

const one = async (text: string) => (await db.sql(text))[0];
const door = () => one("select member_type, pin_code_slot, pin_code, member_approved, desk_access from members where id = 7");
const subsidize = { action: "subsidize", plan_key: "cold_desk", reason: "Facilities manager", review_on: "2027-06-01" };

beforeEach(async () => {
  vi.clearAllMocks();
  db = await makePgDb();
  vi.mocked(clearUserCode).mockImplementation((slot) =>
    clearSlotSafely(slot, async () => [{ entity: "lock.front_door_lock", ok: true }], ["lock.front_door_lock"]));
  vi.mocked(setUserCode).mockResolvedValue([{ entity: "lock.front_door_lock", ok: true }] as never);
});
afterEach(() => db.close());

describe("who may adjust", () => {
  it.each([
    ["signed out", null],
    ["a non-admin", { is_admin: false, is_coop_member: true }],
    ["a site admin who isn't a co-op member", { is_admin: true, is_coop_member: false }],
  ] as const)("refuses %s (403) for a desk subsidy, changing nothing", async (_label, actor) => {
    await world(actor);
    const stripe = fakeStripe();
    const res = await call(subsidize);
    expect(res.status).toBe(403);
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(await db.sql("select id, payment_rail, status from subscriptions")).toEqual([{ id: 50, payment_rail: "stripe", status: "active" }]);
    expect(await db.sql("select id from admin_actions")).toEqual([]);
  });

  it("refuses a desk rate from a site admin who isn't a co-op member (403)", async () => {
    await world({ is_admin: true, is_coop_member: false });
    const stripe = fakeStripe();
    expect((await call({ action: "set_rate", plan_key: "cold_desk", monthly_cents: 20000, note: "Steward rate" })).status).toBe(403);
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
  });
});

describe("validation (400, nothing touched)", () => {
  it.each([
    ["no reason", { ...subsidize, reason: "" }],
    ["a day plan subsidy", { ...subsidize, plan_key: "member_basic" }],
    ["an unknown plan", { action: "set_rate", plan_key: "penthouse", monthly_cents: 20000, note: "x x x" }],
    ["negative cents", { action: "set_rate", plan_key: "cold_desk", monthly_cents: -500, note: "x x x" }],
    ["fractional cents", { action: "set_rate", plan_key: "cold_desk", monthly_cents: 15000.5, note: "x x x" }],
    ["a below-list rate with no note", { action: "set_rate", plan_key: "cold_desk", monthly_cents: 15000 }],
    ["a bad review date", { ...subsidize, review_on: "2027-02-30" }],
    ["an unknown action", { action: "gift" }],
  ])("%s", async (_label, body) => {
    await world(COOP);
    const stripe = fakeStripe();
    expect((await call(body)).status).toBe(400);
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    expect(await db.sql("select id from admin_actions")).toEqual([]);
  });
});

describe("$150 card Cold Desk → subsidized Cold Desk", () => {
  it("ends Stripe billing now, keeps the desk and door code, writes the $0 row and the audit", async () => {
    await world(COOP);
    const stripe = fakeStripe();
    const res = await call(subsidize);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ outcome: "started", planKey: "cold_desk", ended: [{ subscriptionId: 50, rail: "stripe", outcome: "canceled" }], door: { slot: 12 } });

    expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(1);
    expect(stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_test_50", expect.objectContaining({ prorate: false, invoice_now: false }));
    expect(await db.sql("select id, payment_rail, plan_key, monthly_cents, status, subsidy_reason, subsidy_review_on from subscriptions order by payment_rail")).toEqual([
      { id: 50, payment_rail: "stripe", plan_key: "cold_desk", monthly_cents: 15000, status: "canceled", subsidy_reason: null, subsidy_review_on: null },
      expect.objectContaining({ payment_rail: "subsidized", plan_key: "cold_desk", monthly_cents: 0, status: "active", subsidy_reason: "Facilities manager", subsidy_review_on: "2027-06-01" }),
    ]);
    // The door code was never cleared, on the member or the lock.
    expect(await door()).toEqual({ member_type: "cold_desk", pin_code_slot: 12, pin_code: "482913", member_approved: true, desk_access: true });
    expect(clearUserCode).not.toHaveBeenCalled();
    expect((await db.sql("select action, actor_member_id from admin_actions order by id")).map((r) => r.action)).toEqual(
      expect.arrayContaining(["subsidized_membership_set", "subscription_canceled_by_admin"]));

    // Stripe's deletion webhook arrives: the real route, the desk and door code stay, no "subscription ended" email.
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
    stripe.webhooks.constructEvent.mockReturnValue({ id: "evt_del_50", type: "customer.subscription.deleted", data: { object: {
      id: "sub_test_50", customer: "cus_test_7", status: "canceled", cancel_at_period_end: false, metadata: { plan_key: "cold_desk" },
    } } });
    const hook = await stripeWebhook(new Request("http://localhost/api/webhooks/stripe", { method: "POST", headers: { "stripe-signature": "t" }, body: "{}" }));
    expect(hook.status).toBe(200);
    expect(await db.sql("select status, member_id from webhook_events where stripe_event_id = 'evt_del_50'")).toEqual([{ status: "ok", member_id: 7 }]);
    expect(await door()).toMatchObject({ member_type: "cold_desk", pin_code_slot: 12, pin_code: "482913" });
    expect(sendEmail).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "subscription_ended" }));

    // Any other path that ends a paid row goes through the same shared downgrade: kept.
    const late = await downgradeMembershipAccess(db as never, { memberId: 7, currentPinSlot: 12, revokePermanentPin: true });
    expect(late.keptBySubsidy).toMatchObject({ planKey: "cold_desk" });
    expect(await door()).toMatchObject({ member_type: "cold_desk", pin_code_slot: 12 });
    expect(clearUserCode).not.toHaveBeenCalled();

    // The one revenue definition counts $0 and no paying member.
    const rows = await db.sql<RevenueRow & Record<string, unknown>>(`select ${REVENUE_COLUMNS} from subscriptions`);
    expect(membershipRevenue(rows)).toMatchObject({ members: 0, subscriptions: 0, netCents: 0, card: 0, subsidized: { subscriptions: 1, members: 1 }, pastDue: { subscriptions: 0 } });
  });

  it("Stripe refusing: nothing changes (502), the subsidy is taken back, never two live rails", async () => {
    await world(COOP);
    const stripe = fakeStripe();
    stripe.subscriptions.cancel.mockRejectedValue(Object.assign(new Error("No such subscription option"), { type: "StripeInvalidRequestError" }));
    const res = await call(subsidize);
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/Nothing changed: they stay on their paid plan/);
    expect(await db.sql("select id, payment_rail, status from subscriptions")).toEqual([{ id: 50, payment_rail: "stripe", status: "active" }]);
    expect(await door()).toMatchObject({ member_type: "cold_desk", pin_code_slot: 12 });
    expect((await db.sql("select action from admin_actions order by id")).map((r) => r.action)).toEqual(
      expect.arrayContaining(["subsidized_membership_set", "subsidized_membership_undone"]));
  });

  it("Stripe refusing puts approval back as it was (a day plan member never had desk access)", async () => {
    await world(COOP, { plan: "member_5day", cents: 10000 });
    await db.exec("update members set desk_access = false, desk_access_at = null, desk_access_by = null where id = 7");
    const stripe = fakeStripe();
    stripe.subscriptions.cancel.mockRejectedValue(Object.assign(new Error("No such subscription option"), { type: "StripeInvalidRequestError" }));
    expect((await call({ ...subsidize, plan_key: "hot_desk" })).status).toBe(502);
    expect(await one("select member_type, member_approved, desk_access, desk_access_at from members where id = 7"))
      .toEqual({ member_type: "day_pass", member_approved: true, desk_access: false, desk_access_at: null });
  });

  it("Stripe not answering: the cancel is saved for the billing cron; the subsidy stays and the admin is told", async () => {
    await world(COOP);
    const stripe = fakeStripe();
    stripe.subscriptions.cancel.mockRejectedValue(Object.assign(new Error("Connection reset"), { type: "StripeConnectionError" }));
    stripe.subscriptions.retrieve.mockRejectedValue(new Error("Connection reset"));
    const res = await call(subsidize);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.warnings.join(" ")).toMatch(/isn't confirmed ended yet.*billing cron/);
    expect(await db.sql("select payment_rail, status from subscriptions order by payment_rail")).toEqual([
      { payment_rail: "stripe", status: "active" }, { payment_rail: "subsidized", status: "active" },
    ]);
    expect(await db.sql("select subscription_id from admin_cancel_operations where finished_at is null")).toEqual([{ subscription_id: 50 }]);
    expect(await door()).toMatchObject({ member_type: "cold_desk", pin_code_slot: 12 });
  });

  it("a day plan member moving to a subsidized desk gets the desk and a new door code", async () => {
    await world(COOP, { plan: "member_5day", cents: 10000 });
    await db.exec(`select acquire_lock_writer('${WRITER}');
      select set_config('request.headers', '{"x-lock-writer-token":"${WRITER}"}', false);
      update members set member_type = 'day_pass', pin_code_slot = null, pin_code = null, desk_access = false where id = 7;
      select set_config('request.headers', '{}', false);
      select release_lock_writer('${WRITER}');`);
    fakeStripe();
    const res = await call({ ...subsidize, plan_key: "hot_desk" });
    expect(res.status).toBe(200);
    const after = await door();
    expect(after).toMatchObject({ member_type: "hot_desk", member_approved: true, desk_access: true });
    expect(after.pin_code_slot).toEqual(expect.any(Number));
    expect(setUserCode).toHaveBeenCalledWith(after.pin_code_slot, after.pin_code);
  });

  it("set_rate at $0 is a subsidy (its note is the reason)", async () => {
    await world(COOP);
    fakeStripe();
    const res = await call({ action: "set_rate", plan_key: "cold_desk", monthly_cents: 0, note: "Co-op steward subsidy" });
    expect(res.status).toBe(200);
    expect(await one("select subsidy_reason from subscriptions where payment_rail = 'subsidized'")).toEqual({ subsidy_reason: "Co-op steward subsidy" });
  });
});

describe("changing and ending a subsidy", () => {
  it("changes plan, reason and date on the same row; ending it clears the desk door code", async () => {
    await world(COOP);
    fakeStripe();
    await call(subsidize);
    const changed = await call({ action: "subsidize", plan_key: "hot_desk", reason: "Steward now", review_on: "" });
    expect(changed.status).toBe(200);
    expect((await changed.json()).outcome).toBe("changed");
    expect(await db.sql("select plan_key, subsidy_reason, subsidy_review_on from subscriptions where payment_rail = 'subsidized'"))
      .toEqual([{ plan_key: "hot_desk", subsidy_reason: "Steward now", subsidy_review_on: null }]);
    expect((await door()).member_type).toBe("hot_desk");

    const ended = await call({ action: "end_subsidy", reason: "Role ended" });
    expect(ended.status).toBe(200);
    expect(await ended.json()).toMatchObject({ outcome: "ended", door: { revokedSlot: 12, lockRevokeFailed: false } });
    expect(await one("select status from subscriptions where payment_rail = 'subsidized'")).toEqual({ status: "canceled" });
    // Desk and door code go; approval and desk access stay, so they can pick a paid plan.
    expect(await door()).toEqual({ member_type: "day_pass", pin_code_slot: null, pin_code: null, member_approved: true, desk_access: true });
    expect(clearUserCode).toHaveBeenCalledWith(12);
    expect(await one("select payload->>'reason' reason from admin_actions where action = 'subsidized_membership_ended'")).toEqual({ reason: "Role ended" });

    expect((await call({ action: "end_subsidy" })).status).toBe(404);
  });

  /** Card row 50 as given, beside a live Cold Desk subsidy (row 51). */
  const besideSubsidy = (set: string) => db.exec(`update subscriptions set ${set} where id = 50;
    insert into subscriptions (id, member_id, payment_rail, plan_key, monthly_cents, net_cents, status, subsidy_reason)
      values (51, 7, 'subsidized', 'cold_desk', 0, 0, 'active', 'Facilities manager');`);
  const SWEPT = "status = 'past_due', past_due_since = now() - interval '10 days', access_disabled_at = now() - interval '2 days'";

  it.each(["hot_desk", "cold_desk"])("an unpaid %s whose access the past-due sweep ended doesn't keep the desk", async (plan) => {
    await world(COOP);
    fakeStripe();
    await besideSubsidy(`plan_key = '${plan}', ${SWEPT}`);

    const ended = await call({ action: "end_subsidy", reason: "Role ended" });
    expect(ended.status).toBe(200);
    expect(await ended.json()).toMatchObject({ outcome: "ended", door: { revokedSlot: 12, lockRevokeFailed: false, keptByPaidDesk: false } });
    expect(await door()).toMatchObject({ member_type: "day_pass", pin_code_slot: null, pin_code: null });
    expect(clearUserCode).toHaveBeenCalledWith(12);
    expect(setUserCode).not.toHaveBeenCalled();
  });

  it("a retry after the door step failed ends it too, beside such an unpaid desk", async () => {
    await world(COOP);
    fakeStripe();
    await besideSubsidy(SWEPT);
    await db.rpc("end_subsidized_membership", { p_subscription_id: 51, p_actor: 1, p_reason: null });

    const retried = await call({ action: "end_subsidy" });
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({ outcome: "already_ended", subscriptionId: 51, door: { revokedSlot: 12, keptByPaidDesk: false } });
    expect(await door()).toMatchObject({ member_type: "day_pass", pin_code_slot: null, pin_code: null });
  });

  it.each([
    ["past due but still in its grace days", "status = 'past_due', past_due_since = now() - interval '2 days'"],
    ["waived (past_due at Stripe, clock stopped), with the sweep's stamp left behind", "status = 'past_due', past_due_since = null, access_disabled_at = now() - interval '2 days'"],
    ["newly past due, with an earlier lapse's stamp left behind", "status = 'past_due', past_due_since = now() - interval '2 days', access_disabled_at = now() - interval '60 days'"],
    ["paid again, with the sweep's stamp left behind", "status = 'active', access_disabled_at = now() - interval '2 days'"],
  ])("a paid desk %s keeps the desk and door code, and the sweep can still act on it", async (_label, set) => {
    await world(COOP);
    fakeStripe();
    await besideSubsidy(`plan_key = 'hot_desk', ${set}`);

    const ended = await call({ action: "end_subsidy", reason: "Role ended" });
    expect(ended.status).toBe(200);
    expect(await ended.json()).toMatchObject({ outcome: "ended", door: { revokedSlot: null, keptByPaidDesk: true } });
    expect(await door()).toMatchObject({ member_type: "hot_desk", pin_code_slot: 12, pin_code: "482913" });
    expect(clearUserCode).not.toHaveBeenCalled();
    expect(await one("select access_disabled_at from subscriptions where id = 50")).toEqual({ access_disabled_at: null });
  });

  it("a payment that lands while the door-code writer is busy keeps the desk", async () => {
    await world(COOP);
    fakeStripe();
    await besideSubsidy(SWEPT);
    await db.exec(`select acquire_lock_writer('${WRITER}')`); // Stripe's sync holds it
    const ending = call({ action: "end_subsidy" });
    await new Promise((done) => setTimeout(done, 200));
    await db.exec(`update subscriptions set status = 'active', past_due_since = null, access_disabled_at = null where id = 50;
      select release_lock_writer('${WRITER}');`);
    expect(await (await ending).json()).toMatchObject({ outcome: "ended", door: { revokedSlot: null, keptByPaidDesk: true } });
    expect(await door()).toMatchObject({ member_type: "cold_desk", pin_code_slot: 12 });
  });

  it("a door-code writer that stays busy: 503 saying to try again, nothing changed", async () => {
    await world(COOP);
    fakeStripe();
    await besideSubsidy(SWEPT);
    await db.exec(`select acquire_lock_writer('${WRITER}')`); // held past the whole 10 s wait
    const res = await call({ action: "end_subsidy" });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: LOCK_WRITER_BUSY_MESSAGE });
    expect(await one("select status from subscriptions where id = 51")).toEqual({ status: "active" });
    expect(await door()).toMatchObject({ member_type: "cold_desk", pin_code_slot: 12, pin_code: "482913" });
  });
});

describe("ending a subsidy whose door step didn't finish", () => {
  it("a retry within the hour finishes it; later, a desk is taken as given by hand", async () => {
    await world(COOP);
    fakeStripe();
    await call(subsidize);
    // The subsidy ended but the door step failed: the member is still on the desk with their code.
    const { subscription_id } = await one("select id as subscription_id from subscriptions where payment_rail = 'subsidized'") as { subscription_id: number };
    await db.rpc("end_subsidized_membership", { p_subscription_id: subscription_id, p_actor: 1, p_reason: null });
    expect((await door()).pin_code_slot).toBe(12);

    const retried = await call({ action: "end_subsidy" });
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({ outcome: "already_ended", door: { revokedSlot: 12 } });
    expect(await door()).toMatchObject({ member_type: "day_pass", pin_code_slot: null });

    // An hour on, a desk given by hand is left alone.
    await db.exec(`update subscriptions set canceled_at = now() - interval '2 hours' where id = ${subscription_id};
      update members set member_type = 'cold_desk' where id = 7;`);
    expect((await call({ action: "end_subsidy" })).status).toBe(404);
    expect((await door()).member_type).toBe("cold_desk");
  });
});

describe("payment links while subsidized", () => {
  it("Custom price… refuses (409) while a subsidy runs", async () => {
    await world(COOP);
    fakeStripe();
    await call(subsidize);
    const { POST: customPrice } = await import("../custom-price/route");
    const res = await customPrice(new Request("http://localhost/api/admin/members/7/custom-price", {
      method: "POST", body: JSON.stringify({ plan_key: "cold_desk", monthly_cents: 20000 }),
    }), { params: Promise.resolve({ id: "7" }) });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/End the subsidy/);
  });
});

describe("card rate and tier", () => {
  it("$250 → $150 discounted Cold Desk: Stripe from the next bill, the row now, an audit row", async () => {
    await world(COOP, { cents: 25000 });
    const stripe = fakeStripe();
    const res = await call({ action: "set_rate", plan_key: "cold_desk", monthly_cents: 15000, note: "Founding member rate" });
    expect(res.status).toBe(200);
    expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub_test_50", expect.objectContaining({
      items: [{ id: "si_1", price_data: expect.objectContaining({ unit_amount: 15000, recurring: { interval: "month" } }) }],
      proration_behavior: "none",
      metadata: expect.objectContaining({ plan_key: "cold_desk", monthly_cents: "15000", discount_note: "Founding member rate" }),
    }));
    expect(await one("select plan_key, monthly_cents, net_cents, discount_note, stripe_price_id from subscriptions")).toEqual({
      plan_key: "cold_desk", monthly_cents: 15000, net_cents: 15000, discount_note: "Founding member rate", stripe_price_id: "price_new",
    });
    expect(await db.sql("select action, payload->>'from_cents' f, payload->>'to_cents' t from admin_actions")).toEqual([
      { action: "membership_rate_changed", f: "25000", t: "15000" },
    ]);
  });

  it("a Hot → Cold Desk move with a 3-month discount: coupon, member type, and the scoreboard's plan-change row", async () => {
    await world(COOP, { plan: "hot_desk", cents: 25000 });
    const stripe = fakeStripe();
    const res = await call({ action: "set_rate", plan_key: "cold_desk", monthly_cents: 30000, discount_cents: 5000, discount_duration: "repeating", discount_months: 3, note: "Move-in discount" });
    expect(res.status).toBe(200);
    expect(stripe.coupons.create).toHaveBeenCalledWith(expect.objectContaining({ amount_off: 5000, duration: "repeating", duration_in_months: 3 }), expect.anything());
    expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub_test_50", expect.objectContaining({ discounts: [{ coupon: "coupon_test" }] }));
    expect(await one("select plan_key, monthly_cents, net_cents, discount_cents, discount_months from subscriptions"))
      .toEqual({ plan_key: "cold_desk", monthly_cents: 30000, net_cents: 25000, discount_cents: 5000, discount_months: 3 });
    expect((await door()).member_type).toBe("cold_desk");
    expect((await db.sql("select action from admin_actions order by id")).map((r) => r.action)).toEqual(["membership_rate_changed", "card_plan_changed"]);
  });

  it("the same plan and rate again changes nothing (409); a coupon carries an idempotency key", async () => {
    await world(COOP, { cents: 15000 });
    const stripe = fakeStripe();
    expect((await call({ action: "set_rate", plan_key: "cold_desk", monthly_cents: 15000, note: "Same" })).status).toBe(409);
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    await call({ action: "set_rate", plan_key: "cold_desk", monthly_cents: 15000, discount_cents: 2000, note: "Twenty off" });
    expect(stripe.coupons.create).toHaveBeenCalledWith(expect.anything(), { idempotencyKey: expect.stringMatching(/^membership-rate-coupon-50-/) });
  });

  it("Stripe refusing the update changes nothing (502)", async () => {
    await world(COOP, { cents: 25000 });
    const stripe = fakeStripe();
    stripe.subscriptions.update.mockRejectedValue(new Error("card_declined"));
    expect((await call({ action: "set_rate", plan_key: "cold_desk", monthly_cents: 15000, note: "Founding member rate" })).status).toBe(502);
    expect(await one("select monthly_cents from subscriptions")).toEqual({ monthly_cents: 25000 });
    expect(await db.sql("select id from admin_actions")).toEqual([]);
  });

  it("a busy door-code writer after Stripe took the new plan isn't answered with 'try again' (a retry would be a 409)", async () => {
    await world(COOP, { plan: "member_5day", cents: 10000 });
    const stripe = fakeStripe();
    await db.exec(`select acquire_lock_writer('${WRITER}')`);
    const res = await call({ action: "set_rate", plan_key: "hot_desk", monthly_cents: 25000, note: "Moving to a desk" });
    expect(stripe.subscriptions.update).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(500);
    expect((await res.json()).error).not.toMatch(/try again/);
  });

  it("won't move a desk to a day plan this way (it would end the desk mid-period)", async () => {
    await world(COOP);
    fakeStripe();
    expect((await call({ action: "set_rate", plan_key: "member_5day", monthly_cents: 10000 })).status).toBe(409);
  });
});

describe("the admin cancel and a subsidy", () => {
  it("Cancel membership refuses a subsidized one (409) and points to ending the subsidy", async () => {
    await world(COOP);
    fakeStripe();
    await call(subsidize);
    const { cancelMembership } = await import("@/lib/membershipCancel");
    await expect(cancelMembership(db as never, { memberId: 7, actorMemberId: 1, mode: "now", reason: null, voidOpenInvoices: false }))
      .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/end the subsidy/) });
    expect(await one("select status from subscriptions where payment_rail = 'subsidized'")).toEqual({ status: "active" });
  });
});
