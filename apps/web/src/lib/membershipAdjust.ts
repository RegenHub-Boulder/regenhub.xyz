/**
 * An admin adjusts a member's membership from the member page (T-1416): a subsidized ($0) desk, ending it, or a
 * card membership's plan and monthly rate. One module for the route (`/api/admin/members/[id]/membership`) and the
 * new-member form (`POST /api/admin/members` with `subsidy`).
 *
 * A subsidy is a row on the one subscriptions ledger (migration 083, payment_rail 'subsidized', $0, a reason, an
 * optional review date). Moving a paying member onto it:
 *   1. writes the subsidy first (set_subsidized_membership: row, approval + desk access, audit, one transaction), so
 *      from that moment `downgradeMembershipAccess` keeps their desk and door code (membershipLifecycle
 *      liveSubsidizedDesk) whatever ends the paid row, the Stripe deletion webhook included;
 *   2. ends every paid live row through the admin cancel (lib/membershipCancel.ts, "now", open invoices voided): its
 *      operation row, audit and billing-cron recovery, no new Stripe path. They aren't charged again; nothing is
 *      refunded;
 *   3. if a provider refused (Stripe said no, the paid row is still live and nothing is left to finish), the subsidy is
 *      taken back (undo_subsidized_membership, audited) and nothing changed. If Stripe didn't answer, the cancel is
 *      saved and the billing cron finishes it: the subsidy stays and the admin is told, never silently two rails;
 *   4. makes sure of the member type and a permanent door code (activateMembershipAccess).
 *
 * Only desks are subsidized (SUBSIDY_PLAN_KEYS): their access comes from the member type and door code, which need no
 * billing. A day plan's monthly passes are credited per paid invoice, and a hub friend is already free (a member type,
 * no subscription).
 */
import type Stripe from "stripe";
import { withLockWriter } from "@regenhub/shared";
import type { createServiceClient } from "@/lib/supabase/admin";
import type { DiscountDuration, PaymentRail } from "@/lib/supabase/types";
import { getPlan, isDeskPlan, planLabel } from "@/lib/plans";
import { getStripe } from "@/lib/stripe";
import { resolvePlanProduct } from "@/lib/planSwitch";
import { cancelMembership, CancelMembershipError, type CancelMembershipResult } from "@/lib/membershipCancel";
import { activateMembershipAccess, downgradeMembershipAccess } from "@/lib/membershipLifecycle";
import { LIVE_SUBSCRIPTION_STATUSES, isLiveSubscription } from "@/lib/subscriptionStatus";
import { logAction, AuditAction } from "@/lib/auditLog";
import { isBilled } from "@/lib/membershipRevenue";
import { isIsoDate, isSubsidyPlan, REASON_MAX, type SubsidyPlanKey } from "@/lib/membershipAdjustPlans";
export { isIsoDate, isSubsidyPlan, REASON_MAX, SUBSIDY_PLAN_KEYS, type SubsidyPlanKey } from "@/lib/membershipAdjustPlans";

type ServiceClient = ReturnType<typeof createServiceClient>;

/** $10,000/mo: a typo guard, not a policy. */
export const MONTHLY_MAX_CENTS = 1_000_000;
export const NOT_MIGRATED = "Subsidized memberships start once migration 083 runs.";

export class MembershipAdjustError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "MembershipAdjustError";
  }
}

export type Adjustment =
  | { action: "subsidize"; planKey: SubsidyPlanKey; reason: string; reviewOn: string | null }
  | { action: "end_subsidy"; reason: string | null }
  | {
    action: "set_rate";
    planKey: string;
    monthlyCents: number;
    discountCents: number | null;
    discountDuration: DiscountDuration | null;
    discountMonths: number | null;
    note: string | null;
  };

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const isWholeCents = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

/**
 * Pure: the request body as one adjustment, or the reason in words. `set_rate` at $0 is a subsidy (its note is the
 * reason). Money is whole cents; a negative or fractional amount is refused, never rounded.
 */
export function parseAdjustment(body: unknown): { ok: true; adjustment: Adjustment } | { ok: false; error: string } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  let action = b.action;
  if (action === "set_rate" && b.monthly_cents === 0) action = "subsidize";

  if (action === "subsidize") {
    if (!isSubsidyPlan(b.plan_key)) return { ok: false, error: "A subsidy is for a Cold Desk or a Hot Desk." };
    const reason = text(b.reason) || text(b.note);
    if (reason.length < 3) return { ok: false, error: "Say why the hub pays for it (a few words)." };
    if (reason.length > REASON_MAX) return { ok: false, error: `Keep the reason under ${REASON_MAX} characters.` };
    const review = text(b.review_on);
    if (review && !isIsoDate(review)) return { ok: false, error: "The review date should be a date (YYYY-MM-DD)." };
    return { ok: true, adjustment: { action: "subsidize", planKey: b.plan_key, reason, reviewOn: review || null } };
  }

  if (action === "end_subsidy") {
    const reason = text(b.reason);
    if (reason.length > REASON_MAX) return { ok: false, error: `Keep the reason under ${REASON_MAX} characters.` };
    return { ok: true, adjustment: { action: "end_subsidy", reason: reason || null } };
  }

  if (action === "set_rate") {
    const plan = typeof b.plan_key === "string" ? getPlan(b.plan_key) : null;
    if (!plan) return { ok: false, error: "Pick a plan." };
    if (!isWholeCents(b.monthly_cents) || b.monthly_cents < 100 || b.monthly_cents > MONTHLY_MAX_CENTS) {
      return { ok: false, error: "A monthly rate in whole cents, $1 or more (or $0 for a subsidy)." };
    }
    const note = text(b.note);
    if (note.length > REASON_MAX) return { ok: false, error: `Keep the note under ${REASON_MAX} characters.` };
    let discountCents: number | null = null;
    let discountDuration: DiscountDuration | null = null;
    let discountMonths: number | null = null;
    if (b.discount_cents != null && b.discount_cents !== 0) {
      if (!isWholeCents(b.discount_cents) || b.discount_cents < 0 || b.discount_cents >= b.monthly_cents) {
        return { ok: false, error: "A discount in whole cents, less than the monthly rate." };
      }
      discountCents = b.discount_cents;
      discountDuration = b.discount_duration === "repeating" ? "repeating" : "forever";
      if (discountDuration === "repeating") {
        if (!isWholeCents(b.discount_months) || b.discount_months < 1 || b.discount_months > 36) {
          return { ok: false, error: "How many months does the discount last (1–36)?" };
        }
        discountMonths = b.discount_months;
      }
    }
    // Below the plan's price, or with a discount: say why, for whoever reads the audit later.
    if ((discountCents || b.monthly_cents < plan.defaultMonthlyCents) && note.length < 3) {
      return { ok: false, error: "Add a note saying why it's below the plan's price." };
    }
    return {
      ok: true,
      adjustment: { action: "set_rate", planKey: b.plan_key as string, monthlyCents: b.monthly_cents, discountCents, discountDuration, discountMonths, note: note || null },
    };
  }
  return { ok: false, error: "Unknown action: subsidize, end_subsidy or set_rate." };
}

type LiveRow = {
  id: number;
  payment_rail: PaymentRail;
  plan_key: string;
  status: string;
  monthly_cents: number;
  stripe_subscription_id: string | null;
  admin_cancel_mode: string | null;
  pending_plan_key: string | null;
  discount_cents: number | null;
  past_due_since: string | null;
  access_disabled_at: string | null;
  updated_at?: string | null;
};
const LIVE_COLUMNS = "id, payment_rail, plan_key, status, monthly_cents, stripe_subscription_id, admin_cancel_mode, pending_plan_key, discount_cents, past_due_since, access_disabled_at, updated_at";

export async function liveSubscriptions(admin: ServiceClient, memberId: number): Promise<LiveRow[]> {
  const { data, error } = await admin.from("subscriptions").select(LIVE_COLUMNS)
    .eq("member_id", memberId).in("status", [...LIVE_SUBSCRIPTION_STATUSES]).order("created_at", { ascending: false });
  if (error) throw error;
  return (data ?? []) as LiveRow[];
}

export const SUBSIDIZED_CHECKOUT = "This member is subsidized. End the subsidy from Adjust membership before sending a payment link.";

/**
 * A payment link while a subsidy runs would start a second, paid membership beside it. The refusal's words, else null
 * (also null before migration 083: there are no subsidies then).
 */
export async function subsidyBlocksCheckout(admin: ServiceClient, memberId: number): Promise<string | null> {
  const { data, error } = await admin.from("subscriptions").select("id").eq("member_id", memberId)
    .eq("payment_rail", "subsidized").eq("status", "active").limit(1).maybeSingle();
  if (error && !missingMigration(error)) throw error;
  return data ? SUBSIDIZED_CHECKOUT : null;
}

/** Whether the change touches a desk, so needs a co-op member (lib/approval.ts canApproveOnSite), as desk access does. */
export function touchesDesk(adjustment: Adjustment, live: readonly Pick<LiveRow, "payment_rail" | "plan_key">[]): boolean {
  if (adjustment.action !== "set_rate") return true; // every subsidy is a desk
  const card = live.find((s) => s.payment_rail === "stripe");
  return isDeskPlan(adjustment.planKey) || (!!card && isDeskPlan(card.plan_key));
}

const missingMigration = (e: { code?: string } | null | undefined) => !!e && ["42883", "PGRST202", "42703", "PGRST204"].includes(e.code ?? "");

async function readMember(admin: ServiceClient, memberId: number) {
  const { data, error } = await admin.from("members").select("id, name, disabled, pin_code_slot, member_type").eq("id", memberId).maybeSingle();
  if (error) throw error;
  if (!data) throw new MembershipAdjustError("Member not found", 404);
  return data as { id: number; name: string; disabled: boolean; pin_code_slot: number | null; member_type: string };
}

export interface SubsidizeResult {
  outcome: "started" | "changed";
  subscriptionId: number;
  planKey: SubsidyPlanKey;
  /** The paid memberships this ended (admin cancel, now). */
  ended: Pick<CancelMembershipResult, "subscriptionId" | "rail" | "outcome">[];
  /** The member's door code slot after this, and whether this call gave it. */
  door: { slot: number | null; allocated: boolean; failure: string | null };
  warnings: string[];
}

/**
 * Start or change a member's subsidized desk; end their paid membership if they have one. See the module comment
 * for the order and what happens when a provider refuses.
 */
export async function subsidizeMembership(
  admin: ServiceClient,
  input: { memberId: number; planKey: SubsidyPlanKey; reason: string; reviewOn: string | null; actorMemberId: number },
): Promise<SubsidizeResult> {
  const member = await readMember(admin, input.memberId);
  if (member.disabled) throw new MembershipAdjustError("This member is disabled: enable them first.", 409);
  const paid = (await liveSubscriptions(admin, input.memberId)).filter((s) => s.payment_rail !== "subsidized");

  const { data, error } = await admin.rpc("set_subsidized_membership", {
    p_member_id: input.memberId, p_plan_key: input.planKey, p_reason: input.reason, p_review_on: input.reviewOn,
    p_actor: input.actorMemberId, p_desk: true,
  });
  if (missingMigration(error)) throw new MembershipAdjustError(NOT_MIGRATED, 503);
  if (error?.code === "23505") throw new MembershipAdjustError("Someone else just set this member's subsidy. Reload and check.", 409);
  if (error) throw error;
  const set = data as { subscription_id: number; outcome: "started" | "changed"; previous?: Record<string, unknown> };
  const warnings: string[] = [];
  const ended: SubsidizeResult["ended"] = [];

  for (const row of paid) {
    try {
      const result = await cancelMembership(admin, {
        memberId: input.memberId, subscriptionId: row.id, actorMemberId: input.actorMemberId, mode: "now",
        reason: `Moved to a subsidized ${planLabel(input.planKey)}: ${input.reason}`.slice(0, 500), voidOpenInvoices: true,
      });
      ended.push({ subscriptionId: result.subscriptionId, rail: result.rail, outcome: result.outcome });
      warnings.push(...result.warnings);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "unknown error";
      if (ended.length === 0 && set.outcome === "started" && await refusedOutright(admin, row.id)) {
        const { error: undoError } = await admin.rpc("undo_subsidized_membership", {
          p_subscription_id: set.subscription_id, p_actor: input.actorMemberId, p_why: `Ending the ${railWords(row.payment_rail)} membership failed: ${message}`.slice(0, 500),
          p_previous: set.previous ?? null,
        });
        if (undoError) {
          console.error("[MembershipAdjust] Taking back the subsidy failed:", undoError);
          throw new MembershipAdjustError(
            `Ending their ${railWords(row.payment_rail)} membership failed (${message}), and taking the new subsidy back failed too. They now hold both: end the subsidy from this page.`,
            500,
          );
        }
        throw new MembershipAdjustError(`Ending their ${railWords(row.payment_rail)} membership failed (${message}). Nothing changed: they stay on their paid plan.`,
          cause instanceof CancelMembershipError ? cause.status : 502);
      }
      // Saved and still finishing (Stripe didn't answer): the billing cron ends it. The subsidy stays and keeps the desk.
      warnings.push(`Their ${railWords(row.payment_rail)} membership isn't confirmed ended yet (${message}). The billing cron finishes it; until then it shows as live beside the subsidy.`);
    }
  }

  const door = await ensureDeskAccess(admin, input.memberId, input.planKey);
  if (door.failure) warnings.push(`Door code: ${door.failure}. Run Lock Sync from Door.`);
  return { outcome: set.outcome, subscriptionId: set.subscription_id, planKey: input.planKey, ended, door, warnings };
}

const railWords = (rail: PaymentRail) => (rail === "onchain" ? "USDC" : rail === "stripe" ? "card" : "subsidized");

/** A cancel that left the paid row live with no operation left to finish: the provider refused, nothing happened. */
async function refusedOutright(admin: ServiceClient, subscriptionId: number): Promise<boolean> {
  const [{ data: sub }, { data: open }] = await Promise.all([
    admin.from("subscriptions").select("status, admin_cancel_mode").eq("id", subscriptionId).maybeSingle(),
    admin.from("admin_cancel_operations").select("id").eq("subscription_id", subscriptionId).is("finished_at", null).limit(1),
  ]);
  return !!sub && isLiveSubscription(sub.status) && !sub.admin_cancel_mode && !(open ?? []).length;
}

/** The member type and a permanent door code for the plan (the shared lifecycle; it allocates and pushes a code). */
async function ensureDeskAccess(admin: ServiceClient, memberId: number, planKey: string) {
  const before = await readMember(admin, memberId);
  const activation = await activateMembershipAccess(admin, {
    memberId, currentPinSlot: before.pin_code_slot, grantsMemberType: getPlan(planKey)?.grantsMemberType ?? null,
  });
  const after = await readMember(admin, memberId);
  return { slot: after.pin_code_slot, allocated: activation.autoAllocatedSlot != null, failure: activation.autoAllocationFailure };
}

/**
 * The past-due sweep has ended this membership's access for the lapse it is in now (it stamps the row even while a
 * subsidy keeps the desk). Paying or waiving makes the row active or stops its clock (a waived card row stays
 * past_due), so a stamp from before the clock started, or left behind by a failed clear, doesn't count.
 */
export const doorTaken = (s: Pick<LiveRow, "status" | "past_due_since" | "access_disabled_at">) =>
  s.status === "past_due" && !!s.past_due_since && !!s.access_disabled_at
  && Date.parse(s.access_disabled_at) >= Date.parse(s.past_due_since);

export interface EndSubsidyResult {
  outcome: "ended" | "already_ended";
  subscriptionId: number;
  /** The desk door code cleared (null: none, or kept by a paid desk membership). */
  door: { revokedSlot: number | null; lockRevokeFailed: boolean; keptByPaidDesk: boolean };
}

/**
 * End the member's subsidy. Their desk and door code go with it, as when any desk membership ends, unless a paid desk
 * membership is live and its door wasn't already taken for non-payment. Approval and desk access stay, so they may
 * pick a paid plan. One door-code writer reservation from the first read, so a payment landing meanwhile is ordered with it.
 */
export async function endSubsidy(admin: ServiceClient, input: EndSubsidyInput): Promise<EndSubsidyResult> {
  return withLockWriter(admin, () => endSubsidyReserved(admin, input), "End subsidy");
}

type EndSubsidyInput = { memberId: number; actorMemberId: number; reason: string | null };

async function endSubsidyReserved(admin: ServiceClient, input: EndSubsidyInput): Promise<EndSubsidyResult> {
  const live = await liveSubscriptions(admin, input.memberId).catch((e) => {
    if (missingMigration(e)) throw new MembershipAdjustError(NOT_MIGRATED, 503);
    throw e;
  });
  const paidDesk = live.find((s) => s.payment_rail !== "subsidized" && isBilled(s.status) && !doorTaken(s) && isDeskPlan(s.plan_key));
  const keptByPaidDesk = !!paidDesk;
  const subsidy = live.find((s) => s.payment_rail === "subsidized");
  if (!subsidy) {
    // A retry after the door step failed: the subsidy ended moments ago and they're still on its desk.
    const unfinished = await subsidyEndedButStillDesk(admin, input.memberId);
    if (unfinished && paidDesk && (await readMember(admin, input.memberId)).member_type !== paidDesk.plan_key) {
      await ensureDeskAccess(admin, input.memberId, paidDesk.plan_key);
      return { outcome: "already_ended", subscriptionId: unfinished, door: { revokedSlot: null, lockRevokeFailed: false, keptByPaidDesk } };
    }
    if (!unfinished || keptByPaidDesk) throw new MembershipAdjustError("This member has no subsidized membership to end.", 404);
    return { outcome: "already_ended", subscriptionId: unfinished, door: await moveOffDesk(admin, input.memberId) };
  }
  if (paidDesk?.access_disabled_at) {
    // An old stamp on the desk they keep: the sweep skips stamped rows, so it would never take this one if they stop paying.
    const { error: stampError } = await admin.from("subscriptions").update({ access_disabled_at: null }).eq("id", paidDesk.id);
    if (stampError) throw stampError;
  }
  const { data, error } = await admin.rpc("end_subsidized_membership", {
    p_subscription_id: subsidy.id, p_actor: input.actorMemberId, p_reason: input.reason,
  });
  if (missingMigration(error)) throw new MembershipAdjustError(NOT_MIGRATED, 503);
  if (error) throw error;
  const outcome = (data as { outcome: EndSubsidyResult["outcome"] }).outcome;
  // While it ran, the subsidy's desk was their member type (membershipLifecycle); from here it's the desk they pay for.
  if (paidDesk && paidDesk.plan_key !== subsidy.plan_key) await ensureDeskAccess(admin, input.memberId, paidDesk.plan_key);
  if (outcome !== "ended" || keptByPaidDesk || !isDeskPlan(subsidy.plan_key)) {
    return { outcome, subscriptionId: subsidy.id, door: { revokedSlot: null, lockRevokeFailed: false, keptByPaidDesk } };
  }
  return { outcome, subscriptionId: subsidy.id, door: await moveOffDesk(admin, input.memberId) };
}

/** How long after a subsidy ends "End subsidy" may still finish its door step (a retry after that step failed). */
const END_RETRY_MS = 60 * 60 * 1000;

/**
 * The subsidy ended in the last hour, it was a desk, nothing live replaced it, and the member is still on a desk type:
 * the door step didn't finish. Its subscription id, else null. Older than an hour, a desk is taken to be given by hand.
 */
async function subsidyEndedButStillDesk(admin: ServiceClient, memberId: number): Promise<number | null> {
  const [{ data: last, error }, { data: member, error: memberError }] = await Promise.all([
    admin.from("subscriptions").select("id, plan_key, canceled_at").eq("member_id", memberId).eq("payment_rail", "subsidized")
      .eq("status", "canceled").order("canceled_at", { ascending: false }).limit(1).maybeSingle(),
    admin.from("members").select("member_type").eq("id", memberId).maybeSingle(),
  ]);
  if (error) {
    if (missingMigration(error)) throw new MembershipAdjustError(NOT_MIGRATED, 503);
    throw error;
  }
  if (memberError) throw memberError;
  const row = last as { id: number; plan_key: string; canceled_at: string | null } | null;
  const type = (member as { member_type?: string } | null)?.member_type ?? "";
  // Still on the subsidy's own desk: a different desk since was given by someone.
  if (!row?.canceled_at || !isDeskPlan(row.plan_key) || type !== row.plan_key) return null;
  return Date.now() - Date.parse(row.canceled_at) <= END_RETRY_MS ? row.id : null;
}

async function moveOffDesk(admin: ServiceClient, memberId: number): Promise<EndSubsidyResult["door"]> {
  const downgrade = await downgradeMembershipAccess(admin, { memberId, currentPinSlot: null, revokePermanentPin: true });
  if (downgrade.memberUpdateError) {
    const { message } = downgrade.memberUpdateError as { message?: string };
    throw new MembershipAdjustError(`The subsidy ended, but moving them off the desk failed (${message ?? "unknown"}). Try again, or change their type by hand.`, 500);
  }
  return { revokedSlot: downgrade.revokedSlot, lockRevokeFailed: downgrade.lockRevokeFailed, keptByPaidDesk: false };
}

export interface RateResult {
  subscriptionId: number;
  fromPlan: string;
  toPlan: string;
  fromCents: number;
  toCents: number;
  warnings: string[];
}

/**
 * Set a live card membership's plan and monthly rate at Stripe, from the next bill (no proration), with an optional
 * "$X off" coupon; then mirror it on the row at once (the Stripe webhook later settles the same values) and audit it.
 * Stripe failing changes nothing here. A desk → day plan move isn't done this way: it would end a desk mid-period
 * (the member's own switch, or Cancel, do that).
 */
export async function setCardRate(
  admin: ServiceClient,
  input: Extract<Adjustment, { action: "set_rate" }> & { memberId: number; actorMemberId: number },
): Promise<RateResult> {
  const member = await readMember(admin, input.memberId);
  if (member.disabled) throw new MembershipAdjustError("This member is disabled: enable them first.", 409);
  const live = await liveSubscriptions(admin, input.memberId);
  const card = live.find((s) => s.payment_rail === "stripe" && s.status !== "incomplete");
  if (!card) {
    if (live.some((s) => s.payment_rail === "onchain")) throw new MembershipAdjustError("They pay in USDC: change the plan with the crypto plan editor.", 409);
    if (live.some((s) => s.payment_rail === "subsidized")) throw new MembershipAdjustError("They're subsidized: change the subsidy, or end it and send a checkout link (Custom price…).", 409);
    throw new MembershipAdjustError("No live card membership: send a checkout link with Custom price… instead.", 404);
  }
  if (card.admin_cancel_mode) throw new MembershipAdjustError("This membership is set to end; there's nothing to change.", 409);
  if (card.pending_plan_key) throw new MembershipAdjustError("They have a switch to a day plan scheduled. Let it land or cancel it first.", 409);
  if (isDeskPlan(card.plan_key) && !isDeskPlan(input.planKey)) {
    throw new MembershipAdjustError("Moving off a desk ends the desk now. Use Cancel membership, or the member's own switch at period end.", 409);
  }
  if (input.planKey === card.plan_key && input.monthlyCents === card.monthly_cents && !input.discountCents) {
    throw new MembershipAdjustError("They're already on that plan and rate. Nothing changed.", 409);
  }
  const plan = getPlan(input.planKey)!;

  const stripe = getStripe();
  let updated: Stripe.Subscription;
  try {
    const current = await stripe.subscriptions.retrieve(card.stripe_subscription_id!);
    const item = current.items.data[0];
    if (!item) throw new Error("The subscription has no items");
    const product = await resolvePlanProduct(stripe, input.planKey, plan);
    const coupon = input.discountCents
      ? await stripe.coupons.create({
        amount_off: input.discountCents,
        currency: "usd",
        duration: input.discountDuration ?? "forever",
        ...(input.discountDuration === "repeating" && input.discountMonths ? { duration_in_months: input.discountMonths } : {}),
        // Only what the key covers, so a retry with the same key always sends the same request.
        name: `$${(input.discountCents / 100).toFixed(2)} off a RegenHub membership`.slice(0, 40),
        metadata: { member_id: String(member.id) },
      }, {
        // A double submit (same row state, same discount) makes one coupon, not two.
        idempotencyKey: `membership-rate-coupon-${card.id}-${card.updated_at ?? ""}-${input.discountCents}-${input.discountDuration ?? "forever"}-${input.discountMonths ?? ""}`,
      })
      : null;
    updated = await stripe.subscriptions.update(card.stripe_subscription_id!, {
      items: [{ id: item.id, price_data: { currency: "usd", product, unit_amount: input.monthlyCents, recurring: { interval: "month" } } }],
      proration_behavior: "none",
      ...(coupon ? { discounts: [{ coupon: coupon.id }] } : {}),
      metadata: {
        ...(current.metadata ?? {}),
        plan_key: input.planKey,
        monthly_cents: String(input.monthlyCents),
        ...(input.note ? { discount_note: input.note.slice(0, 500) } : {}),
        last_change_at: new Date().toISOString(),
      },
    });
  } catch (cause) {
    console.error("[MembershipAdjust] Stripe rate change failed:", cause);
    throw new MembershipAdjustError(`Stripe didn't take the change (${cause instanceof Error ? cause.message : "unknown error"}). Nothing changed.`, 502);
  }

  const warnings: string[] = [];
  // The row now, as the webhook will write it. With an older coupon still on Stripe the net is left for the webhook.
  const keepsOldDiscount = !input.discountCents && (card.discount_cents ?? 0) > 0;
  const { error: mirrorError } = await admin.from("subscriptions").update({
    plan_key: input.planKey,
    monthly_cents: input.monthlyCents,
    net_cents: input.discountCents ? input.monthlyCents - input.discountCents : keepsOldDiscount ? null : input.monthlyCents,
    ...(input.discountCents ? { discount_cents: input.discountCents, discount_duration: input.discountDuration, discount_months: input.discountMonths } : {}),
    ...(input.note ? { discount_note: input.note } : {}),
    stripe_price_id: updated.items.data[0]?.price?.id ?? undefined,
  }).eq("id", card.id);
  if (mirrorError) {
    console.error("[MembershipAdjust] Mirroring the new rate failed:", mirrorError);
    warnings.push("Stripe has the new rate; this page catches up when Stripe's webhook arrives.");
  }
  if (input.planKey !== card.plan_key) {
    const door = await ensureDeskAccess(admin, input.memberId, input.planKey);
    if (door.failure) warnings.push(`Door code: ${door.failure}. Run Lock Sync from Door.`);
  }

  const audit = {
    subscription_id: card.id, from_plan: card.plan_key, to_plan: input.planKey, from_cents: card.monthly_cents, to_cents: input.monthlyCents,
    ...(input.discountCents ? { discount_cents: input.discountCents, discount_duration: input.discountDuration, discount_months: input.discountMonths } : {}),
    ...(input.note ? { note: input.note } : {}),
  };
  await logAction({ action: AuditAction.MEMBERSHIP_RATE_CHANGED, actorMemberId: input.actorMemberId, target: { table: "members", id: input.memberId }, payload: audit }, admin);
  if (input.planKey !== card.plan_key) {
    // The scoreboard's "day plan → desk" reads plan changes made in place from this action.
    await logAction({ action: AuditAction.CARD_PLAN_CHANGED, actorMemberId: input.actorMemberId, target: { table: "subscriptions", id: card.id },
      payload: { subscription_id: card.id, from: card.plan_key, to: input.planKey, source: "admin" } }, admin);
  }
  return { subscriptionId: card.id, fromPlan: card.plan_key, toPlan: input.planKey, fromCents: card.monthly_cents, toCents: input.monthlyCents, warnings };
}
