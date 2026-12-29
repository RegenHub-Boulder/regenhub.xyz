import { createServiceClient } from "@/lib/supabase/admin";

type ServiceClient = ReturnType<typeof createServiceClient>;

/**
 * Standardized actions. Free-text, but using a constant per action keeps the
 * usage consistent across the codebase and makes it easy to filter / count.
 *
 * Naming convention: past-tense verb describing what HAPPENED to the target.
 */
export const AuditAction = {
  // Member-state changes
  MEMBERSHIP_APPROVED:    "membership_approved",
  MEMBERSHIP_REVOKED:     "membership_revoked",
  /** Desk access on/off (the member page; a co-op member, canApproveOnSite). Older rows say full_access_approved/_revoked. */
  DESK_ACCESS_ON:         "desk_access_on",
  DESK_ACCESS_OFF:        "desk_access_off",
  /** The member asked about a desk from the portal. */
  DESK_ASKED:             "desk_asked",
  MEMBER_DISABLED:        "member_disabled",
  MEMBER_DELETED:         "member_deleted",
  MEMBER_AUTH_RELINKED:   "member_auth_relinked",
  // Balance/credit changes
  PASSES_GRANTED:         "passes_granted",
  PASSES_ADJUSTED:        "passes_adjusted",
  CREDIT_APPLIED:         "credit_applied",
  // Lock / access
  CODE_REVOKED:           "code_revoked",
  LOCK_SYNCED:            "lock_synced",
  // Stripe
  CHECKOUT_LINK_GENERATED: "checkout_link_generated",
  SUBSCRIPTION_CANCELED_BY_ADMIN: "subscription_canceled_by_admin",
  ONCHAIN_SUBSCRIPTION_CHANGED: "onchain_subscription_changed",
  ONCHAIN_SUBSCRIPTION_CREATED: "onchain_subscription_created",
  /** A card plan changed now, in place on the same subscription (lib/planSwitch.ts changeCardPlanNow); payload
   *  { subscription_id, from, to }. The scoreboard reads it for "day plan → desk" (Stripe keeps one row). */
  CARD_PLAN_CHANGED: "card_plan_changed",
  /** An admin set a card membership's plan or monthly rate on the member page (lib/membershipAdjust.ts, T-1416);
   *  payload { subscription_id, from_plan, to_plan, from_cents, to_cents, discount_cents?, note? }. */
  MEMBERSHIP_RATE_CHANGED: "membership_rate_changed",
  /** An admin waived (voided) one open invoice without ending the membership (lib/invoiceWaive.ts, T-1513); payload
   *  { rail, invoice_id, subscription_id, amount_cents, reason, period_advanced, past_due_cleared, other_overdue,
   *  access_was_disabled, door_restored }. USDC rows are written by migration 085's waive_onchain_invoice. */
  INVOICE_WAIVED: "invoice_waived",
  /** A card waive is about to ask Stripe to void (lib/invoiceWaive.ts); without an invoice_waived after it, waiving again finishes it. */
  INVOICE_WAIVE_STARTED: "invoice_waive_started",
  // Subsidized ($0) memberships (migration 083) — written by the SQL functions themselves, in the same transaction
  // as the change: subsidized_membership_set / _ended / _undone.
  SUBSIDIZED_MEMBERSHIP_SET: "subsidized_membership_set",
  SUBSIDIZED_MEMBERSHIP_ENDED: "subsidized_membership_ended",
  SUBSIDIZED_MEMBERSHIP_UNDONE: "subsidized_membership_undone",
  // Crypto wallets — written by the SQL functions themselves (migration 058),
  // in the same transaction as the change, actor = the member who signed.
  WALLET_MOVED:           "wallet_moved",
  WALLET_REMOVED:         "wallet_removed",
  /** A member asked to leave a desk for a daily plan at the end of the paid period. */
  PLAN_SWITCH_SCHEDULED:  "plan_switch_scheduled",
  /** A pending desk → daily switch was dropped (by the member, or by an admin cancel). */
  PLAN_SWITCH_CANCELED:   "plan_switch_canceled",
  /** The desk period ended and the daily plan took over; payload has the door outcome. */
  PLAN_SWITCH_COMPLETED:  "plan_switch_completed",
  // Referrals (migration 079): an admin recorded one by hand; reassign_referral writes "referral_reassigned" itself.
  REFERRAL_ATTRIBUTED:    "referral_attributed",
  REFERRAL_REASSIGNED:    "referral_reassigned",
  // Comms
  EMAIL_SENT:             "email_sent",
  /** An admin sent a past-due member a payment reminder; payload { subscription_id, rail, sent, error? }. */
  PAYMENT_REMINDER_SENT:  "payment_reminder_sent",
  BATCH_EMAIL_SENT:       "batch_email_sent",
  // Free-day
  FREE_DAY_APPROVED:      "free_day_approved",
  FREE_DAY_REJECTED:      "free_day_rejected",
  /** An approved free day unused for FREE_DAY_LAPSE_DAYS (lib/freeDayClaim.ts lapseFreeDays). */
  FREE_DAY_LAPSED:        "free_day_lapsed",
  // Application
  APPLICATION_APPROVED:   "application_approved",
  APPLICATION_REJECTED:   "application_rejected",
  // Coupon
  COUPON_CREATED:         "coupon_created",
  COUPON_DEACTIVATED:     "coupon_deactivated",
  COUPON_DELETED:         "coupon_deleted",
  // On-chain payments
  /** A member reported a transaction for an invoice already voided (unverified): check it on chain, refund by hand. */
  ONCHAIN_PAYMENT_AFTER_VOID: "onchain_payment_after_void",
  /** A day pass bought with USDC was credited. Written by credit_onchain_invoice (migration 063), with the credit. */
  ONCHAIN_DAY_PASS_PURCHASED: "onchain_day_pass_purchased",
  /** A transfer for a USDC day pass didn't match it (amount, sender): not credited; check on chain, refund by hand. */
  ONCHAIN_PASS_PAYMENT_EXCEPTION: "onchain_pass_payment_exception",
  // MCP
  /** A write tool of the RegenHub MCP (lib/mcp/billingTools.ts): written before it acts, outcome filled in after. */
  MCP_BILLING_WRITE: "mcp_billing_write",
  // Scoreboard
  /** "Done", "Not now" or reopen on a recommended action (/admin, Today); target_id is the action id, payload has
   *  { state, fingerprint }. lib/scoreboardData.ts reads the latest per action. */
  SCOREBOARD_ACTION_MARKED: "scoreboard_action_marked",
  // Portal preview
  /** An admin opened one real member's portal read-only (lib/viewAs.ts); target_id is the member. Written before it shows. */
  PORTAL_VIEWED_AS: "portal_viewed_as",
  // Steward Shifts (T-664, migration 081)
  /** An admin changed the shift board: payload { op: create | update | archive | seed | approve | end | verify | unverify, ... };
   *  target is the shift, commitment or check-in. */
  STEWARD_SHIFT_CHANGED: "steward_shift_changed",
} as const;

export type AuditAction = (typeof AuditAction)[keyof typeof AuditAction];

interface LogActionInput {
  /** What happened — use one of the AuditAction constants when possible. */
  action: AuditAction | string;
  /** Who did it. null = system / cron. Pass the admin's `members.id`. */
  actorMemberId?: number | null;
  /** What was touched (table + row id). Use snake_case table names. */
  target?: { table: string; id: string | number };
  /** Idempotency key — passing the same key twice returns ok=false the
   *  second time, with reason="already_recorded". Use for batch operations. */
  idempotencyKey?: string;
  /** Free-form context. Keep small — this is for audit, not data storage. */
  payload?: Record<string, unknown>;
}

interface LogActionResult {
  ok: boolean;
  /** If ok=false, why. Currently "already_recorded" or an error message. */
  reason?: string;
}

/**
 * Write a row to admin_actions. Fire-and-forget by default — callers don't
 * need to await unless they care about the idempotency result. Errors are
 * logged but don't throw, because audit-log failure must not block the
 * actual admin action it's auditing.
 *
 * The optional `admin` arg lets a caller reuse a service client they already
 * have rather than creating a new one — usually the admin client is already
 * being used in the calling route.
 */
export async function logAction(
  input: LogActionInput,
  admin?: ServiceClient,
): Promise<LogActionResult> {
  const client = admin ?? createServiceClient();
  try {
    const { error } = await client.from("admin_actions").insert({
      actor_member_id: input.actorMemberId ?? null,
      action: input.action,
      target_table: input.target?.table ?? null,
      target_id: input.target?.id != null ? String(input.target.id) : null,
      idempotency_key: input.idempotencyKey ?? null,
      payload: input.payload ?? {},
    });
    if (error) {
      // 23505 = unique violation → idempotency hit, this is by design.
      if ((error as { code?: string }).code === "23505") {
        return { ok: false, reason: "already_recorded" };
      }
      console.error("[auditLog] insert error:", error);
      return { ok: false, reason: error.message };
    }
    return { ok: true };
  } catch (err) {
    console.error("[auditLog] unexpected error:", err);
    return { ok: false, reason: err instanceof Error ? err.message : "unknown" };
  }
}

/**
 * Give back a system job's idempotency key when what it claimed definitely didn't happen (an email the provider
 * refused), so a later run can try again. Never for something that may have happened.
 */
export async function releaseAction(idempotencyKey: string, admin: ServiceClient): Promise<void> {
  const { error } = await admin.from("admin_actions").delete().eq("idempotency_key", idempotencyKey).is("actor_member_id", null);
  if (error) console.error(`[auditLog] couldn't release ${idempotencyKey}:`, error.message);
}

/**
 * Find the actor member-id from a Supabase auth user id. Convenience for
 * routes that need to look it up before calling logAction.
 */
export async function actorIdFromAuthUid(
  authUid: string,
  admin: ServiceClient,
): Promise<number | null> {
  const { data } = await admin
    .from("members")
    .select("id")
    .eq("supabase_user_id", authUid)
    .maybeSingle();
  return data?.id ?? null;
}

/**
 * Like actorIdFromAuthUid, for actions that must name their admin: throws if
 * the lookup fails or finds no member, so the caller stops before acting.
 */
export async function requireActorIdFromAuthUid(
  authUid: string,
  admin: ServiceClient,
): Promise<number> {
  const { data, error } = await admin
    .from("members")
    .select("id")
    .eq("supabase_user_id", authUid)
    .maybeSingle();
  if (error) throw new Error(`Actor lookup failed: ${error.message}`);
  if (data?.id == null) throw new Error("No member is linked to this sign-in");
  return data.id;
}
