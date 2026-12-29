import type Stripe from "stripe";
import { quarantinedSlots } from "@regenhub/shared";
import { withLockWriterOutcome } from "@/lib/lockWriter";
import type { createServiceClient } from "@/lib/supabase/admin";
import { getStripe, isStripeConfigured } from "@/lib/stripe";
import { AuditAction, logAction } from "@/lib/auditLog";
import { activateMembershipAccess } from "@/lib/membershipLifecycle";
import { reconcileOnchainAccess } from "@/lib/onchain/verifyPayment";
import { getPlan } from "@/lib/plans";
import type { PlanKey } from "@/lib/supabase/types";
import { isLiveSubscription } from "@/lib/subscriptionStatus";
import { REASON_MAX, REASON_MIN, normalizeReason } from "@/lib/scoreboardActionKinds";
import { PAST_DUE_CARD } from "@/lib/invoiceWaiveWords";

/**
 * "Waive open invoice" (T-1513): an admin forgives ONE stray or overdue open invoice, on either rail, without
 * cancelling or subsidizing the membership. The one implementation: the member page's route
 * (/api/admin/members/[id]/waive-invoice) and the MCP's waive_invoice / void_stripe_invoice both call waiveInvoice.
 *
 * USDC: migration 085's waive_onchain_invoice voids the invoice, moves the period on when it was the current renewal
 * (so billing carries on), clears past due when nothing else is overdue, and writes the invoice_waived row, in one
 * transaction. If the past-due sweep had already taken the door, it is given back here with the same call a credit
 * makes (reconcileOnchainAccess).
 *
 * Card: Stripe's `void` (zero-value, terminal, keeps the paper trail), as the admin cancel and the old MCP tool do.
 * Not `mark_uncollectible`: forgiving isn't bad debt. Per Stripe's docs a void doesn't change the subscription's
 * status, so Stripe (and our mirrored status) may read past_due until the next paid invoice; locally the grace
 * clock (past_due_since) is cleared when no other open invoice remains, so the sweep doesn't fire, and a door the
 * sweep took is given back. UNVERIFIED against Stripe: void the latest invoice of a past_due subscription in test
 * mode and record its status and events before relying on this; if Stripe keeps it past_due and retries, switch the
 * latest-invoice case to markUncollectible.
 *
 * Either rail runs under one hold of the door-code writer, as the past-due sweep does, from before the clock stops to
 * the door's return. A busy writer throws LockWriterBusyError with nothing changed.
 */

type ServiceClient = ReturnType<typeof createServiceClient>;

export type WaiveRail = "stripe" | "onchain";

export type WaiveInput = {
  /** The member whose page this is: the invoice must be theirs (else 404). Null only from the MCP, which names an invoice alone. */
  memberId: number | null;
  rail: WaiveRail;
  /** A Stripe invoice id (in_…) or a USDC invoice id. */
  invoiceId: string | number;
  /** The admin's member id. */
  actor: number;
  reason: string;
};

export type WaiveResult = {
  outcome: "voided" | "already_void";
  rail: WaiveRail;
  invoiceId: string;
  memberId: number | null;
  amountCents: number | null;
  /** USDC: the waived invoice was the current renewal, so the period moved on and the next one will be billed. */
  periodAdvanced: boolean;
  /** The grace clock stopped (USDC: back to active as well). */
  pastDueCleared: boolean;
  /** Another unpaid invoice is still overdue, so the membership stays past due. */
  otherOverdue: boolean;
  /** The past-due sweep had taken the door and it was given back. */
  doorRestored: boolean;
  /** Things the admin should know (a door that couldn't be given back, an audit row that couldn't be written). */
  warnings: string[];
};

export class WaiveInvoiceError extends Error {
  /** `unclear`: Stripe may have voided it all the same. */
  constructor(message: string, readonly status: 400 | 404 | 409 | 502 | 503, readonly unclear = false) {
    super(message);
    this.name = "WaiveInvoiceError";
  }
}

const NOT_YOURS = "No such open invoice for this member.";
/** A card invoice open longer than this without a try still counts as owed. */
const OPEN_GRACE_SECONDS = 24 * 60 * 60;
/** Stripe calls made while holding the door-code writer: a slow Stripe mustn't hold up everyone's door codes. */
const STRIPE_UNDER_WRITER = { timeout: 15_000, maxNetworkRetries: 1 };

/** The route's body: { rail, invoice_id, reason }. The reason is one line, 3–400 characters (as Not relevant's). */
export function parseWaiveRequest(body: unknown):
  | { ok: true; rail: WaiveRail; invoiceId: string | number; reason: string }
  | { ok: false; error: string } {
  const b = (body && typeof body === "object" ? body : {}) as { rail?: unknown; invoice_id?: unknown; reason?: unknown };
  if (b.rail !== "stripe" && b.rail !== "onchain") return { ok: false, error: "rail must be stripe or onchain." };
  let invoiceId: string | number;
  if (b.rail === "stripe") {
    if (typeof b.invoice_id !== "string" || !/^in_[A-Za-z0-9]+$/.test(b.invoice_id)) return { ok: false, error: "invoice_id must be a Stripe invoice id (in_…)." };
    invoiceId = b.invoice_id;
  } else {
    const n = typeof b.invoice_id === "string" && /^\d+$/.test(b.invoice_id) ? Number(b.invoice_id) : b.invoice_id;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) return { ok: false, error: "invoice_id must be a USDC invoice number." };
    invoiceId = n;
  }
  if (typeof b.reason !== "string") return { ok: false, error: "Say why it's being waived." };
  const reason = normalizeReason(b.reason);
  if (reason.length < REASON_MIN) return { ok: false, error: `Say why it's being waived (at least ${REASON_MIN} characters).` };
  if (reason.length > REASON_MAX) return { ok: false, error: `Keep the reason under ${REASON_MAX} characters.` };
  return { ok: true, rail: b.rail, invoiceId, reason };
}

export async function waiveInvoice(admin: ServiceClient, input: WaiveInput): Promise<WaiveResult> {
  const reason = normalizeReason(input.reason);
  if (reason.length < REASON_MIN || reason.length > REASON_MAX) {
    throw new WaiveInvoiceError(`A waive needs a reason of ${REASON_MIN} to ${REASON_MAX} characters.`, 400);
  }
  return input.rail === "onchain"
    ? waiveOnchain(admin, { ...input, reason })
    : waiveStripe(admin, { ...input, reason });
}

// ── USDC ─────────────────────────────────────────────────────

type OnchainWaive = {
  outcome: "voided" | "already_void" | "in_flight" | "cancel_running" | "not_payable" | "not_membership" | "not_found";
  invoice_id: number; member_id?: number; subscription_id?: number; amount_cents?: number; invoice_status?: string;
  period_advanced?: boolean; past_due_cleared?: boolean; access_was_disabled?: boolean; other_overdue?: boolean; audit_id?: number;
};

async function waiveOnchain(admin: ServiceClient, input: WaiveInput): Promise<WaiveResult> {
  const invoiceId = Number(input.invoiceId);
  if (!Number.isSafeInteger(invoiceId) || invoiceId <= 0) throw new WaiveInvoiceError(NOT_YOURS, 404);
  // Whose it is, before anything changes (an invoice's member never changes).
  const { data: owner, error: ownerError } = await admin.from("onchain_invoices").select("id, member_id").eq("id", invoiceId).maybeSingle();
  if (ownerError) throw ownerError;
  if (!owner || (input.memberId != null && owner.member_id !== input.memberId)) throw new WaiveInvoiceError(NOT_YOURS, 404);

  // The past-due sweep takes a door under this same writer: hold it from before the past-due clock stops until the
  // door is given back, so the sweep has either finished (and its stamp is read) or sees the invoice waived.
  return withLockWriterOutcome(admin, () => waiveOnchainReserved(admin, { ...input, invoiceId }, owner.member_id), "Invoice waive");
}

async function waiveOnchainReserved(admin: ServiceClient, input: WaiveInput & { invoiceId: number }, ownerId: number): Promise<WaiveResult> {
  const { invoiceId } = input;
  const { data, error } = await admin.rpc("waive_onchain_invoice", { p_invoice_id: invoiceId, p_actor: input.actor, p_reason: input.reason });
  if (error) {
    if (/waive_onchain_invoice/.test(error.message) && /not find|does not exist|not found/i.test(error.message)) {
      throw new WaiveInvoiceError("Waiving a USDC invoice starts once migration 085 runs.", 503);
    }
    throw error;
  }
  const r = data as OnchainWaive;
  switch (r.outcome) {
    case "not_found": throw new WaiveInvoiceError(NOT_YOURS, 404);
    case "not_membership": throw new WaiveInvoiceError("That's a USDC day pass; an unpaid one expires on its own within the hour.", 409);
    case "cancel_running": throw new WaiveInvoiceError("A cancellation of this membership is still running; it settles its own invoices.", 409);
    case "in_flight": throw new WaiveInvoiceError("A payment for this invoice is on its way, so it can't be waived now. Check again once it settles.", 409);
    case "not_payable": throw new WaiveInvoiceError(`Invoice #${invoiceId} is ${r.invoice_status ?? "not open"}; only an open invoice can be waived.`, 409);
  }

  const result: WaiveResult = {
    outcome: r.outcome, rail: "onchain", invoiceId: String(invoiceId), memberId: r.member_id ?? ownerId,
    amountCents: r.amount_cents ?? null, periodAdvanced: !!r.period_advanced, pastDueCleared: !!r.past_due_cleared,
    otherOverdue: !!r.other_overdue, doorRestored: false, warnings: [],
  };
  if (r.subscription_id == null || result.memberId == null) return result;
  let auditId = r.audit_id ?? null;
  if (r.outcome === "already_void") {
    // A waive that stopped before its door step leaves the row active but still stamped: finish that one.
    const { data: sub, error: subError } = await admin.from("subscriptions").select("status, access_disabled_at").eq("id", r.subscription_id).single();
    if (subError) throw subError;
    if (sub.status !== "active" || !sub.access_disabled_at) return result;
    const { data: audit, error: auditError } = await admin.from("admin_actions").select("id, payload").eq("action", AuditAction.INVOICE_WAIVED)
      .eq("target_id", String(result.memberId)).order("id", { ascending: false });
    if (auditError) throw auditError;
    auditId = (audit ?? []).find((a) => (a.payload as { invoice_id?: unknown } | null)?.invoice_id === invoiceId)?.id ?? null;
    if (auditId == null) return result; // voided some other way
  } else if (!r.access_was_disabled) return result;

  // The sweep had taken the door: give it back the way a credit does, then stop counting it as taken.
  const memberId = result.memberId;
  const subscriptionId = r.subscription_id;
  try {
    const entitled = await reconcileOnchainAccess(admin, { memberId, subscriptionId });
    if (entitled) {
      const { error: clearError } = await admin.from("subscriptions").update({ access_disabled_at: null }).eq("id", subscriptionId);
      if (clearError) throw clearError;
    }
    result.doorRestored = entitled && await codeTrusted(admin, memberId, result.warnings);
  } catch (e) {
    console.error("[InvoiceWaive] door restore failed:", e);
    result.warnings.push(`The invoice is waived, but giving the door back didn't finish (${errorText(e)}). Check their desk and door code on the member page.`);
  }
  if (auditId != null) await noteDoor(admin, auditId, result.doorRestored, result.warnings);
  return result;
}

/** Add door_restored to the waive's audit row (written by the SQL before the door step could run). */
async function noteDoor(admin: ServiceClient, auditId: number, restored: boolean, warnings: string[]) {
  const { data, error } = await admin.from("admin_actions").select("payload").eq("id", auditId).maybeSingle();
  const payload = (data?.payload ?? {}) as Record<string, unknown>;
  const { error: updateError } = error ? { error } : await admin.from("admin_actions")
    .update({ payload: { ...payload, door_restored: restored } }).eq("id", auditId);
  if (updateError) warnings.push(`Audit row #${auditId} doesn't say whether the door came back (${restored ? "it did" : "it didn't"}).`);
}

/**
 * The desk is back; is its code? A sweep whose clear the locks didn't confirm leaves the member on their quarantined
 * slot, where the code may be gone from some doors. False then, with what to do. Caller holds the door-code writer.
 */
async function codeTrusted(admin: ServiceClient, memberId: number, warnings: string[]): Promise<boolean> {
  const { data, error } = await admin.from("members").select("pin_code_slot").eq("id", memberId).single();
  if (error) throw error;
  const slot = (data as { pin_code_slot: number | null }).pin_code_slot;
  if (slot == null || !(await quarantinedSlots()).has(slot)) return true;
  warnings.push(`They're back on their desk, but slot ${slot} is quarantined, so their code may not work on every door. Clear it under Quarantined slots on /admin/access, then on their member page save them as Day Pass and back on their desk for a new code.`);
  return false;
}

// ── Card (Stripe) ────────────────────────────────────────────

type LocalCardSub = {
  id: number; member_id: number; status: string; plan_key: string; past_due_since: string | null;
  access_disabled_at: string | null; admin_cancel_mode: string | null;
};

export function stripeInvoiceSubscription(inv: Pick<Stripe.Invoice, "parent">): string | null {
  const sub = inv.parent?.subscription_details?.subscription;
  return typeof sub === "string" ? sub : sub?.id ?? null;
}

const customerOf = (inv: Pick<Stripe.Invoice, "customer">) => (typeof inv.customer === "string" ? inv.customer : inv.customer?.id ?? null);

const isMissing = (e: unknown) => {
  const err = e as { code?: string; statusCode?: number; message?: string };
  return err?.code === "resource_missing" || err?.statusCode === 404 || /No such invoice/i.test(err?.message ?? "");
};

async function waiveStripe(admin: ServiceClient, input: WaiveInput): Promise<WaiveResult> {
  if (!isStripeConfigured()) throw new WaiveInvoiceError("Stripe isn't configured on this deployment.", 503);
  const stripe = getStripe();
  const invoiceId = String(input.invoiceId);
  let inv: Stripe.Invoice;
  try {
    inv = await stripe.invoices.retrieve(invoiceId);
  } catch (e) {
    if (isMissing(e)) throw new WaiveInvoiceError(NOT_YOURS, 404);
    throw new WaiveInvoiceError(`Couldn't read invoice ${invoiceId} from Stripe: ${errorText(e)}. Nothing was changed.`, 502);
  }

  // Asked before the void, so a busy writer refuses with nothing changed; held until the door is settled (as for USDC).
  return withLockWriterOutcome(admin, () => waiveStripeReserved(admin, input, stripe, inv), "Invoice waive");
}

async function waiveStripeReserved(admin: ServiceClient, input: WaiveInput, stripe: Stripe, inv: Stripe.Invoice): Promise<WaiveResult> {
  const invoiceId = String(input.invoiceId);
  // Whose it is: the local subscription it bills, else the member with its Stripe customer.
  const subId = stripeInvoiceSubscription(inv);
  const { data: localData, error: localError } = subId
    ? await admin.from("subscriptions")
      .select("id, member_id, status, plan_key, past_due_since, access_disabled_at, admin_cancel_mode")
      .eq("stripe_subscription_id", subId).maybeSingle()
    : { data: null, error: null };
  if (localError) throw localError;
  const local = localData as LocalCardSub | null;
  let ownerId = local?.member_id ?? null;
  const customer = customerOf(inv);
  if (ownerId == null && customer) {
    // The member row's customer, else a card subscription's (the same ids openCardInvoices lists).
    const [{ data: m, error: mError }, { data: subs, error: sError }] = await Promise.all([
      admin.from("members").select("id").eq("stripe_customer_id", customer),
      admin.from("subscriptions").select("member_id").eq("stripe_customer_id", customer).eq("payment_rail", "stripe"),
    ]);
    if (mError) throw mError;
    if (sError) throw sError;
    const owners = new Set([...((m ?? []) as { id: number }[]).map((r) => r.id), ...((subs ?? []) as { member_id: number }[]).map((r) => r.member_id)]);
    if (input.memberId == null && owners.size > 1) {
      throw new WaiveInvoiceError(`Invoice ${inv.id}'s Stripe customer belongs to more than one member; say which (member_id).`, 409);
    }
    ownerId = input.memberId != null && owners.has(input.memberId) ? input.memberId : owners.size === 1 ? [...owners][0] : null;
  }
  if (input.memberId != null && ownerId !== input.memberId) throw new WaiveInvoiceError(NOT_YOURS, 404);

  const base: WaiveResult = {
    outcome: "already_void", rail: "stripe", invoiceId: inv.id ?? invoiceId, memberId: ownerId, amountCents: inv.amount_due ?? null,
    periodAdvanced: false, pastDueCleared: false, otherOverdue: false, doorRestored: false, warnings: [],
  };
  // Void after a waive here that started and never finished: finish that one. Voided any other way, it isn't ours.
  const unfinished = inv.status === "void" && await hasAudit(admin, startedKey(inv.id!)) && !(await hasAudit(admin, waivedKey(inv.id!)));
  if (inv.status === "void" && !unfinished) return base;
  if (inv.status !== "open" && !unfinished) {
    throw notOpen(inv);
  }
  if (local && isLiveSubscription(local.status) && local.admin_cancel_mode) {
    throw new WaiveInvoiceError("A cancellation of this membership is still running; it settles its own invoices.", 409);
  }
  if (local) {
    const { data: op, error: opError } = await admin.from("admin_cancel_operations").select("id")
      .eq("subscription_id", local.id).is("finished_at", null).limit(1).maybeSingle();
    if (opError) throw opError;
    if (op) throw new WaiveInvoiceError("A cancellation of this membership is still running; it settles its own invoices.", 409);
  }

  if (inv.status === "open") {
    // Written before Stripe is asked, so a void whose answer is lost (or a run that dies) is known as ours next time.
    const start = await logAction({
      action: AuditAction.INVOICE_WAIVE_STARTED,
      actorMemberId: input.actor,
      target: { table: "stripe_invoices", id: inv.id! },
      idempotencyKey: startedKey(inv.id!),
      payload: { rail: "stripe", invoice_id: inv.id, member_id: ownerId, reason: input.reason },
    }, admin);
    const triedBefore = start.reason === "already_recorded";
    if (!start.ok && !triedBefore) throw new WaiveInvoiceError(`Couldn't record the waive (${start.reason}). Nothing was changed.`, 503);
    try {
      // No idempotency key of ours: Stripe would replay a first transient failure for 24h. (The SDK's own retry reuses
      // one it makes per call, so a lost first answer comes back as the void it was.)
      await stripe.invoices.voidInvoice(inv.id!, STRIPE_UNDER_WRITER);
    } catch (e) {
      const now = await stripe.invoices.retrieve(inv.id!, STRIPE_UNDER_WRITER).catch(() => null);
      const unclear = unclearAnswer(e);
      const settled = !!now && now.status !== "open" && now.status !== "void";
      // Not ours after all: this try was refused and there was none before it.
      if (settled || (!unclear && !triedBefore)) {
        const { error } = await admin.from("admin_actions").delete().eq("idempotency_key", startedKey(inv.id!));
        if (error) console.error("[InvoiceWaive] couldn't withdraw the started row:", error.message);
      }
      if (settled) throw notOpen(now);
      if (now?.status === "void") {
        // Someone else voided it a moment ago, or another waive here finished while this one waited for the writer:
        // theirs, not ours to audit. Else ours landed: carry on (as when that can't be read: finishing twice is harmless).
        if ((!unclear && !triedBefore) || await hasAudit(admin, waivedKey(inv.id!)).catch(() => false)) return base;
      } else if (unclear || (triedBefore && !now)) {
        throw new WaiveInvoiceError(`Stripe didn't give a clear answer, so ${inv.id} may have been voided. Waive it again in a minute from the member page, where it stays listed as not finished: that finishes it either way.`, 502, true);
      } else {
        throw new WaiveInvoiceError(`Stripe refused to void ${inv.id}: ${errorText(e)}. Nothing was changed.`, 502);
      }
    }
  }
  const result: WaiveResult = { ...base, outcome: "voided" };

  // The grace clock and the door, for a live subscription of ours. Stripe's own status isn't changed by a void, so
  // the mirrored status is left to the webhook; only our grace clock (past_due_since) stops.
  let accessWasDisabled = false;
  if (local && isLiveSubscription(local.status) && (local.past_due_since || local.status === "past_due" || local.access_disabled_at)) {
    let checked = false;
    try {
      const open = await stripe.invoices.list({ subscription: subId!, status: "open", limit: 100 }, STRIPE_UNDER_WRITER);
      const nowSec = Date.now() / 1000;
      // Overdue: Stripe has tried to collect it, its due date has passed, or it has sat open over a day (collection
      // paused or never attempted). A renewal finalized in the last day and not yet tried isn't owed yet.
      result.otherOverdue = open.data.some((o) => o.id !== inv.id && o.status === "open"
        && ((o.attempt_count ?? 0) > 0 || (o.due_date != null && o.due_date < nowSec) || o.created < nowSec - OPEN_GRACE_SECONDS));
      checked = true;
    } catch (e) {
      result.warnings.push(`Couldn't check the subscription's other open invoices (${errorText(e)}), so the past-due clock was left running.`);
    }
    if (checked && !result.otherOverdue) {
      const { error: clearError } = await admin.from("subscriptions").update({ past_due_since: null }).eq("id", local.id);
      if (clearError) result.warnings.push(`Couldn't stop the past-due clock: ${clearError.message}.`);
      else result.pastDueCleared = true;
      accessWasDisabled = !!local.access_disabled_at;
      if (result.pastDueCleared && accessWasDisabled) {
        try {
          result.doorRestored = await restoreCardDoor(admin, local, result.warnings);
        } catch (e) {
          console.error("[InvoiceWaive] card door restore failed:", e);
          result.warnings.push(`The invoice is waived, but giving the door back didn't finish (${errorText(e)}). Check their desk and door code on the member page.`);
        }
      }
    }
  }

  const logged = await logAction({
    action: AuditAction.INVOICE_WAIVED,
    actorMemberId: input.actor,
    target: ownerId != null ? { table: "members", id: ownerId } : { table: "stripe_invoices", id: inv.id! },
    idempotencyKey: waivedKey(inv.id!),
    payload: {
      rail: "stripe", invoice_id: inv.id, subscription_id: local?.id ?? null, stripe_subscription_id: subId, amount_cents: inv.amount_due,
      reason: input.reason, stripe_action: "void", period_advanced: false, past_due_cleared: result.pastDueCleared,
      other_overdue: result.otherOverdue, access_was_disabled: accessWasDisabled, door_restored: result.doorRestored,
    },
  }, admin);
  if (!logged.ok) result.warnings.push(`Voided at Stripe, but the audit row couldn't be written (${logged.reason}). Note it by hand.`);
  return result;
}

const waivedKey = (invoiceId: string) => `invoice-waived:stripe:${invoiceId}`;

const startedKey = (invoiceId: string) => `invoice-waive-started:stripe:${invoiceId}`;

const notOpen = (inv: Pick<Stripe.Invoice, "id" | "status">) =>
  new WaiveInvoiceError(`Invoice ${inv.id} is ${inv.status}; only an open invoice can be waived.` +
    (inv.status === "paid" ? " A paid invoice needs a refund in the Stripe dashboard." : ""), 409);

async function hasAudit(admin: ServiceClient, key: string): Promise<boolean> {
  const { data, error } = await admin.from("admin_actions").select("id").eq("idempotency_key", key).maybeSingle();
  if (error) throw error;
  return !!data;
}

/** No answer, a fault at Stripe, or a retry it couldn't match: the request may have been carried out. */
function unclearAnswer(e: unknown): boolean {
  const { type, statusCode } = (e ?? {}) as { type?: string; statusCode?: number };
  return ["StripeConnectionError", "StripeAPIError", "StripeIdempotencyError", "StripeRateLimitError"].includes(type ?? "") || statusCode === 409;
}

/** Give back a door the sweep took. Caller holds the door-code writer. False (with a warning) when a cancel won meanwhile. */
async function restoreCardDoor(admin: ServiceClient, local: LocalCardSub, warnings: string[]): Promise<boolean> {
  // Read again: a cancel is recorded without the writer, and one committed since the first read wins.
  const { data: now, error: nowError } = await admin.from("subscriptions")
    .select("status, plan_key, admin_cancel_mode").eq("id", local.id).single();
  if (nowError) throw nowError;
  const row = now as { status: string; plan_key: string; admin_cancel_mode: string | null };
  if (!isLiveSubscription(row.status) || row.admin_cancel_mode) {
    warnings.push("The membership was cancelled meanwhile, so the door wasn't given back.");
    return false;
  }
  const { data: member, error: memberError } = await admin.from("members").select("pin_code_slot").eq("id", local.member_id).single();
  if (memberError) throw memberError;
  const activation = await activateMembershipAccess(admin, {
    memberId: local.member_id,
    currentPinSlot: (member as { pin_code_slot: number | null }).pin_code_slot,
    grantsMemberType: getPlan(row.plan_key as PlanKey)?.grantsMemberType ?? null,
  });
  if (activation.autoAllocationFailure) throw new Error(activation.autoAllocationFailure);
  const { error: accessError } = await admin.from("subscriptions").update({ access_disabled_at: null }).eq("id", local.id);
  if (accessError) throw accessError;
  return codeTrusted(admin, local.member_id, warnings);
}

// ── open card invoices, for the member page ──────────────────

export type OpenCardInvoice = {
  id: string; number: string | null; amountCents: number; created: number; dueDate: number | null; attempts: number;
  subscriptionId: string | null;
  /** A waive here that Stripe may have carried out but that never finished: waiving it again does. */
  unfinished?: true;
};

/** The member's open Stripe invoices (their customer ids, from the member row and their card subscriptions), and any void one whose waive isn't finished. */
export async function openCardInvoices(admin: ServiceClient, memberId: number): Promise<OpenCardInvoice[]> {
  if (!isStripeConfigured()) return [];
  const [{ data: member, error: mError }, { data: subs, error: sError }] = await Promise.all([
    admin.from("members").select("stripe_customer_id").eq("id", memberId).maybeSingle(),
    admin.from("subscriptions").select("stripe_customer_id").eq("member_id", memberId).eq("payment_rail", "stripe"),
  ]);
  if (mError) throw mError;
  if (sError) throw sError;
  const customers = new Set<string>();
  const own = (member as { stripe_customer_id: string | null } | null)?.stripe_customer_id;
  if (own) customers.add(own);
  for (const s of (subs ?? []) as { stripe_customer_id: string | null }[]) if (s.stripe_customer_id) customers.add(s.stripe_customer_id);
  const stripe = getStripe();
  const out: OpenCardInvoice[] = [];
  const add = (inv: Stripe.Invoice, unfinished?: true) => out.push({
    id: inv.id!, number: inv.number ?? null, amountCents: inv.amount_due, created: inv.created, dueDate: inv.due_date ?? null,
    attempts: inv.attempt_count ?? 0, subscriptionId: stripeInvoiceSubscription(inv), ...(unfinished ? { unfinished } : {}),
  });
  for (const customer of customers) {
    const page = await stripe.invoices.list({ customer, status: "open", limit: 24 });
    for (const inv of page.data) {
      if (inv.status !== "open" || !inv.id) continue;
      add(inv);
    }
  }
  for (const id of await unfinishedCardWaives(admin, memberId)) {
    if (out.some((i) => i.id === id)) continue;
    // One Stripe can't show mustn't hide the rest.
    const inv = await stripe.invoices.retrieve(id).catch((e) => { console.error(`[InvoiceWaive] unfinished waive of ${id} unreadable:`, e); return null; });
    if (inv?.status === "void") add(inv, true);
  }
  return out.sort((a, b) => b.created - a.created);
}

/** Invoices of this member with a waive started and none finished. */
async function unfinishedCardWaives(admin: ServiceClient, memberId: number): Promise<string[]> {
  const { data, error } = await admin.from("admin_actions").select("target_id, payload")
    .eq("action", AuditAction.INVOICE_WAIVE_STARTED).order("id", { ascending: false });
  if (error) throw error;
  const ids = ((data ?? []) as { target_id: string; payload: { member_id?: number } | null }[])
    .filter((r) => r.payload?.member_id === memberId).map((r) => r.target_id);
  if (!ids.length) return [];
  const { data: done, error: doneError } = await admin.from("admin_actions").select("idempotency_key").in("idempotency_key", ids.map(waivedKey));
  if (doneError) throw doneError;
  const finished = new Set((done ?? []).map((r) => r.idempotency_key));
  return ids.filter((id) => !finished.has(waivedKey(id)));
}

/** One line for the admin: what happened. */
export function waiveSummary(r: WaiveResult): string {
  const name = r.rail === "onchain" ? `invoice #${r.invoiceId}` : `card invoice ${r.invoiceId}`;
  const amount = r.amountCents != null ? `$${(r.amountCents / 100).toFixed(2)} ` : "";
  if (r.outcome === "already_void") {
    const door = [...(r.doorRestored ? ["The door code is back."] : []), ...r.warnings];
    return `${name} was already void. ${door.length ? door.join(" ") : "Nothing changed."}`;
  }
  const parts = [`Waived ${amount}(${name}).`];
  if (r.periodAdvanced) parts.push("The next period will be billed as usual.");
  if (r.pastDueCleared) parts.push(r.rail === "onchain" ? "No longer past due." : PAST_DUE_CARD);
  if (r.otherOverdue) parts.push("Another invoice is still overdue, so the membership stays past due.");
  if (r.doorRestored) parts.push("The door code is back.");
  return [...parts, ...r.warnings].join(" ");
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : typeof e === "object" && e && "message" in e ? String((e as { message: unknown }).message) : String(e));
