import { NextResponse } from "next/server";
import { LockWriterBusyError } from "@regenhub/shared";
import { requireAdminMember } from "@/lib/admin";
import { createServiceClient } from "@/lib/supabase/admin";
import { isStripeConfigured } from "@/lib/stripe";
import {
  endSubsidy,
  liveSubscriptions,
  MembershipAdjustError,
  parseAdjustment,
  setCardRate,
  subsidizeMembership,
  touchesDesk,
} from "@/lib/membershipAdjust";

/**
 * POST /api/admin/members/[id]/membership — "Adjust membership" on the member page (T-1416, lib/membershipAdjust.ts).
 *
 * Body, one of:
 *   { action: "subsidize", plan_key: "cold_desk" | "hot_desk", reason, review_on? }   $0, the hub pays; ends a paid
 *       membership (card or USDC) now, keeping the desk and door code
 *   { action: "end_subsidy", reason? }                                                 the desk and its code end
 *   { action: "set_rate", plan_key, monthly_cents, discount_cents?, discount_duration?, discount_months?, note? }
 *       a live card membership, from the next bill; monthly_cents 0 is a subsidy (note = reason)
 *
 * A site admin (requireAdminMember); a desk (every subsidy, a desk rate) needs a co-op member too, as desk access
 * does (lib/approval.ts canApproveOnSite). Audited: the subsidy by its SQL function, the rate by logAction.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireAdminMember();
  if (!auth) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const memberId = Number((await ctx.params).id);
  if (!Number.isInteger(memberId) || memberId <= 0) return NextResponse.json({ error: "Invalid member id" }, { status: 400 });
  const parsed = parseAdjustment(await req.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const adjustment = parsed.adjustment;

  const admin = createServiceClient();
  try {
    if (touchesDesk(adjustment, adjustment.action === "set_rate" ? await liveSubscriptions(admin, memberId) : [])
      && !auth.member.canApprove) {
      return NextResponse.json({ error: "Co-op members set a desk's membership." }, { status: 403 });
    }
    if (adjustment.action === "subsidize") {
      const result = await subsidizeMembership(admin, {
        memberId, planKey: adjustment.planKey, reason: adjustment.reason, reviewOn: adjustment.reviewOn, actorMemberId: auth.member.id,
      });
      return NextResponse.json(result);
    }
    if (adjustment.action === "end_subsidy") {
      return NextResponse.json(await endSubsidy(admin, { memberId, actorMemberId: auth.member.id, reason: adjustment.reason }));
    }
    if (!isStripeConfigured()) return NextResponse.json({ error: "Stripe is not configured here" }, { status: 503 });
    return NextResponse.json(await setCardRate(admin, { ...adjustment, memberId, actorMemberId: auth.member.id }));
  } catch (err) {
    if (err instanceof MembershipAdjustError) return NextResponse.json({ error: err.message }, { status: err.status });
    // Safe to try again for a subsidy (start or end). Not a rate: Stripe already has it by the door step.
    if (err instanceof LockWriterBusyError && adjustment.action !== "set_rate") return NextResponse.json({ error: err.message }, { status: 503 });
    console.error("[AdjustMembership] failed:", err);
    return NextResponse.json({ error: "Could not change the membership" }, { status: 500 });
  }
}
