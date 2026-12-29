import { withLockWriter } from "@regenhub/shared";
import type { MemberType } from "@/lib/supabase/types";
import { isBilled } from "@/lib/membershipRevenue";
import { getPlan, isDeskPlan } from "@/lib/plans";
import { createServiceClient } from "@/lib/supabase/admin";
import {
  allocateSlotWithRetry,
  clearUserCode,
  formatLockStatus,
  generateRandomCode,
  MEMBER_SLOT_MAX,
  MEMBER_SLOT_MIN,
  setUserCode,
} from "@regenhub/shared";

type ServiceClient = ReturnType<typeof createServiceClient>;

export const BILLING_GRACE_DAYS = 7;

export type ActivationResult = {
  autoAllocatedSlot: number | null;
  autoAllocationFailure: string | null;
};

/**
 * Apply the physical/member access portion of an active subscription.
 *
 * Billing adapters own their financial rows and notifications. This helper
 * owns the shared member tier + permanent PIN behavior so Stripe and on-chain
 * payments cannot drift.
 */
async function activateMembershipAccessImpl(
  admin: ServiceClient,
  args: {
    memberId: number;
    currentPinSlot: number | null;
    grantsMemberType: MemberType | null;
  },
): Promise<ActivationResult> {
  // Admin disable is independent of payment state; billing never clears it.
  const { data: member, error: memberError } = await admin
    .from("members")
    .select("disabled, pin_code_slot")
    .eq("id", args.memberId)
    .single();
  if (memberError) throw memberError;
  if (!member) throw new Error("Membership member not found");
  if (member.disabled) return { autoAllocatedSlot: null, autoAllocationFailure: null };

  // A live subsidized desk decides the member type: a paid plan landing beside it (a checkout link sent before the
  // subsidy) must not move them off the desk the hub gives them. An admin sorts out which one stays.
  const subsidy = args.grantsMemberType ? await liveSubsidizedDesk(admin, args.memberId) : null;
  const grantsMemberType = subsidy ? getPlan(subsidy.planKey)?.grantsMemberType ?? args.grantsMemberType : args.grantsMemberType;

  if (grantsMemberType) {
    const { data: updated, error } = await admin
      .from("members")
      .update({ member_type: grantsMemberType })
      .eq("id", args.memberId)
      .eq("disabled", false)
      .select("id")
      .maybeSingle();
    if (error) throw error;
    if (!updated) return { autoAllocatedSlot: null, autoAllocationFailure: null };
  }

  const needsSlot =
    (grantsMemberType === "cold_desk" || grantsMemberType === "hot_desk") &&
    !member.pin_code_slot;
  if (!needsSlot) {
    return { autoAllocatedSlot: null, autoAllocationFailure: null };
  }

  const code = generateRandomCode();
  const allocation = await allocateSlotWithRetry<{ id: number; pin_code_slot: number }>({
    min: MEMBER_SLOT_MIN,
    max: MEMBER_SLOT_MAX,
    getUsedSlots: async () => {
      const { data } = await admin
        .from("members")
        .select("pin_code_slot")
        .not("pin_code_slot", "is", null);
      return new Set((data ?? []).map((row) => row.pin_code_slot as number));
    },
    tryInsert: (slot) =>
      admin
        .from("members")
        .update({ pin_code_slot: slot, pin_code: code })
        .eq("id", args.memberId)
        .eq("disabled", false)
        .select("id, pin_code_slot")
        .single(),
  });

  if (!allocation.ok) {
    console.error("[MembershipLifecycle] Permanent PIN allocation failed:", allocation.error);
    return {
      autoAllocatedSlot: null,
      autoAllocationFailure: allocation.exhausted
        ? "no slots available (1-100 exhausted)"
        : `allocation error: ${allocation.error}`,
    };
  }

  try {
    const lockResults = await setUserCode(allocation.slot, code);
    const lockStatus = formatLockStatus(lockResults);
    return {
      autoAllocatedSlot: allocation.slot,
      autoAllocationFailure: /didn't respond|may not/i.test(lockStatus)
        ? `lock push partial: ${lockStatus}`
        : null,
    };
  } catch (error) {
    console.error("[MembershipLifecycle] Permanent PIN push failed:", error);
    return {
      autoAllocatedSlot: allocation.slot,
      autoAllocationFailure: "lock push failed — needs Lock Sync",
    };
  }
}

export type DowngradeResult = {
  revokedSlot: number | null;
  lockStatus: string | null;
  lockRevokeFailed: boolean;
  /** The slot whose clear wasn't confirmed, read under the PIN writer: the one to clear by hand. */
  failedSlot?: number;
  memberUpdateError: unknown | null;
  /** Set when nothing was downgraded because a live subsidized desk membership holds the desk (migration 083). */
  keptBySubsidy?: { subscriptionId: number; planKey: string } | null;
  /** Set by a caller that left the access alone because another paid membership holds a desk (otherPaidMemberships). */
  keptByPaidDesk?: { planKey: string; memberType: string } | null;
};

/**
 * The member's live subsidized desk membership, if any (T-1416). The hub pays it, so a paid membership ending (a
 * card deleted after the move to a subsidy, a past-due sweep, an admin cancel) must not take the desk or its door
 * code with it. Only the subsidized rail keeps a desk this way; ending the subsidy itself marks its row canceled
 * first, so it never keeps itself.
 */
export async function liveSubsidizedDesk(admin: ServiceClient, memberId: number) {
  const { data, error } = await admin.from("subscriptions")
    .select("id, plan_key, created_at")
    .eq("member_id", memberId)
    .eq("payment_rail", "subsidized")
    .eq("status", "active");
  if (error) throw error;
  const row = ((data ?? []) as { id: number; plan_key: string; created_at: string }[]).find((s) => isDeskPlan(s.plan_key));
  return row ? { subscriptionId: row.id, planKey: row.plan_key, createdAt: row.created_at } : null;
}

/**
 * The past-due sweep has ended this membership's access for the lapse it is in now (it stamps the row even when another
 * membership keeps the desk). Paying or waiving makes the row active or stops its clock (a waived card row stays
 * past_due), so a stamp from before the clock started, or left behind by a failed clear, doesn't count.
 */
export const doorTaken = (s: { status: string; past_due_since: string | null; access_disabled_at: string | null }) =>
  s.status === "past_due" && !!s.past_due_since && !!s.access_disabled_at
  && Date.parse(s.access_disabled_at) >= Date.parse(s.past_due_since);

/**
 * How long after a membership ends a retry may still finish its door step. Later than this, a member on that desk is
 * taken to have been given it by hand.
 */
export const END_RETRY_MS = 60 * 60 * 1000;

/**
 * What else the member pays for when one of their memberships ends or lapses: `desk` is the desk plan another one still
 * holds (that desk and door code must stay), `plan` any other plan that goes on. A row in its past-due grace week counts;
 * one the sweep has taken or an admin is cancelling now doesn't. Subsidized desks aren't here: downgradeMembershipAccess
 * checks those itself. Ask under the door-code writer, in the same hold as the downgrade.
 */
export async function otherPaidMemberships(admin: ServiceClient, memberId: number, exceptSubscriptionId: number): Promise<{ desk: string | null; plan: string | null }> {
  const { data, error } = await admin
    .from("subscriptions")
    .select("plan_key, status, past_due_since, access_disabled_at, pending_plan_from, admin_cancel_mode")
    .eq("member_id", memberId)
    .neq("id", exceptSubscriptionId)
    .neq("payment_rail", "subsidized");
  if (error) throw new Error(`Other memberships lookup failed: ${error.message}`, { cause: error });
  const live = data.filter((s) => isBilled(s.status) && !doorTaken(s) && s.admin_cancel_mode !== "now");
  // A crypto desk → daily switch names the daily plan at once; the desk is theirs until it lands (pending_plan_from).
  const desk = live.flatMap((s) => [s.plan_key, s.pending_plan_from]).find((key) => key && isDeskPlan(key)) ?? null;
  return { desk, plan: live[0]?.plan_key ?? null };
}

/**
 * Whether the member's type came from this paid membership, or from another one that ended, or that the past-due
 * sweep took, while this one ran (two different desks: the first to go left the type alone because this one held a desk). Otherwise it was set by hand.
 */
export async function typeFromPaidMembership(admin: ServiceClient, memberType: string, ended: { id: number; member_id: number; plan_key: string; created_at: string }): Promise<boolean> {
  if (getPlan(ended.plan_key)?.grantsMemberType === memberType) return true;
  const { data, error } = await admin
    .from("subscriptions")
    .select("plan_key, status, canceled_at, past_due_since, access_disabled_at")
    .eq("member_id", ended.member_id)
    .neq("id", ended.id)
    .neq("payment_rail", "subsidized");
  if (error) throw new Error(`Ended memberships lookup failed: ${error.message}`, { cause: error });
  return data.some((s) => getPlan(s.plan_key)?.grantsMemberType === memberType
    && (doorTaken(s) || (!!s.canceled_at && Date.parse(s.canceled_at) >= Date.parse(ended.created_at))));
}

/** Downgrade a lapsed/canceled membership and revoke its permanent door PIN. */
async function downgradeMembershipAccessImpl(
  admin: ServiceClient,
  args: {
    memberId: number;
    currentPinSlot: number | null;
    revokePermanentPin: boolean;
  },
): Promise<DowngradeResult> {
  const keptBySubsidy = await liveSubsidizedDesk(admin, args.memberId);
  if (keptBySubsidy) {
    return { revokedSlot: null, lockStatus: null, lockRevokeFailed: false, memberUpdateError: null, keptBySubsidy };
  }
  const { data: current, error: readError } = await admin.from("members")
    .select("pin_code_slot").eq("id", args.memberId).single();
  if (readError) throw readError;
  const revokedSlot = args.revokePermanentPin ? current?.pin_code_slot ?? null : null;
  let lockStatus: string | null = null;
  let lockRevokeFailed = false;

  if (revokedSlot) {
    try {
      lockStatus = formatLockStatus(await clearUserCode(revokedSlot));
    } catch (error) {
      console.error(`[MembershipLifecycle] Permanent PIN revoke failed for slot ${revokedSlot}:`, error);
      lockRevokeFailed = true;
    }
  }

  const memberUpdate: {
    member_type: "day_pass";
    pin_code_slot?: null;
    pin_code?: null;
  } = { member_type: "day_pass" };
  if (revokedSlot && !lockRevokeFailed) {
    memberUpdate.pin_code_slot = null;
    memberUpdate.pin_code = null;
  }

  const { error: memberUpdateError } = await admin
    .from("members")
    .update(memberUpdate)
    .eq("id", args.memberId);

  return { revokedSlot: lockRevokeFailed ? null : revokedSlot, lockStatus, lockRevokeFailed, memberUpdateError, ...(revokedSlot && lockRevokeFailed ? { failedSlot: revokedSlot } : {}) };
}

export async function activateMembershipAccess(...args: Parameters<typeof activateMembershipAccessImpl>) {
  return withLockWriter(args[0], () => activateMembershipAccessImpl(...args));
}

export async function downgradeMembershipAccess(...args: Parameters<typeof downgradeMembershipAccessImpl>) {
  return withLockWriter(args[0], () => downgradeMembershipAccessImpl(...args));
}
