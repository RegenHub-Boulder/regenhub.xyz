import type Stripe from "stripe";
import { withLockWriter } from "@regenhub/shared";
import { escapeTelegramMarkdown } from "@/lib/telegramMarkdown";
import { getStripe, getPlan, planLabel } from "@/lib/stripe";
import { resolveSubscriptionNet } from "@/lib/stripeRetrieveNet";
import type { createServiceClient } from "@/lib/supabase/admin";
import { sendEmail, welcomeNewMemberEmail } from "@/lib/email";
import type { StripeSubscriptionStatus } from "@/lib/supabase/types";
import { activateMembershipAccess, liveSubsidizedDesk } from "@/lib/membershipLifecycle";
import { isDeskPlan } from "@/lib/plans";
import { endDeskAccessForSwitch, releaseLandedSchedule, scheduleIdOf, type SwitchLanded } from "@/lib/planSwitch";

// Mirroring a Stripe subscription into `subscriptions`, with its access
// effects. Shared by the Stripe webhook and by "Keep desk" when it finds the
// daily phase already started, so both settle the row the same way.

type ServiceClient = ReturnType<typeof createServiceClient>;

/**
 * Throw this from a handler when the event is permanently un-processable
 * (e.g. missing or unknown metadata). Top-level returns 422 so Stripe marks
 * the delivery as failed (and stops retrying) and the issue is visible in
 * the Stripe Dashboard. Any other error → 500 → Stripe retries.
 */
export class WebhookDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookDataError";
  }
}

export function isActiveStatus(s: string | null | undefined): boolean {
  return s === "active" || s === "trialing";
}

/** Post to the members' chat. True only when Telegram took it; never throws. */
export async function notifyTelegram(text: string, opts?: { silent?: boolean }): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_GROUP_CHAT_ID;
  if (!token || !chatId) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "Markdown",
        disable_web_page_preview: true,
        disable_notification: opts?.silent ?? false,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.error(`[StripeWebhook] Telegram refused a message: ${res.status}`);
    return res.ok;
  } catch (err) {
    console.error("[StripeWebhook] Telegram notify error:", err);
    return false;
  }
}

/**
 * Stripe doesn't guarantee delivery order, so for some subscriptions an event
 * may be older than what we already know, and Stripe's current state of the
 * subscription is used instead of the event's:
 *
 * - An admin canceled it. A canceled Stripe subscription never comes back, so
 *   a cancel-now can't be undone this way. If Stripe now says a period-end
 *   cancel is off, the member renewed after the admin's cancel (e.g. in the
 *   billing portal): that's an explicit re-subscribe, and the marker is lifted.
 * - The event names a different plan from ours (a plan change, or an older
 *   event arriving after one): a pre-switch "Hot Desk" event must not bring a
 *   desk back after a desk → daily switch landed.
 * - The subscription has, or ever had, a desk → daily switch, or carries a
 *   schedule: its landing may be half done, recorded or not.
 */
async function currentStateFor(admin: ServiceClient, sub: Stripe.Subscription): Promise<Stripe.Subscription> {
  const { data: row, error } = await admin
    .from("subscriptions")
    .select("id, admin_cancel_mode, plan_key, pending_plan_key, landed_schedule_id")
    .eq("stripe_subscription_id", sub.id)
    .maybeSingle();
  if (error) throw error;
  if (!row) return sub;
  if (row.admin_cancel_mode) {
    const current = await getStripe().subscriptions.retrieve(sub.id);
    if (current.status !== "canceled" && !current.cancel_at_period_end) {
      const { error: liftError } = await admin
        .from("subscriptions")
        .update({ admin_canceled_at: null, admin_canceled_by: null, admin_cancel_reason: null, admin_cancel_mode: null, admin_cancel_ends_at: null, admin_cancel_audit_id: null })
        .eq("stripe_subscription_id", sub.id)
        .eq("admin_cancel_mode", "period_end");
      if (liftError) throw liftError;
    }
    return current;
  }
  const stalePlan = row.plan_key !== sub.metadata?.plan_key;
  if (stalePlan || row.pending_plan_key || row.landed_schedule_id || scheduleIdOf(sub)) return getStripe().subscriptions.retrieve(sub.id);
  // A subscription that has (or had) a plan switch: any event may predate a
  // landing whose record never committed (a switch Stripe accepted but that
  // wasn't recorded, or a mirror that failed after the desk was ended), and
  // the local row can say "desk, nothing pending". Stripe's state decides.
  const { data: op, error: opError } = await admin.from("plan_switch_operations").select("id").eq("subscription_id", row.id).limit(1).maybeSingle();
  if (opError) throw opError;
  return op ? getStripe().subscriptions.retrieve(sub.id) : sub;
}

export type PrevRow = { status: string; cancel_at_period_end: boolean; past_due_since: string | null } | null;

/**
 * Mirror a subscription event and apply its access effects. Deliveries can
 * arrive out of order and at once, so everything from reading Stripe's state
 * to granting access runs inside one PIN-writer reservation: deliveries go one
 * at a time, each judging freshness (currentStateFor) against the row the
 * previous one left. An older "Hot Desk" event can then never write the desk
 * back, or its door code, after a newer daily event landed. Messages and
 * emails go out after the reservation is released.
 */
export async function upsertSubscription(
  admin: ServiceClient,
  event: Stripe.Subscription,
  { isNew }: { isNew: boolean },
): Promise<{ memberId: number; sub: Stripe.Subscription; prev: PrevRow; alertError: unknown }> {
  // Stripe I/O for the event's own discounts happens before the reservation;
  // only a stale event (rare) is resolved again inside it.
  const eventNet = await resolveSubscriptionNet(event, listCentsOf(event));
  const ended: LandedMove[] = [];
  const synced = await withLockWriter(admin, () => syncSubscription(admin, event, eventNet, (move) => ended.push(move)), "Stripe subscription sync")
    .catch(async (cause) => {
      // The desk is already ended, so the retry finds nothing to end and wouldn't say so: say it now, above all when the
      // door didn't clear.
      for (const move of ended) if (!move.landsAgain) await announceSwitchLanded(move);
      throw cause;
    });
  const { sub, member, plan, planKey, monthlyCents, local, landedMove, activation } = synced;

  // Only our own schedule (landed_schedule_id): one an admin made in the dashboard is theirs to manage.
  // A failed release stays recorded; this event's retry or the billing cron releases it.
  if (local) {
    const released = await releaseLandedSchedule(admin, local.id).catch((cause) => {
      console.error(`[StripeWebhook] Releasing the landed schedule of subscription ${local.id} failed:`, cause);
      return false;
    });
    if (!released) console.error(`[StripeWebhook] The landed schedule of subscription ${local.id} is still attached; the billing cron retries it.`);
  }
  if (landedMove) await announceSwitchLanded(landedMove);
  // Not recorded: the event must run again. A new membership's does before it is announced; an update's caller throws this
  // once its own messages are out, since the next run sees no change to report.
  let alertError: unknown = null;
  if (synced.paidBesideSubsidy) {
    await flagPaidBesideSubsidy(admin, sub, { member, planKey, monthlyCents, ...synced.paidBesideSubsidy }).catch((cause) => {
      console.error("[StripeWebhook] Paid-beside-subsidy alert not recorded:", cause);
      alertError = cause;
    });
    if (alertError && isNew) throw alertError;
  }
  if (activation && isNew) await announceNewMember(admin, sub, { member, plan, planKey, monthlyCents, activation });
  return { memberId: member.id, sub, prev: synced.prev, alertError };
}

/** A desk → daily switch that landed: who moved, from what to what, and what the door did. */
type LandedMove = { landed: SwitchLanded; name: string; slot: number | null; from: string; to: string; monthlyCents: number; /** A retry would land it again (a subsidy kept the desk, no switch was consumed). */ landsAgain: boolean };

async function announceSwitchLanded({ landed, name, slot, from, to, monthlyCents }: LandedMove) {
  const at = slot ? `slot ${slot}` : "their slot";
  const door = landed.lockRevokeFailed
    ? `\n\n⚠️ *Action needed:* the locks didn't confirm clearing ${at}: their old code may still open the door. Clear ${at} under Quarantined slots on /admin/access; if it isn't listed there, save them as Day Pass on their member page, which clears it.`
    : landed.revokedSlot
      ? `\n\n🔒 Cleared desk PIN slot ${landed.revokedSlot} on every lock.`
      : "";
  await notifyTelegram(
    `🔁 ${escapeTelegramMarkdown(name)} moved from ${escapeTelegramMarkdown(planLabel(from))} to ${escapeTelegramMarkdown(planLabel(to))} ($${monthlyCents / 100}/mo).${door}`,
    { silent: !landed.lockRevokeFailed },
  );
}

/** Stripe v20 reports the actual recurring amount on the SubscriptionItem's price. */
function listCentsOf(sub: Stripe.Subscription): number {
  return sub.items.data[0]?.price?.unit_amount ?? parseInt(sub.metadata?.monthly_cents ?? "0", 10);
}

/** The part of upsertSubscription that runs under the reservation. `onLanded` hears of an ended desk at once: a later step may still throw. */
async function syncSubscription(
  admin: ServiceClient,
  event: Stripe.Subscription,
  eventNet: Awaited<ReturnType<typeof resolveSubscriptionNet>>,
  onLanded: (move: LandedMove) => void,
) {
  const sub = await currentStateFor(admin, event);
  const { data: prev } = await admin
    .from("subscriptions")
    .select("status, cancel_at_period_end, past_due_since")
    .eq("stripe_subscription_id", sub.id)
    .maybeSingle();

  // Plan key comes from metadata set at checkout creation. No fallback — if
  // metadata is missing, something's wrong with how the sub was created
  // (likely created manually in Stripe Dashboard, not via our admin flow).
  const planKey = sub.metadata?.plan_key;
  if (!planKey) {
    throw new WebhookDataError(`subscription ${sub.id} has no plan_key in metadata`);
  }
  const plan = getPlan(planKey);
  if (!plan) {
    throw new WebhookDataError(`subscription ${sub.id} has unknown plan_key "${planKey}"`);
  }

  const item = sub.items.data[0];
  const priceId = item?.price?.id ?? "";
  const monthlyCents = listCentsOf(sub);

  // Resolve member by Stripe customer ID
  const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer.id;
  let { data: member } = await admin
    .from("members")
    .select("id, name, email, day_passes_balance, supabase_user_id, pin_code_slot")
    .eq("stripe_customer_id", customerId)
    .maybeSingle();

  // Fallback: lookup by metadata.member_id (set in createApprovalCheckoutSession)
  if (!member && sub.metadata?.member_id) {
    const memberId = parseInt(sub.metadata.member_id, 10);
    if (Number.isFinite(memberId)) {
      const { data: m } = await admin
        .from("members")
        .select("id, name, email, day_passes_balance, supabase_user_id, pin_code_slot")
        .eq("id", memberId)
        .maybeSingle();
      if (m) {
        member = m;
        // Backfill customer ID
        await admin
          .from("members")
          .update({ stripe_customer_id: customerId })
          .eq("id", m.id);
      }
    }
  }

  if (!member) {
    throw new WebhookDataError(
      `subscription ${sub.id} has no resolvable member (customer ${customerId})`,
    );
  }

  // Stripe is the source of truth for what's actually charging (checkout
  // promo codes live on sub.discounts; webhook payloads usually send IDs
  // so we retrieve+expand). Application snapshot is the fallback for the
  // note/duration columns when Stripe has no currently-active coupon.
  const net = sub === event ? eventNet : await resolveSubscriptionNet(sub, monthlyCents);

  let discountSnapshot: {
    cents: number | null;
    duration: "forever" | "repeating" | null;
    months: number | null;
    note: string | null;
  } = { cents: null, duration: null, months: null, note: null };
  if (net.offCents != null && net.offCents > 0) {
    discountSnapshot = {
      cents: net.offCents,
      duration: net.duration === "once" ? null : net.duration,
      months: net.durationMonths,
      note: net.note,
    };
  } else {
    const appIdStr = sub.metadata?.application_id;
    if (appIdStr) {
      const appId = parseInt(appIdStr, 10);
      if (Number.isFinite(appId)) {
        const { data: app } = await admin
          .from("applications")
          .select("discount_cents, discount_duration, discount_months, discount_note")
          .eq("id", appId)
          .maybeSingle();
        if (app) {
          discountSnapshot = {
            cents: app.discount_cents,
            duration: app.discount_duration,
            months: app.discount_months,
            note: app.discount_note,
          };
        }
      }
    }
  }

  // Leaving a desk (a desk → daily switch landing at the period boundary, or a
  // change made at Stripe): end desk access before recording the new plan, so
  // a failure here fails the event and Stripe's redelivery runs it again.
  const { data: local, error: localError } = await admin
    .from("subscriptions")
    .select("id, plan_key, pending_plan_key, pending_plan_schedule_id")
    .eq("stripe_subscription_id", sub.id)
    .maybeSingle();
  if (localError) throw localError;
  const leavingDesk = !!local && isDeskPlan(local.plan_key) && !isDeskPlan(planKey);
  const switchLanded: SwitchLanded | null = leavingDesk && local
    ? await endDeskAccessForSwitch(admin, {
      subscriptionId: local.id, memberId: member.id, rail: "stripe", from: local.plan_key, to: planKey,
    })
    : null;
  const landedMove: LandedMove | null = switchLanded && local
    ? { landed: switchLanded, name: member.name, slot: member.pin_code_slot, from: local.plan_key, to: planKey, monthlyCents, landsAgain: !!switchLanded.keptBySubsidy && !local.pending_plan_key }
    : null;
  if (landedMove) onLanded(landedMove);
  // The pending switch is done (landed), or gone (its schedule was released at Stripe).
  const clearPending = !!local?.pending_plan_key &&
    (leavingDesk || local.pending_plan_key === planKey || scheduleIdOf(sub) !== local.pending_plan_schedule_id);

  const status = sub.status as StripeSubscriptionStatus;
  // Stripe v20 moved current_period_end to the SubscriptionItem (per-item billing periods)
  const periodEndUnix = sub.items.data[0]?.current_period_end;
  const currentPeriodEnd = periodEndUnix ? new Date(periodEndUnix * 1000).toISOString() : null;

  const row = {
    member_id: member.id,
    stripe_subscription_id: sub.id,
    stripe_customer_id: customerId,
    stripe_price_id: priceId,
    plan_key: planKey,
    monthly_cents: monthlyCents,
    net_cents: net.netCents,
    status,
    current_period_end: currentPeriodEnd,
    cancel_at_period_end: sub.cancel_at_period_end,
    canceled_at: sub.canceled_at ? new Date(sub.canceled_at * 1000).toISOString() : null,
    discount_cents: discountSnapshot.cents,
    discount_duration: discountSnapshot.duration,
    discount_months: discountSnapshot.months,
    discount_note: discountSnapshot.note,
    ...(clearPending ? { pending_plan_key: null, pending_plan_at: null, pending_plan_from: null, pending_plan_schedule_id: null } : {}),
  };

  const { error: upsertError } = await admin.from("subscriptions").upsert(row, { onConflict: "stripe_subscription_id" });
  if (upsertError) throw upsertError;

  // Side effects: only grant access when status flips to active/trialing.
  // Re-read the row: an admin cancel that committed after this event was read
  // must win (it ends access under the same reservation, and its marker keeps
  // the row ended).
  let activation: Awaited<ReturnType<typeof activateMembershipAccess>> | null = null;
  let paidBesideSubsidy: { subscriptionId: number; subsidyPlanKey: string } | null = null;
  if (isActiveStatus(status)) {
    const { data: current, error: currentError } = await admin
      .from("subscriptions")
      .select("id, status, admin_cancel_mode, created_at")
      .eq("stripe_subscription_id", sub.id)
      .single();
    if (currentError) throw currentError;
    if (isActiveStatus(current.status) && current.admin_cancel_mode !== "now") {
      activation = await activateMembershipAccess(admin, {
        memberId: member.id,
        currentPinSlot: member.pin_code_slot,
        grantsMemberType: plan.grantsMemberType,
      });
      // A card membership that began after a live subsidy. (An older one is what a subsidy replaces: its admin cancel ends it.)
      const subsidy = await liveSubsidizedDesk(admin, member.id);
      if (subsidy && Date.parse(current.created_at) > Date.parse(subsidy.createdAt)) {
        paidBesideSubsidy = { subscriptionId: current.id, subsidyPlanKey: subsidy.planKey };
      }
    }
  }
  if (activation) {
    // Clear any stale past_due_since on grant
    await admin
      .from("subscriptions")
      .update({ past_due_since: null, access_disabled_at: null })
      .eq("stripe_subscription_id", sub.id);
  }
  return { sub, prev: prev as PrevRow, member, plan, planKey, monthlyCents, local, landedMove, activation, paidBesideSubsidy };
}

type Synced = Awaited<ReturnType<typeof syncSubscription>>;

const ALERT_PENDING = "paid_beside_subsidy_pending";
/** An alert still pending this long after it was claimed failed or died: the next one to look sends it. */
const ALERT_STALE_MS = 5 * 60 * 1000;
type PaidBeside = { subscription_id: number; stripe_subscription_id: string; plan_key: string; monthly_cents: number; subsidy_plan_key: string; seen_at: string };

/**
 * Someone the hub subsidizes has just paid by card too (migration 083: a checkout link sent before the subsidy). The
 * paid row is recorded as Stripe has it and the subsidy keeps their desk (membershipLifecycle), so nothing is lost; which
 * one ends, and any refund, is an admin's call. Said once per subscription: the audit row, unique per subscription, is
 * written first as pending, so of several events at once only the one that wrote it sends. It is renamed
 * `paid_beside_subsidy` only when Telegram took the message; until then later events and the billing cron try again (so
 * an answer lost on its way back means a second message, never none).
 */
async function flagPaidBesideSubsidy(
  admin: ServiceClient,
  sub: Stripe.Subscription,
  { member, planKey, monthlyCents, subscriptionId, subsidyPlanKey }: Pick<Synced, "member" | "planKey" | "monthlyCents"> & NonNullable<Synced["paidBesideSubsidy"]>,
) {
  const payload: PaidBeside = { subscription_id: subscriptionId, stripe_subscription_id: sub.id, plan_key: planKey, monthly_cents: monthlyCents, subsidy_plan_key: subsidyPlanKey, seen_at: new Date().toISOString() };
  const { data: row, error } = await admin.from("admin_actions").insert({
    action: ALERT_PENDING, target_table: "members", target_id: String(member.id),
    idempotency_key: `paid-beside-subsidy:${sub.id}`, payload, created_at: payload.seen_at,
  }).select("id").single();
  // From here the pending row is the reminder: a failure to send must not fail the event.
  const later = (cause: unknown) => console.error("[StripeWebhook] Paid-beside-subsidy alert not sent yet:", cause);
  if (error?.code === "23505") { await sweepPaidBesideSubsidy(admin, sub.id).catch(later); return; }
  if (error) throw error; // not recorded, not said: Stripe sends the event again
  console.warn(`[StripeWebhook] Subscription ${subscriptionId} (member ${member.id}) is paid beside a live subsidy.`);
  await sendPaidBesideAlert(admin, row.id, member.id, payload).catch(later);
}

async function sendPaidBesideAlert(admin: ServiceClient, actionId: number, memberId: number, p: PaidBeside): Promise<boolean> {
  const { data: member, error: memberError } = await admin.from("members").select("name").eq("id", memberId).maybeSingle();
  if (memberError) throw memberError;
  const sent = await notifyTelegram(
    `⚠️ *Action needed:* ${escapeTelegramMarkdown(member?.name ?? "A member")} now pays for ${escapeTelegramMarkdown(planLabel(p.plan_key))} ($${p.monthly_cents / 100}/mo) while the hub already covers their ${escapeTelegramMarkdown(planLabel(p.subsidy_plan_key))}. Their desk is unchanged. Keep one and end the other on their admin page: ${siteBase()}/admin/members/${memberId}`,
  );
  if (sent) await settlePaidBesideAlert(admin, actionId, p.seen_at, "paid_beside_subsidy");
  return sent;
}

async function settlePaidBesideAlert(admin: ServiceClient, actionId: number, seenAt: string, action: "paid_beside_subsidy" | "paid_beside_subsidy_dropped") {
  const { error } = await admin.from("admin_actions").update({ action, created_at: seenAt }).eq("id", actionId).eq("action", ALERT_PENDING);
  if (error) throw error;
}

/** Send the alerts above that didn't go out (Telegram down or not set up, or the request died). The billing cron
 *  runs it for all, a Stripe event for its own subscription. Stops at the first that fails: Telegram is down for the rest too. */
export async function sweepPaidBesideSubsidy(admin: ServiceClient, stripeSubscriptionId?: string): Promise<{ sent: number; failed: boolean }> {
  let pending = admin.from("admin_actions").select("id, target_id, payload, created_at")
    .eq("action", ALERT_PENDING).lt("created_at", new Date(Date.now() - ALERT_STALE_MS).toISOString());
  if (stripeSubscriptionId) pending = pending.eq("idempotency_key", `paid-beside-subsidy:${stripeSubscriptionId}`);
  const { data, error } = await pending.order("created_at"); // no limit: skipped rows would fill it
  if (error) throw error;
  let sent = 0;
  for (const row of (data ?? []) as { id: number; target_id: string; payload: PaidBeside; created_at: string }[]) {
    const memberId = Number(row.target_id);
    const { data: paid, error: paidError } = await admin.from("subscriptions")
      .select("status, plan_key, monthly_cents, cancel_at_period_end, admin_cancel_mode").eq("id", row.payload.subscription_id).maybeSingle();
    if (paidError) throw paidError;
    const subsidy = await liveSubsidizedDesk(admin, memberId);
    if (!paid || !subsidy || paid.status === "canceled" || paid.status === "incomplete_expired") {
      await settlePaidBesideAlert(admin, row.id, row.payload.seen_at, "paid_beside_subsidy_dropped"); // one has ended: nothing left to ask
      continue;
    }
    if (!isActiveStatus(paid.status) || paid.cancel_at_period_end || paid.admin_cancel_mode) continue; // past due or on its way out: ask only if they pay on
    // One sender: until it is settled created_at says when the current try began, so taking it is one conditional write.
    const { data: taken, error: takeError } = await admin.from("admin_actions").update({ created_at: new Date().toISOString() })
      .eq("id", row.id).eq("action", ALERT_PENDING).eq("created_at", row.created_at).select("id");
    if (takeError) throw takeError;
    if (!taken?.length) continue;
    // What they pay and have now, not when the overlap began.
    const now = { ...row.payload, plan_key: paid.plan_key, monthly_cents: paid.monthly_cents, subsidy_plan_key: subsidy.planKey };
    if (await sendPaidBesideAlert(admin, row.id, memberId, now)) sent += 1;
    else return { sent, failed: true };
  }
  return { sent, failed: false };
}

const siteBase = () => process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, "") ?? "https://regenhub.xyz";

/** First-time activation side effects (new subscription, not a status flap). */
async function announceNewMember(
  admin: ServiceClient,
  sub: Stripe.Subscription,
  { member, plan, planKey, monthlyCents, activation }: Pick<Synced, "member" | "plan" | "planKey" | "monthlyCents"> & { activation: NonNullable<Synced["activation"]> },
) {
  const autoAllocatedSlot = activation.autoAllocatedSlot;
  const autoAllocationFailure = activation.autoAllocationFailure;
  // Mark the originating application complete (if there was one)
  if (sub.metadata?.application_id) {
    const appId = parseInt(sub.metadata.application_id, 10);
    if (Number.isFinite(appId)) {
      await admin
        .from("applications")
        .update({ checkout_completed_at: new Date().toISOString() })
        .eq("id", appId);
    }
  }

  // If this new subscriber has no auth account yet (self-serve signup
  // without prior login), send a magic link so they can claim their
  // portal. Mirrors first-time day-pass buyer flow.
  if (!member.supabase_user_id && member.email) {
    const baseUrl =
      process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, "") ?? "https://regenhub.xyz";
    const { error: otpErr } = await admin.auth.signInWithOtp({
      email: member.email,
      options: {
        emailRedirectTo: `${baseUrl}/auth/callback?next=/portal`,
        shouldCreateUser: true,
      },
    });
    if (otpErr) console.error("[Webhook] OTP send failed:", otpErr);
  }

  const passesNote =
    member.day_passes_balance > 0
      ? ` (${member.day_passes_balance} guest passes carried forward)`
      : "";
  const source = sub.metadata?.source ? ` · via ${escapeTelegramMarkdown(sub.metadata.source)}` : "";
  const slotNote = autoAllocatedSlot
    ? `\n\n🔑 Auto-allocated PIN slot ${autoAllocatedSlot} + pushed to lock.`
    : "";
  const failNote = autoAllocationFailure
    ? `\n\n⚠️ *Action needed:* ${escapeTelegramMarkdown(autoAllocationFailure)}. Run Lock Sync from /admin/access.`
    : "";
  // Not bold: Telegram ignores escapes inside an entity, so an escaped name there loses the message or shows its backslashes.
  await notifyTelegram(
    `🎉 *New member!*\n\n${escapeTelegramMarkdown(member.name)} is now on ${escapeTelegramMarkdown(planLabel(planKey))} ($${monthlyCents / 100}/mo)${passesNote}${source}.${slotNote}${failNote}`,
  );

  // Welcome the member themselves — the group celebrated, but until now
  // the person who just paid heard nothing directly.
  if (member.email) {
    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "https://regenhub.xyz";
    const isDeskTier =
      plan.grantsMemberType === "cold_desk" || plan.grantsMemberType === "hot_desk";
    const tpl = welcomeNewMemberEmail({
      name: member.name,
      planLabel: planLabel(planKey),
      monthlyDollars: monthlyCents / 100,
      isDeskTier,
      siteUrl,
    });
    sendEmail({ kind: "welcome", to: member.email, subject: tpl.subject, html: tpl.html, text: tpl.text })
      .catch((err) => console.error("[Webhook] Welcome email failed:", err));
  }
}
