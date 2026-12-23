import { requireAdmin } from "@/lib/admin";
import { withWebLockWriter } from "@/lib/lockWriter";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { getStripe, isStripeConfigured } from "@/lib/stripe";
import { requireActorIdFromAuthUid } from "@/lib/auditLog";
import { cancelMembership } from "@/lib/membershipCancel";
import { endSubsidy, liveSubscriptions } from "@/lib/membershipAdjust";
import { clearUserCode } from "@regenhub/shared";

interface RevokeBody {
  refund_last_purchase?: boolean;
  reason?: string;
}

type CancelError = { subscription_id: number; rail: string; stripe_subscription_id?: string | null; error: string };

const message = (cause: unknown) => (cause instanceof Error ? cause.message : typeof cause === "object" && cause && "message" in cause ? String((cause as { message: unknown }).message) : "Unknown error");

/**
 * POST /api/admin/members/[id]/revoke
 *
 * Ends a member's access, all of it, in this order:
 * 1. the member row is disabled and loses desk access (checked: a failure here changes nothing else);
 * 2. every live membership ends: card and USDC through the admin cancel (lib/membershipCancel.ts, which voids open
 *    invoices), a subsidy through endSubsidy. Card rows need Stripe; without it they're reported, never skipped silently.
 *    USDC and subsidized rows end whether or not Stripe is configured;
 * 3. the permanent door code is cleared on the locks, then from the row (a lock that doesn't confirm keeps the slot on
 *    the row, quarantined, and says so);
 * 4. every active guest code the member issued is cleared the same way and marked revoked;
 * 5. optionally, the last card purchase is refunded;
 * 6. one admin_actions row (`member_revoked`) records who, why and each outcome.
 */
export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  if (!await requireAdmin()) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { id: idParam } = await ctx.params;
  const memberId = parseInt(idParam, 10);
  if (!memberId) {
    return NextResponse.json({ error: "Invalid member id" }, { status: 400 });
  }

  const body = (await req.json().catch(() => null)) as RevokeBody | null;
  const reason = typeof body?.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 500) : null;
  return withWebLockWriter(async () => {
    const admin = createServiceClient();

    let actorMemberId: number;
    try {
      actorMemberId = await requireActorIdFromAuthUid(user.id, admin);
    } catch (error) {
      console.error("[RevokeMember] Could not resolve the admin:", error);
      return NextResponse.json({ error: "Couldn't confirm which admin you are, so nothing was changed. Try again." }, { status: 500 });
    }

    const { data: member, error: memberErr } = await admin
      .from("members")
      .select("id, name, pin_code_slot")
      .eq("id", memberId)
      .maybeSingle();
    if (memberErr) {
      console.error("[RevokeMember] Member read failed:", memberErr);
      return NextResponse.json({ error: "Couldn't read the member, so nothing was changed. Try again." }, { status: 500 });
    }
    if (!member) {
      return NextResponse.json({ error: "Member not found" }, { status: 404 });
    }

    // Disabled first: from here no billing path grants this member access again (activateMembershipAccess skips them).
    const { error: disableErr } = await admin
      .from("members")
      .update({ disabled: true, desk_access: false })
      .eq("id", memberId);
    if (disableErr) {
      console.error("[RevokeMember] Disabling the member failed:", disableErr);
      return NextResponse.json({ error: "Couldn't disable the member, so nothing was changed. Try again." }, { status: 500 });
    }

    const canceledSubs: { subscription_id: number; rail: string; stripe_subscription_id?: string | null }[] = [];
    const cancelErrors: CancelError[] = [];
    const warnings: string[] = [];
    const why = `Access revoked${reason ? `: ${reason}` : ""}`.slice(0, 500);

    let live: Awaited<ReturnType<typeof liveSubscriptions>> = [];
    try {
      live = await liveSubscriptions(admin, memberId);
    } catch (cause) {
      console.error("[RevokeMember] Reading memberships failed:", cause);
      cancelErrors.push({ subscription_id: 0, rail: "unknown", error: `Couldn't read their memberships: ${message(cause)}` });
    }
    // A subsidy last: ending a paid row first can't then be held by it (it only keeps a desk while it is live).
    for (const sub of [...live].sort((a, b) => Number(a.payment_rail === "subsidized") - Number(b.payment_rail === "subsidized"))) {
      try {
        if (sub.payment_rail === "subsidized") {
          await endSubsidy(admin, { memberId, actorMemberId, reason: why });
        } else if (sub.payment_rail === "stripe" && !isStripeConfigured()) {
          cancelErrors.push({
            subscription_id: sub.id, rail: sub.payment_rail, stripe_subscription_id: sub.stripe_subscription_id,
            error: "Stripe isn't configured here: cancel this card subscription in Stripe by hand.",
          });
          continue;
        } else if (sub.payment_rail === "stripe" && !sub.stripe_subscription_id) {
          cancelErrors.push({
            subscription_id: sub.id, rail: sub.payment_rail, stripe_subscription_id: null,
            error: "This card row has no Stripe subscription (an unfinished checkout): check it in Stripe and cancel it from Billing.",
          });
          continue;
        } else {
          const result = await cancelMembership(admin, {
            memberId, subscriptionId: sub.id, actorMemberId, mode: "now", reason: why, voidOpenInvoices: true,
          });
          warnings.push(...result.warnings);
          // An earlier unfinished period-end cancel is resumed with its own settings: the row stays live until then.
          if (result.outcome !== "canceled" && result.outcome !== "already_canceled") {
            cancelErrors.push({
              subscription_id: sub.id, rail: sub.payment_rail, stripe_subscription_id: sub.stripe_subscription_id,
              error: `An earlier cancel at period end was still finishing, so this membership stays live until ${result.accessEndsAt.slice(0, 10)}. Cancel it now from Billing.`,
            });
            continue;
          }
        }
        canceledSubs.push({ subscription_id: sub.id, rail: sub.payment_rail, stripe_subscription_id: sub.stripe_subscription_id });
      } catch (cause) {
        console.error(`[RevokeMember] Ending subscription ${sub.id} failed:`, cause);
        cancelErrors.push({ subscription_id: sub.id, rail: sub.payment_rail, stripe_subscription_id: sub.stripe_subscription_id, error: message(cause) });
      }
    }

    // The permanent door code. Ending a desk membership above may already have cleared it; read it again.
    let clearedPinSlot: number | null = null;
    const lockWarnings: string[] = [];
    const { data: now, error: slotReadErr } = await admin.from("members").select("pin_code_slot").eq("id", memberId).single();
    if (slotReadErr) {
      lockWarnings.push(`Couldn't read their door code slot (${message(slotReadErr)}): check Door → Lock Sync.`);
    } else if (!now?.pin_code_slot && member.pin_code_slot) {
      clearedPinSlot = member.pin_code_slot as number; // ending their desk membership above cleared it
    } else if (now?.pin_code_slot) {
      const slot = now.pin_code_slot as number;
      try {
        await clearUserCode(slot);
        const { error } = await admin.from("members").update({ pin_code_slot: null, pin_code: null }).eq("id", memberId);
        if (error) lockWarnings.push(`Slot ${slot} was cleared on the locks, but not from their record (${message(error)}).`);
        clearedPinSlot = slot;
      } catch (cause) {
        console.error(`[RevokeMember] Clearing door code slot ${slot} failed:`, cause);
        lockWarnings.push(`Their door code (slot ${slot}) wasn't confirmed cleared on every lock; the slot is quarantined. Run Lock Sync from Door.`);
      }
    }

    // Guest codes the member issued.
    const revokedDayCodes: { id: number; pin_slot: number }[] = [];
    const { data: codes, error: codesErr } = await admin
      .from("day_codes")
      .select("id, pin_slot")
      .eq("member_id", memberId)
      .eq("is_active", true);
    if (codesErr) {
      lockWarnings.push(`Couldn't read their guest codes (${message(codesErr)}): revoke them from Door.`);
    }
    for (const code of (codes ?? []) as { id: number; pin_slot: number }[]) {
      try {
        await clearUserCode(code.pin_slot);
      } catch (cause) {
        console.error(`[RevokeMember] Clearing guest code slot ${code.pin_slot} failed:`, cause);
        lockWarnings.push(`Guest code in slot ${code.pin_slot} wasn't confirmed cleared on every lock; it stays active. Revoke it from Door.`);
        continue;
      }
      const { data: updated, error } = await admin
        .from("day_codes")
        .update({ is_active: false, revoked_at: new Date().toISOString() })
        .eq("id", code.id)
        .eq("is_active", true)
        .select("id");
      if (error || !updated?.length) {
        lockWarnings.push(`Guest code in slot ${code.pin_slot} was cleared on the locks, but not marked revoked${error ? ` (${message(error)})` : ""}.`);
        continue;
      }
      revokedDayCodes.push(code);
    }

    let refunded: { amount: number; refund_id: string } | null = null;
    let refundError: string | null = null;
    if (body?.refund_last_purchase && isStripeConfigured()) {
      const { data: lastPurchase } = await admin
        .from("purchases")
        .select("id, stripe_payment_intent, amount_cents")
        .eq("member_id", memberId)
        .not("stripe_payment_intent", "is", null)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (lastPurchase?.stripe_payment_intent) {
        try {
          const refund = await getStripe().refunds.create({
            payment_intent: lastPurchase.stripe_payment_intent,
          });
          refunded = { amount: lastPurchase.amount_cents, refund_id: refund.id };
        } catch (err) {
          console.error("[RevokeMember] Refund failed:", err);
          // The member is still disabled; the refund is reported.
          refundError = message(err);
        }
      }
    } else if (body?.refund_last_purchase) {
      refundError = "Stripe isn't configured here: refund it in Stripe by hand.";
    }

    const outcome = {
      reason,
      cleared_pin_slot: clearedPinSlot,
      revoked_day_codes: revokedDayCodes,
      canceled_subscriptions: canceledSubs,
      cancel_errors: cancelErrors,
      lock_warnings: lockWarnings,
      warnings,
      refunded,
      refund_error: refundError,
    };
    const { error: auditErr } = await admin.from("admin_actions").insert({
      actor_member_id: actorMemberId,
      action: "member_revoked",
      target_table: "members",
      target_id: String(memberId),
      payload: outcome,
    });
    if (auditErr) console.error("[RevokeMember] Audit row failed:", auditErr);

    return NextResponse.json({
      revoked: true,
      ...outcome,
      ...(auditErr ? { audit_error: message(auditErr) } : {}),
    });
  });
}
