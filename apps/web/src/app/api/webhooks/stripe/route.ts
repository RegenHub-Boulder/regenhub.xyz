import { NextResponse } from "next/server";
import type Stripe from "stripe";
import { getStripe, planLabel } from "@/lib/stripe";
import { fulfillPassPurchase } from "@/lib/passFulfillment";
import { createServiceClient } from "@/lib/supabase/admin";
import {
  sendEmail,
  subscriptionEndedEmail,
  paymentReminderEmail,
} from "@/lib/email";
import { downgradeMembershipAccess, END_RETRY_MS, liveSubsidizedDesk, otherPaidMemberships, typeFromPaidMembership } from "@/lib/membershipLifecycle";
import { memberTypeLabel } from "@/lib/memberTypeLabel";
import { grantSubscriptionPasses } from "@/lib/subscriptionPasses";
import { withLockWriterOutcome } from "@/lib/lockWriter";
import { isDeskPlan } from "@/lib/plans";
import type { MemberType } from "@/lib/supabase/types";
import { isActiveStatus, notifyTelegram, upsertSubscription, WebhookDataError } from "@/lib/stripeSubscriptionSync";
import { escapeTelegramMarkdown } from "@/lib/telegramMarkdown";

type ServiceClient = ReturnType<typeof createServiceClient>;

// Typed shapes for subscription→member joins (avoids @ts-expect-error)
type SubMemberNameRow = { member_id: number; members: { name: string } | null };
type SubMemberNameEmailRow = {
  member_id: number;
  members: { name: string; email: string | null } | null;
};

export async function POST(request: Request) {
  const stripe = getStripe();
  const body = await request.text();
  const sig = request.headers.get("stripe-signature");

  if (!sig || !process.env.STRIPE_WEBHOOK_SECRET) {
    return NextResponse.json({ error: "Missing signature or webhook secret" }, { status: 400 });
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error("[Stripe] Webhook signature failed:", err);
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  const admin = createServiceClient();

  // One delivery of an event runs at a time (claimEvent).
  const startedAt = Date.now();
  const claim = await claimEvent(admin, event);
  if (claim.outcome === "failed") {
    console.error("[Stripe] webhook_events claim failed:", claim.error);
    return NextResponse.json({ error: "Tracking failed" }, { status: 500 });
  }
  if (claim.outcome === "done") {
    // Already processed successfully or marked unprocessable — ack and skip.
    console.log(`[Stripe] Duplicate event ${event.id} (${claim.status}) — skipping side effects`);
    return NextResponse.json({ received: true, deduped: true, prior_status: claim.status });
  }
  if (claim.outcome === "in_flight") {
    // Not a 2xx: if the other delivery dies half-way, Stripe must still send this event again.
    return NextResponse.json({ error: "Another delivery of this event is running" }, {
      status: 409, headers: { "Retry-After": String(CLAIM_STALE_MS / 1000) },
    });
  }

  const { claimedAt } = claim;

  // Capture the resolved member_id (if any) and the final status, then write back
  let resolvedMemberId: number | null = null;
  let finalStatus: "ok" | "data_error" | "error" = "ok";
  let errorMessage: string | null = null;

  async function recordCompletion() {
    await admin
      .from("webhook_events")
      .update({
        status: finalStatus,
        error_message: errorMessage,
        member_id: resolvedMemberId,
        duration_ms: Date.now() - startedAt,
        completed_at: new Date().toISOString(),
      })
      .eq("stripe_event_id", event.id)
      // Only our own claim: a delivery that took over a stale one writes its own outcome.
      .eq("received_at", claimedAt);
  }

  try {
    switch (event.type) {
      case "checkout.session.completed":
        resolvedMemberId = await handleCheckoutCompleted(admin, event.data.object as Stripe.Checkout.Session);
        break;
      case "customer.subscription.created":
        resolvedMemberId = await handleSubscriptionCreated(admin, event.data.object as Stripe.Subscription);
        break;
      case "customer.subscription.updated":
        resolvedMemberId = await handleSubscriptionUpdated(admin, event.data.object as Stripe.Subscription);
        break;
      case "customer.subscription.deleted":
        resolvedMemberId = await handleSubscriptionDeleted(admin, event.data.object as Stripe.Subscription);
        break;
      case "invoice.payment_succeeded":
        resolvedMemberId = await handleInvoicePaymentSucceeded(admin, event.data.object as Stripe.Invoice);
        break;
      case "invoice.payment_failed":
        resolvedMemberId = await handleInvoicePaymentFailed(admin, event.data.object as Stripe.Invoice);
        break;
      default:
        // Unhandled event types — Stripe sends a lot we don't care about
        break;
    }
    await recordCompletion();
  } catch (err) {
    if (err instanceof WebhookDataError) {
      finalStatus = "data_error";
      errorMessage = err.message;
      await recordCompletion();
      console.warn(`[Stripe] Unprocessable ${event.type} (${event.id}): ${err.message}`);
      await notifyTelegram(
        `⚠️ *Stripe webhook unprocessable*\n\n${escapeTelegramMarkdown(event.type)}\n\`${err.message.replace(/`/g, "'")}\``,
        { silent: true },
      );
      return NextResponse.json({ skipped: err.message }, { status: 422 });
    }
    finalStatus = "error";
    errorMessage = err instanceof Error
      ? err.message
      : typeof err === "object" && err !== null && "message" in err && typeof err.message === "string"
        ? err.message
        : String(err);
    await recordCompletion();
    console.error(`[Stripe] Error handling ${event.type} (${event.id}):`, err);
    return NextResponse.json({ error: "Processing failed" }, { status: 500 });
  }

  return NextResponse.json({ received: true });
}

/** A `processing` row older than this belongs to a delivery that died (a deploy, a crash): the next one takes over. */
const CLAIM_STALE_MS = 5 * 60 * 1000;

type Claim =
  | { outcome: "claimed"; claimedAt: string }
  | { outcome: "done"; status: string }
  | { outcome: "in_flight" }
  | { outcome: "failed"; error: unknown };

/**
 * Claim an event for this delivery. The first INSERT wins (stripe_event_id is unique). For a redelivery the row says
 * where it stands: finished (skip), errored (claim it back), or processing: another delivery is on it, unless its claim
 * is stale. Claiming back is one conditional UPDATE on the claim we read (`status` and `received_at`, which holds when
 * the current claim began), so of two redeliveries at once exactly one gets it.
 */
async function claimEvent(admin: ServiceClient, event: Stripe.Event): Promise<Claim> {
  const claimedAt = new Date().toISOString();
  const { error: insertError } = await admin.from("webhook_events").insert({
    stripe_event_id: event.id,
    event_type: event.type,
    status: "processing",
    received_at: claimedAt,
  });
  if (!insertError) return { outcome: "claimed", claimedAt };
  if (insertError.code !== "23505") return { outcome: "failed", error: insertError };

  const { data: existing, error: readError } = await admin
    .from("webhook_events")
    .select("status, received_at")
    .eq("stripe_event_id", event.id)
    .maybeSingle();
  if (readError || !existing) return { outcome: "failed", error: readError ?? "the event's row is gone" };
  if (existing.status === "ok" || existing.status === "data_error") return { outcome: "done", status: existing.status };
  if (existing.status === "processing" && Date.now() - Date.parse(existing.received_at) < CLAIM_STALE_MS) return { outcome: "in_flight" };

  const { data: taken, error: takeError } = await admin
    .from("webhook_events")
    .update({ status: "processing", error_message: null, completed_at: null, received_at: claimedAt })
    .eq("stripe_event_id", event.id)
    .eq("status", existing.status)
    .eq("received_at", existing.received_at)
    .select("id");
  if (takeError) return { outcome: "failed", error: takeError };
  return taken?.length ? { outcome: "claimed", claimedAt } : { outcome: "in_flight" };
}

// =====================================================
// Handlers
// =====================================================

async function handleCheckoutCompleted(
  admin: ServiceClient,
  session: Stripe.Checkout.Session,
): Promise<number | null> {
  if (session.mode === "subscription") {
    // Subscriptions get granted on customer.subscription.created — more
    // authoritative since we read the live subscription state there.
    return null;
  }
  // mode === 'payment' → day pass / 5-pack — delegate to shared helper.
  // Idempotent: the success page may have already fulfilled this session.
  const result = await fulfillPassPurchase(session, admin);
  return result.member_id ?? null;
}

async function handleSubscriptionCreated(
  admin: ServiceClient,
  sub: Stripe.Subscription,
): Promise<number | null> {
  return (await upsertSubscription(admin, sub, { isNew: true })).memberId;
}

async function handleSubscriptionUpdated(admin: ServiceClient, event: Stripe.Subscription): Promise<number | null> {
  // `prev` is the row as this delivery found it, to detect transitions.
  const { memberId, sub, prev, alertError } = await upsertSubscription(admin, event, { isNew: false });

  const newStatus = sub.status;

  // Transitions worth telling humans about
  if (prev) {
    // Cancellation queued
    if (!prev.cancel_at_period_end && sub.cancel_at_period_end) {
      const { data: row } = await admin
        .from("subscriptions")
        .select("member_id, members!subscriptions_member_id_fkey(name)")
        .eq("stripe_subscription_id", sub.id)
        .returns<SubMemberNameRow[]>()
        .maybeSingle();
      const periodEndUnix = sub.items.data[0]?.current_period_end;
      const endDate = periodEndUnix
        ? new Date(periodEndUnix * 1000).toLocaleDateString("en-US", {
            month: "short",
            day: "numeric",
            year: "numeric",
          })
        : "the end of the period";
      const name = row?.members?.name ?? "A member";
      await notifyTelegram(
        `📤 *Subscription cancellation queued*\n\n${escapeTelegramMarkdown(name)} cancelled, effective ${endDate}. Maybe reach out?`,
      );
    }

    // Entered past_due
    if (prev.status !== "past_due" && newStatus === "past_due") {
      const { data: row } = await admin
        .from("subscriptions")
        .select("member_id, plan_key, monthly_cents, members!subscriptions_member_id_fkey(name, email)")
        .eq("stripe_subscription_id", sub.id)
        .returns<(SubMemberNameEmailRow & { plan_key: string; monthly_cents: number })[]>()
        .maybeSingle();
      const name = row?.members?.name ?? "A member";
      const email = row?.members?.email ?? "";
      await notifyTelegram(
        `⚠️ *Payment failed*\n\n${escapeTelegramMarkdown(name)} (${escapeTelegramMarkdown(email)}) — card needs attention. 7-day grace period started.`,
      );
      // Email the member directly — until now only the group heard about
      // failed payments; the member found out when their access lapsed.
      if (email && row) {
        const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "https://regenhub.xyz";
        const tpl = paymentReminderEmail({
          name,
          planLabel: planLabel(row.plan_key),
          monthlyDollars: row.monthly_cents / 100,
          siteUrl,
          daysOverdue: null,
        });
        sendEmail({ kind: "payment_failed", to: email, subject: tpl.subject, html: tpl.html, text: tpl.text })
          .catch((err) => console.error("[Webhook] Past-due email failed:", err));
      }
    }

    // Recovered from past_due
    if (prev.status === "past_due" && isActiveStatus(newStatus)) {
      const { data: row } = await admin
        .from("subscriptions")
        .select("member_id, members!subscriptions_member_id_fkey(name)")
        .eq("stripe_subscription_id", sub.id)
        .returns<SubMemberNameRow[]>()
        .maybeSingle();
      const name = row?.members?.name ?? "A member";
      await notifyTelegram(`✅ ${escapeTelegramMarkdown(name)}'s payment recovered — back in good standing.`, {
        silent: true,
      });
    }
  }

  if (alertError) throw alertError; // Stripe sends the event again, for the alert that couldn't be recorded
  return memberId;
}

type LeftAlone = { why: "other_desk"; desk: string; type: MemberType } | { why: "by_hand" | "maybe_by_hand"; type: MemberType };

/** What the chat hears when a card membership ended but the member's access was left as it is. */
function leftAloneMessage(name: string, planKey: string, memberId: number, left: LeftAlone): string {
  const ended = `${escapeTelegramMarkdown(name)}'s card ${escapeTelegramMarkdown(planLabel(planKey))} subscription ended`;
  const type = memberTypeLabel(left.type);
  const page = `${process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, "") ?? "https://regenhub.xyz"}/admin/members/${memberId}`;
  // An earlier try may have cleared their code before it failed, and joining again doesn't push a code they already have.
  const code = "If their door code doesn't work, run Lock Sync on /admin/access; a slot under Quarantined slots there has to be cleared first.";
  if (left.why === "other_desk") {
    const desk = escapeTelegramMarkdown(planLabel(left.desk));
    return left.type === left.desk
      ? `💳 ${ended}; their other membership keeps the ${desk}. ${code}`
      : `⚠️ *Action needed:* ${ended}; they also pay for a ${desk}, but they're set as ${type}. Check their desk and door code: ${page}`;
  }
  if (left.why === "by_hand" && isDeskPlan(left.type)) {
    return `⚠️ *Action needed:* ${ended}, but they're set as ${type} on their member page, so that was left as it is and nobody pays for it. If it wasn't given to them to keep, save them as Day Pass: ${page}`;
  }
  return left.why === "by_hand"
    ? `💳 ${ended}. They're set as ${type} on their member page, so that was left as it is. ${code}`
    : `⚠️ *Action needed:* check ${escapeTelegramMarkdown(name)}'s desk. Their card ${escapeTelegramMarkdown(planLabel(planKey))} subscription ended over an hour ago and they're still on the ${type}, which may have been given by hand since, so it was left as it is. If it wasn't, save them as Day Pass: ${page}`;
}

async function handleSubscriptionDeleted(admin: ServiceClient, sub: Stripe.Subscription): Promise<number | null> {
  // Each failure below throws, so Stripe sends the event again; every step can run twice, and nothing is said until all are done.
  // Mark canceled in local mirror
  const { error: subUpdateError } = await admin
    .from("subscriptions")
    .update({
      status: sub.status,
      // When it ended, the same on a retry days later. Not Stripe's canceled_at: for a period-end cancel that is the day
      // it was asked for, and the scoreboard counts a cancellation in the month it ended.
      canceled_at: sub.ended_at ? new Date(sub.ended_at * 1000).toISOString() : new Date().toISOString(),
      cancel_at_period_end: sub.cancel_at_period_end,
      // A desk → daily switch still pending dies with the subscription.
      pending_plan_key: null,
      pending_plan_at: null,
      pending_plan_from: null,
      pending_plan_schedule_id: null,
    })
    .eq("stripe_subscription_id", sub.id);
  if (subUpdateError) {
    throw new Error(`Subscription cancel update failed: ${subUpdateError.message}`, { cause: subUpdateError });
  }

  // Look up member + their current slot/code so we can revoke if this was
  // a desk tier (cold/hot). For day-pass / social tiers there's no slot to free.
  const { data: row, error: lookupError } = await admin
    .from("subscriptions")
    .select("id, member_id, plan_key, created_at, members!subscriptions_member_id_fkey(name, email, pin_code_slot, member_type)")
    .eq("stripe_subscription_id", sub.id)
    .returns<{
      id: number;
      member_id: number;
      plan_key: string;
      created_at: string;
      members: { name: string; email: string | null; pin_code_slot: number | null; member_type: string } | null;
    }[]>()
    .maybeSingle();
  if (lookupError) {
    throw new Error(`Subscription member lookup failed: ${lookupError.message}`, { cause: lookupError });
  }

  if (!row?.member_id) return null;

  const name = row.members?.name ?? "A member";
  const wasDeskTier = isDeskPlan(row.plan_key);
  const slot = row.members?.pin_code_slot ?? null;

  // Stripe retries for days, so decide by what they have now: a new membership, or a type an admin gave them by hand since,
  // must not be taken by this old ending. If giving the writer back fails, what was done stands (a retry could take more).
  const { downgrade, left, otherPlan } = await withLockWriterOutcome(admin, async () => {
    const other = await otherPaidMemberships(admin, row.member_id, row.id);
    const { data: now, error: nowError } = await admin.from("members").select("member_type").eq("id", row.member_id).single();
    if (nowError) throw new Error(`Member type lookup failed: ${nowError.message}`, { cause: nowError });
    const left = other.desk
      ? { why: "other_desk" as const, desk: other.desk, type: now.member_type }
      : await liveSubsidizedDesk(admin, row.member_id) || now.member_type === "day_pass"
        ? null // downgradeMembershipAccess keeps a subsidized desk itself
        : !(await typeFromPaidMembership(admin, now.member_type, row))
          ? { why: "by_hand" as const, type: now.member_type }
          : sub.ended_at && Date.now() - sub.ended_at * 1000 > END_RETRY_MS
            ? { why: "maybe_by_hand" as const, type: now.member_type }
            : null;
    return {
      left,
      otherPlan: other.plan,
      downgrade: left ? null : await downgradeMembershipAccess(admin, {
        memberId: row.member_id,
        currentPinSlot: slot,
        revokePermanentPin: wasDeskTier,
      }),
    };
  }, "Stripe subscription ended");
  if (left || !downgrade) {
    if (left) await notifyTelegram(leftAloneMessage(name, row.plan_key, row.member_id, left));
    return row.member_id;
  }
  if (downgrade.memberUpdateError) {
    const { message } = downgrade.memberUpdateError as { message?: string };
    throw new Error(`Member downgrade failed: ${message ?? "unknown error"}`, { cause: downgrade.memberUpdateError });
  }
  if (downgrade.keptBySubsidy) {
    // Moved to a subsidized desk (T-1416): the card ending changes nothing for them, so no "ended" email.
    await notifyTelegram(
      `💳 ${escapeTelegramMarkdown(name)}'s card ${escapeTelegramMarkdown(planLabel(row.plan_key))} subscription ended; their subsidized ${escapeTelegramMarkdown(planLabel(downgrade.keptBySubsidy.planKey))} keeps the desk and door code.`,
      { silent: true },
    );
    return row.member_id;
  }
  if (downgrade.lockRevokeFailed) {
    // The slot is quarantined, so Lock Sync skips it (unless the clear failed before that): a person has to clear it.
    const at = downgrade.failedSlot ? `slot ${downgrade.failedSlot}` : "their slot";
    await notifyTelegram(
      `⚠️ *Action needed:* ${escapeTelegramMarkdown(name)}'s ${escapeTelegramMarkdown(planLabel(row.plan_key))} subscription ended and they're on day-pass status now, but the locks didn't confirm clearing ${at}: their old code may still open the door. Clear ${at} under Quarantined slots on /admin/access; if it isn't listed there, save them as Day Pass on their member page, which clears it.`,
    );
  } else {
    const lockRevokeNote = downgrade.revokedSlot
      ? `\n\n🔒 Cleared PIN slot ${downgrade.revokedSlot} on every lock.`
      : "";
    await notifyTelegram(
      `👋 ${escapeTelegramMarkdown(name)}'s ${escapeTelegramMarkdown(planLabel(row.plan_key))} subscription ended. ${otherPlan ? `They're on ${escapeTelegramMarkdown(planLabel(otherPlan))} now.` : "Now on day-pass status."}${lockRevokeNote}`,
    );
  }

  // Tell the member — their access just changed (desk members lose their
  // permanent PIN) and silence here reads as a door slam. Not if another membership goes on: "your membership has
  // ended, no further charges" would be wrong.
  if (row.members?.email && !otherPlan) {
    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "https://regenhub.xyz";
    const tpl = subscriptionEndedEmail({
      name,
      planLabel: planLabel(row.plan_key),
      wasDeskTier,
      siteUrl,
    });
    sendEmail({
      kind: "subscription_ended",
      memberId: row.member_id,
      idempotencyKey: `subscription_ended:${sub.id}`,
      to: row.members.email,
      subject: tpl.subject,
      html: tpl.html,
      text: tpl.text,
    }).catch((err) => console.error("[Webhook] Subscription-ended email failed:", err));
  }
  return row.member_id;
}

function invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const sub = invoice.parent?.subscription_details?.subscription;
  if (typeof sub === "string") return sub;
  if (sub && typeof sub === "object") return sub.id;
  return null;
}

async function handleInvoicePaymentSucceeded(
  admin: ServiceClient,
  invoice: Stripe.Invoice,
): Promise<number | null> {
  const subId = invoiceSubscriptionId(invoice);
  if (!subId) return null;

  // Clear past_due state on the renewal
  await admin
    .from("subscriptions")
    .update({ past_due_since: null })
    .eq("stripe_subscription_id", subId);

  // For plans with monthlyDayPasses, credit the member's balance.
  // Idempotent via UNIQUE(stripe_invoice_id) on pass_grants.
  return maybeGrantMonthlyPasses(admin, invoice, subId);
}

/**
 * Credit monthly day passes if the subscription's plan defines `monthlyDayPasses`.
 * Idempotency: relies on UNIQUE(billing_event_key) — if the INSERT into pass_grants
 * conflicts, the balance is NOT incremented.
 */
async function maybeGrantMonthlyPasses(
  admin: ServiceClient,
  invoice: Stripe.Invoice,
  subId: string,
): Promise<number | null> {
  // Local subscription row (created by handleSubscriptionCreated) gives us
  // plan_key + member_id + local sub.id for the grant audit trail.
  const { data: localSub } = await admin
    .from("subscriptions")
    .select("id, member_id, plan_key")
    .eq("stripe_subscription_id", subId)
    .maybeSingle();

  // Fallback: subscription metadata is mirrored onto the invoice
  const planKey =
    localSub?.plan_key ??
    (invoice.parent?.subscription_details?.metadata?.plan_key as string | undefined);
  if (!planKey) {
    console.warn(`[Stripe] No plan_key found for invoice ${invoice.id} (sub ${subId})`);
    return localSub?.member_id ?? null;
  }

  // Resolve member: prefer local subscription row, fall back to customer lookup
  let memberId = localSub?.member_id ?? null;
  if (!memberId) {
    const customerId = typeof invoice.customer === "string" ? invoice.customer : invoice.customer?.id;
    if (customerId) {
      const { data: m } = await admin
        .from("members")
        .select("id")
        .eq("stripe_customer_id", customerId)
        .maybeSingle();
      memberId = m?.id ?? null;
    }
  }
  if (!memberId) {
    console.warn(`[Stripe] No member resolved for invoice ${invoice.id}`);
    return null;
  }

  if (!invoice.id) {
    console.warn("[Stripe] Invoice missing id, skipping grant");
    return memberId;
  }

  await grantSubscriptionPasses(admin, {
    memberId,
    subscriptionId: localSub?.id ?? null,
    planKey,
    billingEventKey: `stripe:${invoice.id}`,
    stripeInvoiceId: invoice.id,
    notifyMember: invoice.billing_reason !== "subscription_create",
  });
  return memberId;
}

async function handleInvoicePaymentFailed(
  admin: ServiceClient,
  invoice: Stripe.Invoice,
): Promise<number | null> {
  const subId = invoiceSubscriptionId(invoice);
  if (!subId) return null;

  // Only set past_due_since if not already set (preserve original failure time)
  const { data: existing } = await admin
    .from("subscriptions")
    .select("past_due_since, member_id")
    .eq("stripe_subscription_id", subId)
    .maybeSingle();

  if (!existing?.past_due_since) {
    await admin
      .from("subscriptions")
      .update({ past_due_since: new Date().toISOString() })
      .eq("stripe_subscription_id", subId);
  }
  return existing?.member_id ?? null;
}
