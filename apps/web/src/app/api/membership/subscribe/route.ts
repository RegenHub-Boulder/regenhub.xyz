import { NextResponse } from "next/server";
import { approvalOf, planGate, type ApprovalRow } from "@/lib/approval";
import Stripe from "stripe";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import {
  getStripe,
  getOrCreateCustomer,
  getPlan,
  isStripeConfigured,
} from "@/lib/stripe";
import type { PlanKey } from "@/lib/supabase/types";
import { LIVE_SUBSCRIPTION_STATUSES } from "@/lib/subscriptionStatus";
import { isSyntheticEmail } from "@/lib/regenos/syntheticEmail";

interface SubscribeBody {
  plan_key: PlanKey;
  // Required for unauthenticated callers — used to create/find member
  email?: string;
  name?: string;
}

/**
 * POST /api/membership/subscribe
 *
 * Self-serve subscription signup for any tier flagged `selfServe` in
 * lib/plans.ts — currently every tier from $30 Member+1 day up to
 * $500 Cold Desk. The gate is lib/approval.ts `planGate`: a day plan needs
 * the one approval (apply, a member vouches, one approval: migration 074); a desk
 * needs desk access, which a steward turns on for a member who asked.
 *
 * Works for both authenticated and unauthenticated users:
 * - Authed: uses the linked member record
 * - Unauthed: creates a member record by email (if none exists), and the
 *   webhook fires a magic-link email after the first successful payment
 *   so the user can claim their portal.
 *
 * Promotion codes are enabled on the Stripe Checkout — paste at checkout
 * to redeem cohort discounts (e.g. LVB).
 */
export async function POST(req: Request) {
  if (!isStripeConfigured()) {
    return NextResponse.json({ error: "Stripe is not configured" }, { status: 503 });
  }

  const body = (await req.json().catch(() => null)) as SubscribeBody | null;
  if (!body?.plan_key) {
    return NextResponse.json({ error: "Missing plan_key" }, { status: 400 });
  }

  const plan = getPlan(body.plan_key);
  if (!plan) {
    return NextResponse.json({ error: "Unknown plan" }, { status: 400 });
  }
  if (!plan.selfServe) {
    return NextResponse.json(
      { error: "This plan requires an application — see /freeday" },
      { status: 400 },
    );
  }

  // Determine the member to attach this subscription to. A regenOS
  // participant may have a synthetic auth email, so authenticated callers
  // MUST resolve through the member↔auth-user link first. Looking up
  // `user.email` here leaks the internal `@did.regenhub.invalid` address into
  // checkout and misses the real member row created from their application.
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const admin = createServiceClient();

  type SubscriptionMember = {
    id: number;
    name: string;
    email: string;
    stripe_customer_id: string | null;
    member_type: string;
    supabase_user_id: string | null;
  } & ApprovalRow;

  let member: SubscriptionMember | null = null;
  let memberEmail: string | null = null;
  let memberName: string | null = null;
  if (user) {
    const { data: linkedMember, error: linkedMemberError } = await admin
      .from("members")
      .select("*")
      .eq("supabase_user_id", user.id)
      .maybeSingle();
    if (linkedMemberError) {
      console.error("[Subscribe] Linked member lookup failed:", linkedMemberError);
      return NextResponse.json({ error: "Couldn't look up your membership." }, { status: 500 });
    }
    member = linkedMember as SubscriptionMember | null;

    // Backward compatibility for pre-link accounts. Never use a synthetic
    // address as a membership identity.
    if (!member && user.email && !isSyntheticEmail(user.email)) {
      memberEmail = user.email.trim().toLowerCase();
    }
  } else if (body.email?.trim()) {
    memberEmail = body.email.trim().toLowerCase();
    memberName = body.name?.trim() ?? null;
    // Basic email shape check
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(memberEmail)) {
      return NextResponse.json({ error: "Invalid email" }, { status: 400 });
    }
  } else if (!user) {
    return NextResponse.json({ error: "Email required" }, { status: 400 });
  }

  // Find the member row. We DON'T auto-create here anymore — self-serve
  // subscription now requires explicit admin approval, which means a
  // member record must already exist (created via the free-day flow OR
  // by admin manually). If no record, return a friendly "please apply" msg.
  if (!member && memberEmail) {
    const { data: emailMember, error: emailMemberError } = await admin
      .from("members")
      .select("*")
      .eq("email", memberEmail)
      .maybeSingle();
    if (emailMemberError) {
      console.error("[Subscribe] Email member lookup failed:", emailMemberError);
      return NextResponse.json({ error: "Couldn't look up your membership." }, { status: 500 });
    }
    member = emailMember as SubscriptionMember | null;
  }

  if (!member) {
    return NextResponse.json(
      {
        error: "We don't have a record for that email yet. Apply at /apply or start with a free day at /freeday.",
      },
      { status: 403 },
    );
  }

  // One approval for the day plans, desk access for the desks (lib/approval.ts).
  const gate = planGate(approvalOf(member), body.plan_key);
  if (!gate.ok) return NextResponse.json({ error: gate.error }, { status: 403 });
  // Avoid unused-var lint on the supabase-only fields
  void memberName;

  // Block double-subscribing: one live membership per member, on any rail. A read that fails refuses (never a second
  // checkout on a guess), and several live rows (a subsidy beside a card still being ended) are read as rows, not an error.
  const { data: live, error: liveError } = await admin
    .from("subscriptions")
    .select("id, payment_rail")
    .eq("member_id", member.id)
    .in("status", [...LIVE_SUBSCRIPTION_STATUSES]);
  if (liveError || !live) {
    console.error("[Subscribe] Live subscription check failed:", liveError);
    return NextResponse.json({ error: "Couldn't check your membership. Try again in a minute." }, { status: 500 });
  }
  if (live.length > 0) {
    // Only the member themself hears the hub covers it: signed out, anyone can type anyone's email. Beside a card still
    // billing, there is something to manage: the portal, not "nothing to pay".
    const subsidized = !!user && live.every((s) => s.payment_rail === "subsidized");
    return NextResponse.json(
      {
        error: subsidized
          ? "The hub covers your membership, so there's nothing to pay. Talk to a steward to change it."
          : "You already have an active subscription. Visit /portal to manage it.",
      },
      { status: 409 },
    );
  }

  const baseUrl =
    process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, "") ?? "https://regenhub.xyz";

  try {
    const stripe = getStripe();
    const customer = await getOrCreateCustomer(member);
    const productId = plan.productIdEnvKey ? process.env[plan.productIdEnvKey] : undefined;

    const priceData: Stripe.Checkout.SessionCreateParams.LineItem.PriceData = {
      currency: "usd",
      unit_amount: plan.defaultMonthlyCents,
      recurring: { interval: "month" },
      ...(productId ? { product: productId } : { product_data: { name: plan.label } }),
    };

    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer: customer.id,
      client_reference_id: `member:${member.id}`,
      line_items: [{ price_data: priceData, quantity: 1 }],
      allow_promotion_codes: true,
      metadata: {
        member_id: String(member.id),
        plan_key: body.plan_key,
        monthly_cents: String(plan.defaultMonthlyCents),
        source: "self_serve",
      },
      subscription_data: {
        metadata: {
          member_id: String(member.id),
          plan_key: body.plan_key,
          monthly_cents: String(plan.defaultMonthlyCents),
          source: "self_serve",
        },
      },
      success_url: `${baseUrl}/portal?welcome=1`,
      cancel_url: `${baseUrl}/membership?cancelled=1`,
    });

    if (!session.url) throw new Error("Stripe returned no checkout URL");

    if (!member.stripe_customer_id) {
      await admin
        .from("members")
        .update({ stripe_customer_id: customer.id })
        .eq("id", member.id);
    }

    return NextResponse.json({ url: session.url });
  } catch (err) {
    console.error("[SelfServeSubscribe] Stripe error:", err);
    return NextResponse.json({ error: "Payment system temporarily unavailable" }, { status: 502 });
  }
}
