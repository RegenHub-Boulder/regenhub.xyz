import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "./pgDb";

/**
 * "Waive open invoice" (T-1513, migration 085, lib/invoiceWaive.ts) against a real Postgres with every migration
 * applied. Fakes: Stripe, the lock transport, the admin session and the portal session. The SQL guard, the past-due
 * sweep, the billing generator, the member's submit route and the PIN writer are the real ones.
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
vi.mock("@/lib/admin", () => ({ requireAdminMember: vi.fn() }));
vi.mock("@/lib/onchain/portalMember", () => ({ requirePortalMember: vi.fn() }));
vi.mock("@/lib/onchain/config", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/onchain/config")>(),
  isOnchainBillingConfigured: () => true,
}));
vi.mock("@/lib/stripe", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/stripe")>(),
  getStripe: vi.fn(),
  isStripeConfigured: () => true,
}));
vi.mock("@regenhub/shared", async (importOriginal) => ({
  ...await importOriginal<typeof import("@regenhub/shared")>(),
  setUserCode: vi.fn(async () => [{ entity: "lock.front_door_lock", ok: true }]),
  clearUserCode: vi.fn(),
}));

import { GET, POST } from "@/app/api/admin/members/[id]/waive-invoice/route";
import { POST as pastDueSweep } from "@/app/api/cron/past-due-sweep/route";
import { POST as memberSubmit } from "@/app/api/portal/onchain/submit/route";
import { requireAdminMember } from "@/lib/admin";
import { requirePortalMember } from "@/lib/onchain/portalMember";
import { createServiceClient } from "@/lib/supabase/admin";
import { getStripe } from "@/lib/stripe";
import { generateUpcomingOnchainInvoices } from "@/lib/onchain/invoice";
import { waiveInvoice, waiveSummary } from "@/lib/invoiceWaive";
import { clearSlotSafely, clearUserCode, LOCK_WRITER_BUSY_MESSAGE, setUserCode } from "@regenhub/shared";
import { NATIVE_USDC_ADDRESS, TREASURY_ADDRESS } from "@/lib/onchain/config";

const DAY = 24 * 60 * 60 * 1000;
const WALLET = "0x1111111111111111111111111111111111111111";
const WRITER = "00000000-0000-4000-8000-000005eed000";
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

let db: PgDb;
let stripe: ReturnType<typeof fakeStripe>;
const one = async (text: string) => (await db.sql(text))[0];

type Invoice = { id: string; status: string; amount_due: number; created: number; customer: string; number: string;
  attempt_count: number; due_date: number | null; parent: { subscription_details: { subscription: string } } };

function fakeStripe() {
  const invoices = new Map<string, Invoice>();
  const add = (id: string, sub: string, customer: string, cents: number, status = "open") => invoices.set(id, {
    id, status, amount_due: cents, created: Math.floor(Date.now() / 1000), customer, number: `RH-${id}`, attempt_count: 1, due_date: null,
    parent: { subscription_details: { subscription: sub } },
  });
  return {
    add,
    patch: (id: string, fields: Partial<Invoice>) => Object.assign(invoices.get(id)!, fields),
    invoices: {
      retrieve: vi.fn(async (id: string) => {
        const inv = invoices.get(id);
        if (!inv) throw Object.assign(new Error(`No such invoice: '${id}'`), { code: "resource_missing", statusCode: 404 });
        return structuredClone(inv);
      }),
      list: vi.fn(async (p: { status?: string; customer?: string; subscription?: string }) => ({
        data: [...invoices.values()].filter((i) => (!p.status || i.status === p.status) && (!p.customer || i.customer === p.customer)
          && (!p.subscription || i.parent.subscription_details.subscription === p.subscription)).map((i) => structuredClone(i)),
        has_more: false,
      })),
      voidInvoice: vi.fn(async (id: string) => {
        const inv = invoices.get(id)!;
        if (inv.status !== "open") throw new Error("You can only void open invoices");
        inv.status = "void";
        return structuredClone(inv);
      }),
    },
  };
}

/** As the PIN writer (members' door columns are guarded). */
async function asWriter(statements: string) {
  await db.exec(`select acquire_lock_writer('${WRITER}');
    select set_config('request.headers', '{"x-lock-writer-token":"${WRITER}"}', false);
    ${statements}
    select set_config('request.headers', '{}', false);
    select release_lock_writer('${WRITER}');`);
}

/**
 * Ada (1) admin. Pat (7): USDC Cold Desk, slot 12, past due 10 days on renewal #801 for the period starting at
 * current_period_end (P = 10 days ago); #800 paid the period before. Cleo (9): card Hot Desk, past due. Brent (8): card customer.
 */
async function seed() {
  await asWriter(`insert into members (id, name, email, is_admin, member_type) values (1, 'Ada Admin', 'ada@example.test', true, 'day_pass');
    insert into members (id, name, email, member_type, pin_code_slot, pin_code, member_approved, desk_access, stripe_customer_id) values
      (7, 'Pat Example', 'pat@example.test', 'cold_desk', 12, '482913', true, true, null),
      (8, 'Brent Porter', 'brent@example.test', 'day_pass', null, null, true, false, 'cus_brent'),
      (9, 'Cleo Card', 'cleo@example.test', 'hot_desk', 13, '582914', true, true, 'cus_cleo');`);
  await db.sql("insert into member_wallets (id, member_id, address, verification_method) values (3, 7, $1, 'signature')", [WALLET]);
  const P = iso(-10 * DAY);
  await db.sql(`insert into subscriptions (id, member_id, payment_rail, wallet_id, plan_key, monthly_cents, net_cents, status, current_period_end, past_due_since)
    values (50, 7, 'onchain', 3, 'cold_desk', 15000, 15000, 'past_due', $1, $1)`, [P]);
  await invoice(800, iso(-40 * DAY), P, "paid");
  await invoice(801, P, iso(20 * DAY));
  await db.sql(`insert into subscriptions (id, member_id, payment_rail, stripe_subscription_id, stripe_customer_id, stripe_price_id, plan_key, monthly_cents, net_cents, status, current_period_end, past_due_since)
    values (70, 9, 'stripe', 'sub_cleo', 'cus_cleo', 'price_hd', 'hot_desk', 25000, 25000, 'past_due', $1, $2)`, [iso(20 * DAY), iso(-10 * DAY)]);
  stripe.add("in_cleo", "sub_cleo", "cus_cleo", 25000);
  stripe.add("in_brent", "sub_brent", "cus_brent", 25000);
}

async function invoice(id: number, start: string, end: string, status = "open") {
  await db.sql(`insert into onchain_invoices (id, subscription_id, member_id, plan_key, period_start, period_end, due_at, base_amount_cents, amount_cents, amount_usdc_micros, status, paid_at)
    values ($1, 50, 7, 'cold_desk', $2, $3, $2, 15000, 15000, 150000000, $4, case when $4 = 'paid' then now() end)`, [id, start, end, status]);
}

async function relayJob(invoiceId: number, status: string) {
  const now = Math.floor(Date.now() / 1000);
  await db.sql(`insert into onchain_relay_jobs (invoice_id, member_id, wallet_id, from_address, token_contract, treasury_address,
      amount_usdc_micros, authorization_nonce, valid_after, valid_before, signature, status, authorization_from_block, signed_at)
    values ($1, 7, 3, $2, $3, $4, 150000000, $5, $6, $7, $8, $9, 1, now())`,
  [invoiceId, WALLET, NATIVE_USDC_ADDRESS, TREASURY_ADDRESS, `0x${"ab".repeat(32)}`, now - 60, now + 1800, `0x${"22".repeat(65)}`, status]);
}

const waivedRows = () => db.sql("select actor_member_id, target_table, target_id, payload from admin_actions where action = 'invoice_waived' order by id");
const post = (memberId: number, body: unknown) => POST(
  new Request(`http://localhost/api/admin/members/${memberId}/waive-invoice`, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
  { params: Promise.resolve({ id: String(memberId) }) });
const cron = (handler: (req: Request) => Promise<Response>) =>
  handler(new Request("http://localhost/api/cron/x", { method: "POST", headers: { Authorization: "Bearer cron-test" } }));
const door = (id = 7) => one(`select member_type, pin_code_slot from members where id = ${id}`);

beforeEach(async () => {
  vi.clearAllMocks();
  process.env.CRON_SECRET = "cron-test";
  db = await makePgDb();
  stripe = fakeStripe();
  vi.mocked(createServiceClient).mockReturnValue(db as never);
  vi.mocked(getStripe).mockReturnValue(stripe as never);
  vi.mocked(requireAdminMember).mockResolvedValue({ user: {} as never, member: { id: 1, name: "Ada Admin", canApprove: true } });
  vi.mocked(clearUserCode).mockImplementation((slot) =>
    clearSlotSafely(slot, async () => [{ entity: "lock.front_door_lock", ok: true }], ["lock.front_door_lock"]));
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
  await seed();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await db.close();
});

describe("USDC: waive the overdue renewal", () => {
  it("voids it, moves the period on, clears past due, writes one audit row, and the next period is billed", async () => {
    const res = await post(7, { rail: "onchain", invoice_id: 801, reason: "  Forgiven: the desk was closed for repairs  " });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ outcome: "voided", periodAdvanced: true, pastDueCleared: true, otherOverdue: false, doorRestored: false });
    expect(await one("select status from onchain_invoices where id = 801")).toEqual({ status: "void" });
    const sub = await one("select status, past_due_since, current_period_end, (select period_end from onchain_invoices where id = 801) as waived_end from subscriptions where id = 50");
    expect(sub).toMatchObject({ status: "active", past_due_since: null });
    // The billing cron, in the next period's reminder window, issues the period after the forgiven one (B-03: without
    // the period moving on, the generator finds #801 at current_period_end and issues nothing, ever).
    const created = await generateUpcomingOnchainInvoices(db as never, new Date(Date.now() + 15 * DAY));
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ subscription_id: 50, status: "open" });
    expect(new Date(created[0].period_start).toISOString()).toBe(new Date(sub.waived_end as string).toISOString());
    expect(sub.current_period_end).toEqual(sub.waived_end);
    expect(await waivedRows()).toEqual([{
      actor_member_id: 1, target_table: "members", target_id: "7",
      payload: expect.objectContaining({ rail: "onchain", invoice_id: 801, subscription_id: 50, amount_cents: 15000,
        reason: "Forgiven: the desk was closed for repairs", period_advanced: true, past_due_cleared: true, access_was_disabled: false }),
    }]);
  });

  it("a stray invoice behind the period is voided and the period left alone", async () => {
    await invoice(799, iso(-70 * DAY), iso(-40 * DAY));
    const before = await one("select current_period_end from subscriptions where id = 50");
    const r = await waiveInvoice(db as never, { memberId: 7, rail: "onchain", invoiceId: 799, actor: 1, reason: "duplicate invoice" });
    expect(r).toMatchObject({ outcome: "voided", periodAdvanced: false, otherOverdue: true, pastDueCleared: false });
    expect(await one("select current_period_end, status from subscriptions where id = 50")).toEqual({ ...before, status: "past_due" });
  });

  it("gives back a door the past-due sweep had taken, under the PIN writer", async () => {
    await cron(pastDueSweep);
    expect(await door()).toEqual({ member_type: "day_pass", pin_code_slot: null });
    const r = await waiveInvoice(db as never, { memberId: 7, rail: "onchain", invoiceId: 801, actor: 1, reason: "forgiven" });
    expect(r).toMatchObject({ outcome: "voided", pastDueCleared: true, doorRestored: true, warnings: [] });
    expect(await door()).toMatchObject({ member_type: "cold_desk" });
    expect((await door()).pin_code_slot).not.toBeNull();
    expect(setUserCode).toHaveBeenCalledTimes(1);
    expect(await one("select access_disabled_at from subscriptions where id = 50")).toEqual({ access_disabled_at: null });
    expect((await waivedRows())[0].payload).toMatchObject({ access_was_disabled: true, door_restored: true });
  });
});

describe("USDC: a waive that stopped before the door step (F6)", () => {
  it("is finished by waiving again: the door comes back, once", async () => {
    await cron(pastDueSweep);
    // The SQL committed, then the process died.
    await db.sql("select waive_onchain_invoice(801, 1, 'forgiven')");
    expect(await door()).toMatchObject({ member_type: "day_pass" });
    const again = await waiveInvoice(db as never, { memberId: 7, rail: "onchain", invoiceId: 801, actor: 1, reason: "forgiven" });
    expect(again).toMatchObject({ outcome: "already_void", doorRestored: true, warnings: [] });
    expect(waiveSummary(again)).toMatch(/was already void\. The door code is back/);
    expect(await door()).toMatchObject({ member_type: "cold_desk" });
    expect((await waivedRows()).map((r) => (r.payload as { door_restored?: boolean }).door_restored)).toEqual([true]);
    expect(await waiveInvoice(db as never, { memberId: 7, rail: "onchain", invoiceId: 801, actor: 1, reason: "forgiven" })).toMatchObject({ doorRestored: false });
  });
});

describe("USDC: payments in flight", () => {
  it("refuses with a relay job being sent, or a submitted transaction; nothing changes", async () => {
    await relayJob(801, "submitting");
    const res = await post(7, { rail: "onchain", invoice_id: 801, reason: "forgiven" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/payment for this invoice is on its way/) });
    expect(await one("select status from onchain_invoices where id = 801")).toEqual({ status: "open" });

    await db.sql("delete from onchain_relay_jobs");
    await db.sql("update onchain_invoices set status = 'submitted', submitted_tx_hash = $1 where id = 801", [`0x${"cd".repeat(32)}`]);
    expect((await post(7, { rail: "onchain", invoice_id: 801, reason: "forgiven" })).status).toBe(409);
    expect(await one("select status, past_due_since is not null as past_due from subscriptions where id = 50")).toEqual({ status: "past_due", past_due: true });
    expect(await waivedRows()).toEqual([]);
  });

  it("expires a signed authorization not yet sent, then voids", async () => {
    await relayJob(801, "signed");
    const res = await post(7, { rail: "onchain", invoice_id: 801, reason: "forgiven" });
    expect(res.status).toBe(200);
    expect(await one("select status, last_error from onchain_relay_jobs")).toEqual({ status: "expired", last_error: "invoice waived by an admin" });
    expect(await one("select status from onchain_invoices where id = 801")).toEqual({ status: "void" });
  });
});

describe("USDC: idempotent, and what comes after", () => {
  it("a second call answers already_void with no second audit row", async () => {
    expect((await post(7, { rail: "onchain", invoice_id: 801, reason: "forgiven" })).status).toBe(200);
    const again = await post(7, { rail: "onchain", invoice_id: 801, reason: "forgiven again" });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ outcome: "already_void" });
    expect(await waivedRows()).toHaveLength(1);
  });

  it("a member's submit after the waive is kept as onchain_payment_after_void, not credited", async () => {
    await waiveInvoice(db as never, { memberId: 7, rail: "onchain", invoiceId: 801, actor: 1, reason: "forgiven" });
    vi.mocked(requirePortalMember).mockResolvedValue({ member: { id: 7 } } as never);
    const tx = `0x${"ef".repeat(32)}`;
    const res = await memberSubmit(new Request("http://localhost/api/portal/onchain/submit", {
      method: "POST", body: JSON.stringify({ invoice_id: 801, tx_hash: tx }), headers: { "Content-Type": "application/json" },
    }));
    expect(res.status).toBe(409);
    expect(await db.sql("select actor_member_id, payload from admin_actions where action = 'onchain_payment_after_void'"))
      .toEqual([{ actor_member_id: 7, payload: { invoice_id: 801, tx_hash: tx, verified: false } }]);
    expect(await db.sql("select id from onchain_payments")).toEqual([]);
    expect(await one("select status from onchain_invoices where id = 801")).toEqual({ status: "void" });
  });

  it("the past-due sweep leaves the door after a waive", async () => {
    await waiveInvoice(db as never, { memberId: 7, rail: "onchain", invoiceId: 801, actor: 1, reason: "forgiven" });
    await cron(pastDueSweep);
    expect(await one("select access_disabled_at from subscriptions where id = 50")).toEqual({ access_disabled_at: null });
    expect(await door()).toEqual({ member_type: "cold_desk", pin_code_slot: 12 });
    expect(clearUserCode).not.toHaveBeenCalledWith(12);
  });

  it("with a second overdue invoice still open, the waive leaves past due and the sweep still takes the door", async () => {
    // Two overdue periods: P-30d → P (#802, open) and P → P+30d (#801).
    await db.sql("update onchain_invoices set status = 'open', paid_at = null where id = 800");
    const r = await waiveInvoice(db as never, { memberId: 7, rail: "onchain", invoiceId: 801, actor: 1, reason: "forgiven" });
    expect(r).toMatchObject({ outcome: "voided", periodAdvanced: true, pastDueCleared: false, otherOverdue: true });
    expect(await one("select status from subscriptions where id = 50")).toEqual({ status: "past_due" });
    await cron(pastDueSweep);
    expect(await one("select access_disabled_at is not null as disabled from subscriptions where id = 50")).toEqual({ disabled: true });
    expect(await door()).toEqual({ member_type: "day_pass", pin_code_slot: null });
  });
});

describe("USDC: interlocks", () => {
  it("refuses while an admin cancel is unfinished, or set on the live row", async () => {
    await db.sql(`insert into admin_cancel_operations (subscription_id, rail, actor_member_id, mode) values (50, 'onchain', 1, 'period_end')`);
    const res = await post(7, { rail: "onchain", invoice_id: 801, reason: "forgiven" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/cancellation of this membership is still running/) });
    await db.sql("update admin_cancel_operations set finished_at = now()");
    await db.sql("update subscriptions set admin_cancel_mode = 'period_end', admin_cancel_ends_at = now() + interval '20 days' where id = 50");
    expect((await post(7, { rail: "onchain", invoice_id: 801, reason: "forgiven" })).status).toBe(409);
    expect(await one("select status from onchain_invoices where id = 801")).toEqual({ status: "open" });
    expect(await waivedRows()).toEqual([]);
  });

  it("refuses another member's invoice (404), a bad reason (400), and a non-admin (403)", async () => {
    expect((await post(9, { rail: "onchain", invoice_id: 801, reason: "forgiven" })).status).toBe(404);
    expect((await post(7, { rail: "onchain", invoice_id: 801, reason: " x " })).status).toBe(400);
    expect((await post(7, { rail: "onchain", invoice_id: 801, reason: "x".repeat(401) })).status).toBe(400);
    expect((await post(7, { rail: "bitcoin", invoice_id: 801, reason: "forgiven" })).status).toBe(400);
    vi.mocked(requireAdminMember).mockResolvedValueOnce(null);
    expect((await post(7, { rail: "onchain", invoice_id: 801, reason: "forgiven" })).status).toBe(403);
    expect(await one("select status from onchain_invoices where id = 801")).toEqual({ status: "open" });
  });
});

describe("Stripe", () => {
  const started = () => db.sql("select id from admin_actions where action = 'invoice_waive_started'");

  it("refuses another member's invoice with 404 and doesn't touch Stripe", async () => {
    const res = await post(9, { rail: "stripe", invoice_id: "in_brent", reason: "forgiven" });
    expect(res.status).toBe(404);
    expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled();
    expect((await post(9, { rail: "stripe", invoice_id: "in_nope", reason: "forgiven" })).status).toBe(404);
  });

  it("voids, stops the past-due clock, gives back a door the sweep took, and writes one audit row", async () => {
    await cron(pastDueSweep);
    expect(await door(9)).toEqual({ member_type: "day_pass", pin_code_slot: null });
    const res = await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "card expired; forgiven" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ outcome: "voided", pastDueCleared: true, doorRestored: true, otherOverdue: false });
    expect(stripe.invoices.voidInvoice).toHaveBeenCalledWith("in_cleo", expect.objectContaining({ timeout: expect.any(Number) }));
    expect(await one("select past_due_since, access_disabled_at from subscriptions where id = 70")).toEqual({ past_due_since: null, access_disabled_at: null });
    expect(await door(9)).toMatchObject({ member_type: "hot_desk" });
    expect(await waivedRows()).toEqual([{
      actor_member_id: 1, target_table: "members", target_id: "9",
      payload: expect.objectContaining({ rail: "stripe", invoice_id: "in_cleo", subscription_id: 70, amount_cents: 25000, stripe_action: "void",
        past_due_cleared: true, door_restored: true, reason: "card expired; forgiven" }),
    }]);
    // And the sweep leaves them alone now.
    expect(await (await cron(pastDueSweep)).json()).toMatchObject({ swept: 0 });
  });

  it("with another open invoice on the subscription, stays past due", async () => {
    stripe.add("in_cleo_2", "sub_cleo", "cus_cleo", 25000);
    const r = await waiveInvoice(db as never, { memberId: 9, rail: "stripe", invoiceId: "in_cleo", actor: 1, reason: "forgiven" });
    expect(r).toMatchObject({ outcome: "voided", pastDueCleared: false, otherOverdue: true });
    expect(await one("select past_due_since is not null as past_due from subscriptions where id = 70")).toEqual({ past_due: true });
  });

  it("a renewal just finalized (not tried, not due) doesn't count as overdue", async () => {
    stripe.add("in_cleo_next", "sub_cleo", "cus_cleo", 25000);
    stripe.patch("in_cleo_next", { attempt_count: 0, due_date: null });
    const r = await waiveInvoice(db as never, { memberId: 9, rail: "stripe", invoiceId: "in_cleo", actor: 1, reason: "forgiven" });
    expect(r).toMatchObject({ outcome: "voided", pastDueCleared: true, otherOverdue: false });
  });

  it("an open invoice never tried but over a day old still counts as owed", async () => {
    stripe.add("in_cleo_paused", "sub_cleo", "cus_cleo", 25000);
    stripe.patch("in_cleo_paused", { attempt_count: 0, due_date: null, created: Math.floor((Date.now() - 3 * DAY) / 1000) });
    const r = await waiveInvoice(db as never, { memberId: 9, rail: "stripe", invoiceId: "in_cleo", actor: 1, reason: "forgiven" });
    expect(r).toMatchObject({ outcome: "voided", pastDueCleared: false, otherOverdue: true });
  });

  it("when Stripe's list fails, the clock keeps running and the admin is told", async () => {
    stripe.invoices.list.mockRejectedValueOnce(new Error("api down"));
    const r = await waiveInvoice(db as never, { memberId: 9, rail: "stripe", invoiceId: "in_cleo", actor: 1, reason: "forgiven" });
    expect(r).toMatchObject({ outcome: "voided", pastDueCleared: false, otherOverdue: false, warnings: [expect.stringMatching(/Couldn't check/)] });
    expect(await one("select past_due_since is not null as past_due from subscriptions where id = 70")).toEqual({ past_due: true });
  });

  it("a cancel that commits before the door step wins: no door, and the admin is told", async () => {
    await cron(pastDueSweep);
    // Lands between the first read and the door step (just before the past-due clock is stopped).
    db.beforeNextWrite("subscriptions", () => db.sql("update subscriptions set admin_cancel_mode = 'now' where id = 70"));
    const r = await waiveInvoice(db as never, { memberId: 9, rail: "stripe", invoiceId: "in_cleo", actor: 1, reason: "forgiven" });
    expect(r).toMatchObject({ outcome: "voided", doorRestored: false, warnings: [expect.stringMatching(/cancelled meanwhile/)] });
    expect(await door(9)).toEqual({ member_type: "day_pass", pin_code_slot: null });
  });

  it("finds the owner through a card subscription's customer id, and asks which member when it's shared", async () => {
    stripe.add("in_oneoff", "", "cus_cleo_old", 4000);
    await db.sql(`insert into subscriptions (member_id, payment_rail, stripe_subscription_id, stripe_customer_id, stripe_price_id, plan_key, monthly_cents, status, canceled_at)
      values (9, 'stripe', 'sub_cleo_old', 'cus_cleo_old', 'price_x', 'member_2day', 5000, 'canceled', now())`);
    const r = await waiveInvoice(db as never, { memberId: null, rail: "stripe", invoiceId: "in_oneoff", actor: 1, reason: "forgiven" });
    expect(r).toMatchObject({ outcome: "voided", memberId: 9 });
    expect((await waivedRows()).map((w) => w.target_id)).toEqual(["9"]);

    stripe.add("in_shared", "", "cus_shared", 4000);
    await db.sql(`insert into subscriptions (member_id, payment_rail, stripe_subscription_id, stripe_customer_id, stripe_price_id, plan_key, monthly_cents, status, canceled_at)
      values (8, 'stripe', 'sub_s1', 'cus_shared', 'price_x', 'member_2day', 5000, 'canceled', now()),
             (9, 'stripe', 'sub_s2', 'cus_shared', 'price_x', 'member_2day', 5000, 'canceled', now())`);
    await expect(waiveInvoice(db as never, { memberId: null, rail: "stripe", invoiceId: "in_shared", actor: 1, reason: "forgiven" }))
      .rejects.toMatchObject({ status: 409 });
    expect((await post(8, { rail: "stripe", invoice_id: "in_shared", reason: "forgiven" })).status).toBe(200);
  });

  it.each(["StripeConnectionError", "StripeAPIError", "StripeIdempotencyError"])(
    "a void that landed but answered %s is finished: clock stopped, door back, audited once", async (type) => {
      await cron(pastDueSweep);
      stripe.invoices.voidInvoice.mockImplementationOnce(async (id: string) => {
        stripe.patch(id, { status: "void" });
        throw Object.assign(new Error("no answer"), { type });
      });
      const res = await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" });
      expect(await res.json()).toMatchObject({ outcome: "voided", pastDueCleared: true, doorRestored: true });
      expect(await waivedRows()).toHaveLength(1);
      expect(await (await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" })).json()).toMatchObject({ outcome: "already_void" });
      expect(await waivedRows()).toHaveLength(1);
    });

  it("a void refused because someone else voided it a moment ago is theirs: already_void, no audit row", async () => {
    stripe.invoices.voidInvoice.mockImplementationOnce(async (id: string) => {
      stripe.patch(id, { status: "void" });
      throw Object.assign(new Error("You can only void open invoices"), { type: "StripeInvalidRequestError", statusCode: 400 });
    });
    expect(await (await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" })).json()).toMatchObject({ outcome: "already_void" });
    expect(await waivedRows()).toEqual([]);
    expect(await started()).toEqual([]);
  });

  it("the first void landing just before the second try's is finished, not called someone else's", async () => {
    stripe.invoices.voidInvoice.mockRejectedValueOnce(Object.assign(new Error("timeout"), { type: "StripeConnectionError" }))
      .mockImplementationOnce(async (id: string) => {
        stripe.patch(id, { status: "void" });
        throw Object.assign(new Error("You can only void open invoices"), { type: "StripeInvalidRequestError", statusCode: 400 });
      });
    expect((await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" })).status).toBe(502);
    expect(await (await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" })).json()).toMatchObject({ outcome: "voided", pastDueCleared: true });
    expect(await waivedRows()).toHaveLength(1);
  });

  it("a refused second try with no read-back doesn't claim nothing changed", async () => {
    const read = stripe.invoices.retrieve.getMockImplementation()!;
    stripe.invoices.voidInvoice.mockRejectedValueOnce(Object.assign(new Error("timeout"), { type: "StripeConnectionError" }))
      .mockRejectedValueOnce(new Error("You can only void open invoices"));
    stripe.invoices.retrieve.mockImplementationOnce(read).mockImplementationOnce(read).mockImplementationOnce(read).mockRejectedValueOnce(new Error("timeout"));
    await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" });
    const { error } = await (await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" })).json();
    expect(error).toMatch(/may have been voided/);
  });

  it("a second waive waiting behind the first answers already_void once it's done", async () => {
    const both = await Promise.all([1, 2].map(async () => (await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" })).json()));
    expect(both.map((r) => r.outcome).sort()).toEqual(["already_void", "voided"]);
    expect(both.flatMap((r) => r.warnings)).toEqual([]);
    expect(await waivedRows()).toHaveLength(1);
  });

  it("a waive killed right after Stripe voided it is finished by waiving again", async () => {
    // The process dies: nothing after the void runs, not even its error handling.
    let died!: () => void;
    const dead = new Promise<void>((resolve) => { died = resolve; });
    stripe.invoices.voidInvoice.mockImplementationOnce((id: string) => { stripe.patch(id, { status: "void" }); died(); return new Promise(() => {}); });
    void post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" });
    await dead;
    await db.sql("delete from lock_slot_writer");
    expect(await (await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" })).json()).toMatchObject({ outcome: "voided", pastDueCleared: true });
    expect(await waivedRows()).toHaveLength(1);
  });

  it("an invoice paid while it was being waived says so", async () => {
    stripe.invoices.voidInvoice.mockImplementationOnce(async (id: string) => {
      stripe.patch(id, { status: "paid" });
      throw Object.assign(new Error("lock"), { type: "StripeConnectionError" });
    });
    const res = await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/is paid.*needs a refund/);
    expect(await started()).toEqual([]);
  });

  it.each([true, false])("when Stripe's answer is unclear it says so, and waiving again finishes it (past due: %s)", async (pastDue) => {
    if (!pastDue) await db.sql("update subscriptions set status = 'active', past_due_since = null where id = 70");
    const timeout = Object.assign(new Error("timeout"), { type: "StripeConnectionError" });
    stripe.invoices.voidInvoice.mockRejectedValueOnce(timeout).mockRejectedValueOnce(timeout);
    await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" });
    // Twice over, the advice stands.
    const res = await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" });
    expect(res.status).toBe(502);
    const { error } = await res.json();
    expect(error).toMatch(/may have been voided.*Waive it again/);
    expect(error).not.toMatch(/Nothing was changed/);
    // It lands a moment later.
    stripe.patch("in_cleo", { status: "void" });
    expect(await (await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" })).json()).toMatchObject({ outcome: "voided", pastDueCleared: pastDue });
    expect(await (await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" })).json()).toMatchObject({ outcome: "already_void" });
    expect(stripe.invoices.voidInvoice).toHaveBeenCalledTimes(2);
    expect(await waivedRows()).toHaveLength(1);
  });

  it("an invoice voided elsewhere is left alone, past due or not", async () => {
    stripe.patch("in_cleo", { status: "void" });
    expect(await (await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" })).json()).toMatchObject({ outcome: "already_void" });
    expect(await waivedRows()).toEqual([]);
  });

  it("a void error that isn't a void is refused and nothing is recorded", async () => {
    stripe.invoices.voidInvoice.mockRejectedValueOnce(new Error("api down"));
    const res = await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" });
    expect(res.status).toBe(502);
    expect(await waivedRows()).toEqual([]);
    expect(await started()).toEqual([]);
  });

  it("a door that came back on only some locks is said so, not called lost, and the next lapse is still swept (F4)", async () => {
    await cron(pastDueSweep);
    vi.mocked(setUserCode).mockResolvedValueOnce([{ entity: "lock.front_door_lock", ok: true }, { entity: "lock.back_door_lock", ok: false }] as never);
    const { warnings } = await (await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" })).json();
    expect(warnings).toEqual([expect.stringMatching(/giving the door back didn't finish.*Check their desk and door code/)]);
    expect(await door(9)).toMatchObject({ member_type: "hot_desk" });
    // They lapse again, later than the first stamp.
    await db.sql("update subscriptions set status = 'past_due', access_disabled_at = now() - interval '40 days', past_due_since = now() - interval '10 days' where id = 70");
    await cron(pastDueSweep);
    expect(await door(9)).toMatchObject({ member_type: "day_pass" });
  });

  it("GET still lists a waive Stripe may have carried out, until it is finished (F5)", async () => {
    const get = async (id: number) => (await (await GET(new Request("http://localhost/x"), { params: Promise.resolve({ id: String(id) }) })).json()).invoices;
    const read = stripe.invoices.retrieve.getMockImplementation()!;
    stripe.invoices.voidInvoice.mockImplementationOnce(async (id: string) => {
      stripe.patch(id, { status: "void" });
      throw Object.assign(new Error("timeout"), { type: "StripeConnectionError" });
    });
    stripe.invoices.retrieve.mockImplementationOnce(read).mockRejectedValueOnce(new Error("timeout"));
    expect((await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" })).status).toBe(502);
    expect(await get(9)).toEqual([expect.objectContaining({ id: "in_cleo", amountCents: 25000, unfinished: true })]);
    // Stripe failing on that one doesn't hide the open ones.
    stripe.add("in_cleo_open", "sub_cleo", "cus_cleo", 100);
    stripe.invoices.retrieve.mockRejectedValueOnce(new Error("timeout"));
    expect((await get(9)).map((i: { id: string }) => i.id)).toEqual(["in_cleo_open"]);
    stripe.patch("in_cleo_open", { status: "void" });
    expect((await get(8)).map((i: { id: string }) => i.id)).toEqual(["in_brent"]);
    expect(await (await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" })).json()).toMatchObject({ outcome: "voided", pastDueCleared: true });
    expect(await get(9)).toEqual([]);
  });

  it("GET lists the member's open card invoices", async () => {
    const res = await GET(new Request("http://localhost/x"), { params: Promise.resolve({ id: "9" }) });
    expect(await res.json()).toEqual({ invoices: [expect.objectContaining({ id: "in_cleo", amountCents: 25000, subscriptionId: "sub_cleo" })] });
  });
});

/** The sweep has read the row and is taking the door when the admin waives: the waive waits, then gives it back. */
describe("a waive landing while the past-due sweep takes the door", () => {
  async function waiveDuringSweep(input: { memberId: number; rail: "stripe" | "onchain"; invoiceId: string | number }) {
    const separately = AsyncLocalStorage.snapshot();
    let waive: ReturnType<typeof waiveInvoice> | undefined;
    let waiting!: () => void;
    const blocked = new Promise<void>((resolve) => { waiting = resolve; });
    const rpc = db.rpc.bind(db);
    vi.spyOn(db, "rpc").mockImplementation(async (name, args) => {
      const r = await rpc(name, args);
      if (name === "acquire_lock_writer" && args?.p_holder_label === "Invoice waive" && r.data === false) waiting();
      return r;
    });
    vi.mocked(clearUserCode).mockImplementation((slot) => clearSlotSafely(slot, async () => {
      // Started once, from the sweep's clear of this member's own slot.
      if (slot === (input.memberId === 9 ? 13 : 12) && !waive) {
        waive = separately(() => waiveInvoice(db as never, { ...input, actor: 1, reason: "forgiven" }));
        await Promise.race([waive, blocked]);
      }
      return [{ entity: "lock.front_door_lock", ok: true }];
    }, ["lock.front_door_lock"]));
    const swept = await (await cron(pastDueSweep)).json();
    return { swept, result: await waive! };
  }

  it("card: the door comes back", async () => {
    const { swept, result } = await waiveDuringSweep({ memberId: 9, rail: "stripe", invoiceId: "in_cleo" });
    expect(await door(9)).toMatchObject({ member_type: "hot_desk", pin_code_slot: expect.any(Number) });
    expect(result).toMatchObject({ outcome: "voided", pastDueCleared: true, doorRestored: true, warnings: [] });
    expect(await one("select past_due_since, access_disabled_at from subscriptions where id = 70")).toEqual({ past_due_since: null, access_disabled_at: null });
    expect(swept).toMatchObject({ swept: 2, failed: 0 });
    expect((await waivedRows())[0].payload).toMatchObject({ access_was_disabled: true, door_restored: true });
  });

  it("USDC: the door comes back", async () => {
    const { swept, result } = await waiveDuringSweep({ memberId: 7, rail: "onchain", invoiceId: 801 });
    expect(await door(7)).toMatchObject({ member_type: "cold_desk", pin_code_slot: expect.any(Number) });
    expect(result).toMatchObject({ outcome: "voided", pastDueCleared: true, doorRestored: true, warnings: [] });
    expect(await one("select status, past_due_since, access_disabled_at from subscriptions where id = 50")).toEqual({ status: "active", past_due_since: null, access_disabled_at: null });
    expect(swept).toMatchObject({ swept: 2, failed: 0 });
  });

  it("with the door-code writer busy throughout, nothing is waived and the admin is told to try again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      await db.exec(`select acquire_lock_writer('${WRITER}', 'Long PIN sync');`);
      for (const [memberId, body] of [[9, { rail: "stripe", invoice_id: "in_cleo" }], [7, { rail: "onchain", invoice_id: 801 }]] as const) {
        const pending = post(memberId, { ...body, reason: "forgiven" });
        await vi.advanceTimersByTimeAsync(11_000);
        const res = await pending;
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ error: LOCK_WRITER_BUSY_MESSAGE });
      }
      expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled();
      expect(await one("select status from onchain_invoices where id = 801")).toEqual({ status: "open" });
      expect(await waivedRows()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a waive that finished is reported as done even when giving the door-code writer back fails", async () => {
    const rpc = db.rpc.bind(db);
    vi.spyOn(db, "rpc").mockImplementation(async (name, args) =>
      name === "release_lock_writer" ? { data: null, error: { message: "network down" } } : rpc(name, args));
    const res = await post(9, { rail: "stripe", invoice_id: "in_cleo", reason: "forgiven" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ outcome: "voided", pastDueCleared: true });
  });

  it("a refusal keeps its own answer when giving the writer back fails too", async () => {
    const rpc = db.rpc.bind(db);
    vi.spyOn(db, "rpc").mockImplementation(async (name, args) =>
      name === "release_lock_writer" ? { data: null, error: { message: "network down" } } : rpc(name, args));
    await db.sql("update onchain_invoices set status = 'submitted' where id = 801");
    const res = await post(7, { rail: "onchain", invoice_id: 801, reason: "forgiven" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/on its way/);
  });

  it.each([[9, "stripe", "in_cleo", 13, "hot_desk"], [7, "onchain", 801, 12, "cold_desk"]] as const)(
    "member %i: a slot the locks never confirmed clearing isn't called a working code", async (memberId, rail, invoiceId, slot, desk) => {
      vi.mocked(clearUserCode).mockImplementation((n) => clearSlotSafely(n, async () => { throw new Error("All locks failed"); }, ["lock.front_door_lock"]));
      await cron(pastDueSweep);
      const r = await waiveInvoice(db as never, { memberId, rail, invoiceId, actor: 1, reason: "forgiven" });
      expect(await door(memberId)).toEqual({ member_type: desk, pin_code_slot: slot });
      expect(r).toMatchObject({ outcome: "voided", doorRestored: false, warnings: [expect.stringContaining(`slot ${slot} is quarantined`)] });
    });
});
