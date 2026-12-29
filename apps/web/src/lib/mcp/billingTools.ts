import type Stripe from "stripe";
import type { McpAuthInfo } from "./oauth";
import { hasScope } from "./metadata";
import { tierDenied } from "./tiers";
import type { createServiceClient } from "@/lib/supabase/admin";
import { getStripe, isStripeConfigured } from "@/lib/stripe";
import { getPlan, isDeskPlan, planLabel } from "@/lib/plans";
import { AuditAction, logAction } from "@/lib/auditLog";
import { membershipInvoices } from "@/lib/onchain/invoiceKind";
import { BILLED_STATUSES, isBilled, membershipRevenue, type RevenueRow } from "@/lib/membershipRevenue";
import { LockWriterBusyError, withLockWriter } from "@regenhub/shared";
import { isLiveSubscription } from "@/lib/subscriptionStatus";
import { CancelMembershipError, cancelMembership, type CancelMode } from "@/lib/membershipCancel";
import { WaiveInvoiceError, stripeInvoiceSubscription, waiveInvoice, waiveSummary, type WaiveRail, type WaiveResult } from "@/lib/invoiceWaive";
import {
  adminCancelInProgress,
  changeCardPlanNow,
  changeOnchainPlan,
  isDeskToDaily,
  onchainChangeMessage,
  PlanSwitchError,
  scheduleDeskToDaily,
  type PendingSwitchRow,
} from "@/lib/planSwitch";

/**
 * The MCP's member and billing tools (T-445).
 *
 * Kept out of server.ts so each handler can be tested directly against a real
 * Postgres (test/pgDb.ts) with a fake Stripe; server.ts only registers them.
 *
 * Reads need the `read` scope. Writes need the `billing` scope, `confirm: true`,
 * and a caller who is, right now, an enabled admin and ops admin (re-read from
 * `members` on every call, not taken from the session). Every confirmed write
 * is recorded in `admin_actions` (action `mcp_billing_write`) BEFORE it acts,
 * and the same row gets the outcome after; if that row can't be written,
 * nothing is done. Writes go through the same code the admin UI and portal use
 * (lib/membershipCancel.ts, lib/planSwitch.ts), so they keep those paths'
 * idempotency: repeating any of them is safe.
 */

type ServiceClient = ReturnType<typeof createServiceClient>;
export type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

export const text = (s: string): ToolResult => ({ content: [{ type: "text", text: s }] });
export const fail = (s: string): ToolResult => ({ isError: true, content: [{ type: "text", text: s }] });
const usd = (cents: number | null | undefined) => (cents == null ? "?" : `$${(cents / 100).toFixed(2)}`);
const day = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : "—");
const unixDay = (unix: number | null | undefined) => (unix ? new Date(unix * 1000).toISOString().slice(0, 10) : "—");
const errorText = (e: unknown) => (e instanceof Error ? e.message : typeof e === "object" && e && "message" in e ? String((e as { message: unknown }).message) : String(e));

export const AUDIT_ACTION = AuditAction.MCP_BILLING_WRITE;

// ── gates ────────────────────────────────────────────────────

/** Every handler's first check: the caller's tier may use `tool` (lib/mcp/tiers.ts), then the token carries `scope`. */
export function scopeDenied(auth: McpAuthInfo, tool: string, scope: "read" | "billing" | "leads" | "write"): ToolResult | null {
  const refused = tierDenied(auth, tool);
  if (refused) return refused;
  if (hasScope(auth.scopes, scope)) return null;
  return fail(`Denied: ${tool} requires the "${scope}" scope, which this token doesn't carry. Reconnect the MCP to re-consent.`);
}

type Actor = { id: number; name: string; email: string | null };

/** The caller, read live: an enabled admin and ops admin, or null. */
async function liveAdmin(admin: ServiceClient, memberId: number): Promise<Actor | null> {
  const { data, error } = await admin.from("members")
    .select("id, name, email, is_admin, is_ops_admin, disabled").eq("id", memberId).maybeSingle();
  if (error) throw error;
  const m = data as (Actor & { is_admin: boolean; is_ops_admin: boolean; disabled: boolean }) | null;
  return m && m.is_admin && m.is_ops_admin && !m.disabled ? { id: m.id, name: m.name, email: m.email } : null;
}

type WriteGate = { ok: true; actor: Actor } | { ok: false; result: ToolResult };

/**
 * Every write tool starts here: scope, then confirm, then a live admin check.
 * Without `confirm: true` the caller gets the preview and nothing happens.
 */
async function gateWrite(admin: ServiceClient, auth: McpAuthInfo, tool: string, confirm: boolean | undefined, preview: () => Promise<string>): Promise<WriteGate> {
  const denied = scopeDenied(auth, tool, "billing");
  if (denied) return { ok: false, result: denied };
  const actor = await liveAdmin(admin, auth.extra.memberId);
  if (!actor) return { ok: false, result: fail(`Denied: ${tool} is for RegenHub admins. Your account (member ${auth.extra.memberId}) isn't an enabled admin and ops admin right now.`) };
  if (confirm !== true) {
    return { ok: false, result: fail(`Not done: ${tool} changes billing, so it needs \`confirm: true\`. Nothing was changed.\n\nWhat it would do:\n${await preview()}`) };
  }
  return { ok: true, actor };
}

/** Write the audit row before acting. Null if it couldn't be written (then don't act). */
async function auditStart(admin: ServiceClient, actor: Actor, tool: string, target: { table: string; id: string | number }, args: Record<string, unknown>): Promise<number | null> {
  const { data, error } = await admin.from("admin_actions").insert({
    actor_member_id: actor.id,
    action: AUDIT_ACTION,
    target_table: target.table,
    target_id: String(target.id),
    payload: { tool, args, source: "mcp", outcome: "requested" },
  }).select("id").single();
  if (error || !data) {
    console.error(`[MCP] Audit row for ${tool} failed:`, error);
    return null;
  }
  return (data as { id: number }).id;
}

async function auditFinish(admin: ServiceClient, auditId: number, tool: string, args: Record<string, unknown>, outcome: string, detail: Record<string, unknown>): Promise<string | null> {
  const { error } = await admin.from("admin_actions")
    .update({ payload: { tool, args, source: "mcp", outcome, ...detail, finished_at: new Date().toISOString() } })
    .eq("id", auditId);
  if (error) {
    console.error(`[MCP] Audit outcome for ${tool} failed:`, error);
    return `⚠️ The outcome couldn't be written to audit row #${auditId}; it still says "requested". Note it by hand.`;
  }
  return null;
}

const AUDIT_UNAVAILABLE = "Not done: the audit row couldn't be written, and billing changes are never made without one. Nothing was changed; try again.";

// ── members ──────────────────────────────────────────────────

type MemberRow = {
  id: number; name: string; email: string | null; telegram_username: string | null; member_type: string; disabled: boolean;
  is_admin: boolean; stripe_customer_id: string | null; day_passes_balance: number; created_at: string;
};
type SubRow = {
  id: number; member_id: number; payment_rail: string; plan_key: string; status: string; monthly_cents: number; net_cents: number | null;
  current_period_end: string | null; cancel_at_period_end: boolean; created_at: string; stripe_subscription_id: string | null;
  stripe_customer_id: string | null; past_due_since: string | null; admin_cancel_mode: string | null; admin_cancel_ends_at: string | null;
  pending_plan_key: string | null; pending_plan_at: string | null; pending_plan_from: string | null; pending_plan_schedule_id: string | null;
  discount_cents: number | null; discount_note: string | null;
};
const MEMBER_COLUMNS = "id, name, email, telegram_username, member_type, disabled, is_admin, stripe_customer_id, day_passes_balance, created_at";
const SUB_COLUMNS = "id, member_id, payment_rail, plan_key, status, monthly_cents, net_cents, current_period_end, cancel_at_period_end, created_at, " +
  "stripe_subscription_id, stripe_customer_id, past_due_since, admin_cancel_mode, admin_cancel_ends_at, pending_plan_key, pending_plan_at, " +
  "pending_plan_from, pending_plan_schedule_id, discount_cents, discount_note";


/** The subscription that matters for a member: live first, then newest. */
function mainSubscription(subs: SubRow[]): SubRow | undefined {
  return subs.find((s) => isBilled(s.status)) ?? subs.find((s) => s.status === "incomplete") ?? subs[0];
}

function subLine(s: SubRow): string {
  const bits = [
    `${planLabel(s.plan_key)} (${s.plan_key})`,
    s.payment_rail === "onchain" ? "crypto" : s.payment_rail === "subsidized" ? "subsidized ($0, the hub pays)" : "card",
    s.status,
    // Card: net_cents is the discounted recurring price. Crypto: it is the last amount paid, which lags a plan change.
    `${usd(s.monthly_cents)}/mo list${s.net_cents != null && s.net_cents !== s.monthly_cents ? `, ${usd(s.net_cents)} ${s.payment_rail === "onchain" ? "last paid" : "net"}` : ""}`,
    `started ${day(s.created_at)}`,
    `paid through ${day(s.current_period_end)}`,
  ];
  if (s.cancel_at_period_end) bits.push("cancels at period end");
  if (s.admin_cancel_mode) bits.push(`admin cancel (${s.admin_cancel_mode}${s.admin_cancel_ends_at ? `, ends ${day(s.admin_cancel_ends_at)}` : ""})`);
  if (s.pending_plan_key) bits.push(`switching to ${planLabel(s.pending_plan_key)} on ${day(s.pending_plan_at)}`);
  if (s.past_due_since) bits.push(`past due since ${day(s.past_due_since)}`);
  return `sub #${s.id}: ${bits.join(" · ")}`;
}

export type ListMembersArgs = { search?: string; plan_key?: string; status?: string; rail?: "stripe" | "onchain"; include_disabled?: boolean; limit?: number };

/** `list_members` — members with their main subscription (plan, status, start date). */
export async function listMembersHandler(admin: ServiceClient, auth: McpAuthInfo, args: ListMembersArgs): Promise<ToolResult> {
  const denied = scopeDenied(auth, "list_members", "read");
  if (denied) return denied;
  const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);
  let q = admin.from("members").select(MEMBER_COLUMNS).order("name");
  const term = args.search?.trim().replace(/[(),*%]/g, " ").trim();
  if (term) q = q.or(`name.ilike.*${term}*,email.ilike.*${term}*,telegram_username.ilike.*${term}*`);
  if (!args.include_disabled) q = q.eq("disabled", false);
  const { data: members, error } = await q;
  if (error) return fail(`members query failed: ${error.message}`);
  const rows = (members ?? []) as MemberRow[];
  const ids = rows.map((m) => m.id);
  const subsByMember = new Map<number, SubRow[]>();
  if (ids.length) {
    const { data: subs, error: subError } = await admin.from("subscriptions").select(SUB_COLUMNS).in("member_id", ids).order("created_at", { ascending: false });
    if (subError) return fail(`subscriptions query failed: ${subError.message}`);
    for (const s of (subs ?? []) as unknown as SubRow[]) subsByMember.set(s.member_id, [...(subsByMember.get(s.member_id) ?? []), s]);
  }
  const matched = rows
    .map((m) => ({ m, s: mainSubscription(subsByMember.get(m.id) ?? []) }))
    .filter(({ s }) => !args.plan_key || s?.plan_key === args.plan_key)
    .filter(({ s }) => !args.status || (args.status === "none" ? !s || !isBilled(s.status) : s?.status === args.status))
    .filter(({ s }) => !args.rail || s?.payment_rail === args.rail);
  const shown = matched.slice(0, limit);
  const lines = [`## Members: ${matched.length} match${matched.length === 1 ? "" : "es"}${matched.length > shown.length ? ` (first ${shown.length})` : ""}`];
  for (const { m, s } of shown) {
    const tg = m.telegram_username ? ` @${m.telegram_username.replace(/^@/, "")}` : "";
    const flags = [m.member_type, m.disabled ? "DISABLED" : null, m.is_admin ? "admin" : null, `${m.day_passes_balance} day pass${m.day_passes_balance === 1 ? "" : "es"}`, `joined ${day(m.created_at)}`].filter(Boolean).join(" · ");
    lines.push(`- [member ${m.id}] ${m.name} <${m.email ?? "no email"}>${tg} — ${flags}`);
    lines.push(`  ${s ? subLine(s) : "no subscription"}`);
  }
  return text(lines.join("\n"));
}

// ── one member's billing ─────────────────────────────────────

async function findMember(admin: ServiceClient, args: { member_id?: number; email?: string }): Promise<MemberRow | string> {
  if (!args.member_id && !args.email) return "Pass member_id or email.";
  if (args.member_id) {
    const { data, error } = await admin.from("members").select(MEMBER_COLUMNS).eq("id", args.member_id).maybeSingle();
    if (error) return `members query failed: ${error.message}`;
    return (data as MemberRow | null) ?? `No member #${args.member_id}.`;
  }
  // Emails aren't stored normalised everywhere (bot and admin adds keep their case): match without case.
  // LIKE wildcards are escaped; characters PostgREST's or() syntax can't carry aren't in real addresses.
  const email = args.email!.trim();
  if (/[*,()]/.test(email)) return `No member with email ${email}.`;
  const { data, error } = await admin.from("members").select(MEMBER_COLUMNS)
    .or(`email.ilike.${email.replace(/[\\%_]/g, "\\$&")}`).limit(5);
  if (error) return `members query failed: ${error.message}`;
  const rows = (data ?? []) as MemberRow[];
  // Two rows differing only in case can exist (the unique constraint is case-sensitive): an exact match wins.
  const exact = rows.find((m) => m.email === email) ?? rows.find((m) => m.email === email.toLowerCase());
  if (exact || rows.length === 1) return exact ?? rows[0];
  if (rows.length > 1) return `Several members match ${email} (ids ${rows.map((m) => m.id).join(", ")}); pass member_id.`;
  return `No member with email ${email}.`;
}

type OnchainInvoiceRow = {
  id: number; subscription_id: number | null; kind: string; member_id: number; period_start: string; period_end: string; due_at: string; plan_key: string | null;
  base_amount_cents: number; coupon_code: string | null; coupon_discount_cents: number; amount_cents: number; status: string;
  submitted_tx_hash: string | null; paid_at: string | null; exception_reason: string | null;
};
// `*` rather than the OnchainInvoiceRow columns: before migration 063 there is no `kind` (every invoice is a membership).
const ONCHAIN_INVOICE_COLUMNS = "*";

function onchainInvoiceLine(i: OnchainInvoiceRow, now = Date.now()): string {
  if (i.kind === "day_pass") {
    // A USDC day pass purchase: due_at is when an unpaid one expires.
    return `crypto day pass #${i.id} · ${i.status} · ${usd(i.amount_cents)} · bought ${day(i.period_start)}` +
      `${["open", "submitted", "detected"].includes(i.status) ? ` · expires ${new Date(i.due_at).toISOString().slice(11, 16)} UTC` : ""}` +
      `${i.paid_at ? ` · paid ${day(i.paid_at)}` : ""}${i.submitted_tx_hash ? ` · tx ${i.submitted_tx_hash.slice(0, 12)}…` : ""}` +
      `${i.exception_reason ? ` · ${i.exception_reason}` : ""}`;
  }
  const overdue = ["open", "submitted", "detected"].includes(i.status) && Date.parse(i.due_at) < now ? " · OVERDUE" : "";
  const coupon = i.coupon_code ? ` (code ${i.coupon_code}: −${usd(i.coupon_discount_cents)})` : "";
  return `crypto invoice #${i.id} · ${i.status}${overdue} · ${usd(i.amount_cents)}${coupon} · ${i.plan_key ? planLabel(i.plan_key) : "plan ?"} · ` +
    `${day(i.period_start)} → ${day(i.period_end)} · due ${day(i.due_at)}${i.paid_at ? ` · paid ${day(i.paid_at)}` : ""}` +
    `${i.submitted_tx_hash ? ` · tx ${i.submitted_tx_hash.slice(0, 12)}…` : ""}${i.exception_reason ? ` · ${i.exception_reason}` : ""}`;
}

function stripeInvoiceLine(inv: Stripe.Invoice): string {
  const sub = stripeInvoiceSubscription(inv);
  const failed = inv.status === "open" && (inv.attempt_count ?? 0) > 0 ? ` · ${inv.attempt_count} failed attempt${inv.attempt_count === 1 ? "" : "s"}` : "";
  return `card invoice ${inv.id}${inv.number ? ` (${inv.number})` : ""} · ${inv.status} · due ${usd(inv.amount_due)}, paid ${usd(inv.amount_paid)}${failed} · ` +
    `created ${unixDay(inv.created)}${sub ? ` · ${sub}` : ""}`;
}

export type MemberBillingArgs = { member_id?: number; email?: string };

/** `get_member_billing` — the whole billing picture for one member. Stripe is read live when configured. */
export async function getMemberBillingHandler(admin: ServiceClient, auth: McpAuthInfo, args: MemberBillingArgs): Promise<ToolResult> {
  const denied = scopeDenied(auth, "get_member_billing", "read");
  if (denied) return denied;
  const member = await findMember(admin, args);
  if (typeof member === "string") return fail(member);

  const subs = await admin.from("subscriptions").select(SUB_COLUMNS).eq("member_id", member.id).order("created_at", { ascending: false });
  if (subs.error) return fail(`subscriptions query failed: ${subs.error.message}`);
  // Cancel and switch operations are keyed by subscription, not member.
  const subIds = ((subs.data ?? []) as unknown as SubRow[]).map((s) => s.id);
  const none = Promise.resolve({ data: [], error: null });
  const [invoices, pools, purchases, grants, cancels, switches] = await Promise.all([
    admin.from("onchain_invoices").select(ONCHAIN_INVOICE_COLUMNS).eq("member_id", member.id).order("period_start", { ascending: false }).limit(24),
    admin.from("day_passes").select("id, allowed_uses, used_count, expires_at, created_at").eq("member_id", member.id).order("created_at", { ascending: false }),
    admin.from("purchases").select("*").eq("member_id", member.id).order("created_at", { ascending: false }).limit(24),
    admin.from("pass_grants").select("id, plan_key, passes_granted, stripe_invoice_id, created_at").eq("member_id", member.id).order("created_at", { ascending: false }).limit(12),
    subIds.length ? admin.from("admin_cancel_operations").select("id, subscription_id, mode, created_at, recorded_at, finished_at")
      .in("subscription_id", subIds).order("id", { ascending: false }).limit(5) : none,
    subIds.length ? admin.from("plan_switch_operations").select("id, subscription_id, from_plan, to_plan, outcome, effective_at, recorded_at, finished_at, created_at")
      .in("subscription_id", subIds).order("id", { ascending: false }).limit(5) : none,
  ]);
  // One failed side query is shown where it failed; it doesn't hide the rest of the picture.
  const failed = Object.entries({ onchain_invoices: invoices, day_passes: pools, purchases, pass_grants: grants, admin_cancel_operations: cancels, plan_switch_operations: switches })
    .filter(([, r]) => r.error).map(([name, r]) => `⚠️ ${name} query failed: ${r.error!.message}`);

  const lines = [`## ${member.name} (member ${member.id})`,
    `${member.email ?? "no email"}${member.telegram_username ? ` · @${member.telegram_username.replace(/^@/, "")}` : ""} · ${member.member_type}` +
      `${member.disabled ? " · DISABLED" : ""} · joined ${day(member.created_at)}`,
    `Stripe customer: ${member.stripe_customer_id ?? "none"}`, ...failed];

  lines.push("", "### Subscriptions");
  const subRows = (subs.data ?? []) as unknown as SubRow[];
  if (!subRows.length) lines.push("_(none)_");
  for (const s of subRows) lines.push(`- ${subLine(s)}${s.stripe_subscription_id ? ` · ${s.stripe_subscription_id}` : ""}${s.discount_note ? ` · discount: ${s.discount_note}` : ""}`);

  lines.push("", "### Day passes");
  lines.push(`- Balance (prepaid days to use): ${member.day_passes_balance}`);
  const poolRows = (pools.data ?? []) as { id: number; allowed_uses: number; used_count: number; expires_at: string | null; created_at: string }[];
  for (const p of poolRows) {
    lines.push(`- guest-pass pool #${p.id}: ${p.allowed_uses - p.used_count} of ${p.allowed_uses} left${p.expires_at ? ` · expires ${day(p.expires_at)}` : ""} · from ${day(p.created_at)}`);
  }
  const purchaseRows = (purchases.data ?? []) as { id: number; kind: string; amount_cents: number; passes_granted: number; onchain_invoice_id: number | null; created_at: string }[];
  for (const p of purchaseRows) {
    const rail = p.onchain_invoice_id ? ` in USDC (crypto day pass #${p.onchain_invoice_id})` : " by card";
    lines.push(`- bought ${p.kind === "five_pack" ? "5-pack" : "day pass"} ${day(p.created_at)}: ${p.passes_granted} pass${p.passes_granted === 1 ? "" : "es"} for ${usd(p.amount_cents)}${rail}`);
  }
  const grantRows = (grants.data ?? []) as { plan_key: string; passes_granted: number; created_at: string }[];
  for (const g of grantRows) lines.push(`- monthly grant ${day(g.created_at)}: ${g.passes_granted} from ${planLabel(g.plan_key)}`);

  lines.push("", "### Crypto invoices (newest 24)");
  const invoiceRows = (invoices.data ?? []) as unknown as OnchainInvoiceRow[];
  if (!invoiceRows.length) lines.push("_(none)_");
  for (const i of invoiceRows) lines.push(`- ${onchainInvoiceLine(i)}`);

  const cancelRows = (cancels.data ?? []) as { id: number; subscription_id: number; mode: string; created_at: string; recorded_at: string | null; finished_at: string | null }[];
  const switchRows = (switches.data ?? []) as { id: number; from_plan: string; to_plan: string; outcome: string | null; effective_at: string | null; finished_at: string | null; created_at: string }[];
  if (cancelRows.length || switchRows.length) {
    lines.push("", "### Admin cancels and plan switches");
    for (const c of cancelRows) lines.push(`- cancel op #${c.id} (sub #${c.subscription_id}, ${c.mode}) started ${day(c.created_at)} · ${c.finished_at ? (c.recorded_at ? "finished" : "ended unrecorded: Stripe refused it, the membership was NOT canceled") : c.recorded_at ? "recorded, finishing" : "not recorded yet"}`);
    for (const w of switchRows) lines.push(`- switch op #${w.id}: ${planLabel(w.from_plan)} → ${planLabel(w.to_plan)} · ${w.outcome ?? "open"}${w.effective_at ? ` · effective ${day(w.effective_at)}` : ""} · ${w.finished_at ? "finished" : "unfinished"}`);
  }

  lines.push("", "### Stripe (live)");
  if (!member.stripe_customer_id) {
    lines.push("_(no Stripe customer)_");
  } else if (!isStripeConfigured()) {
    lines.push("_(Stripe isn't configured on this deployment)_");
  } else {
    try {
      const stripe = getStripe();
      const [liveSubs, liveInvoices] = await Promise.all([
        stripe.subscriptions.list({ customer: member.stripe_customer_id, status: "all", limit: 20 }),
        stripe.invoices.list({ customer: member.stripe_customer_id, limit: 24 }),
      ]);
      for (const s of liveSubs.data) {
        const item = s.items.data[0];
        lines.push(`- ${s.id} · ${s.status}${s.cancel_at_period_end ? " · cancels at period end" : ""} · plan_key ${s.metadata?.plan_key ?? "?"} · ` +
          `${usd(item?.price?.unit_amount)}/mo · period ends ${unixDay(item?.current_period_end)}${s.schedule ? " · has a schedule" : ""}`);
      }
      if (!liveSubs.data.length) lines.push("- no subscriptions at Stripe");
      for (const inv of liveInvoices.data) lines.push(`- ${stripeInvoiceLine(inv)}`);
    } catch (e) {
      lines.push(`_(Stripe lookup failed: ${errorText(e)})_`);
    }
  }
  return text(lines.join("\n"));
}

// ── open and failed invoices ─────────────────────────────────

/** Open Stripe invoices, every page (capped). */
async function openStripeInvoices(stripe: Stripe, cap = 500): Promise<Stripe.Invoice[]> {
  const out: Stripe.Invoice[] = [];
  let startingAfter: string | undefined;
  for (;;) {
    const page = await stripe.invoices.list({ status: "open", limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}) });
    out.push(...page.data);
    if (!page.has_more || !page.data.length || out.length >= cap) break;
    startingAfter = page.data[page.data.length - 1].id;
  }
  return out;
}

/** `list_open_invoices` — every unpaid invoice, card and crypto, with what each belongs to. */
export async function listOpenInvoicesHandler(admin: ServiceClient, auth: McpAuthInfo): Promise<ToolResult> {
  const denied = scopeDenied(auth, "list_open_invoices", "read");
  if (denied) return denied;
  const lines: string[] = [];

  lines.push("## Card (Stripe) open invoices");
  if (!isStripeConfigured()) {
    lines.push("_(Stripe isn't configured on this deployment)_");
  } else {
    try {
      const invoices = await openStripeInvoices(getStripe());
      const customers = [...new Set(invoices.map((i) => (typeof i.customer === "string" ? i.customer : i.customer?.id)).filter(Boolean))] as string[];
      const subIds = [...new Set(invoices.map(stripeInvoiceSubscription).filter(Boolean))] as string[];
      const [{ data: members }, { data: subs }] = await Promise.all([
        customers.length ? admin.from("members").select("id, name, stripe_customer_id").in("stripe_customer_id", customers) : Promise.resolve({ data: [] }),
        subIds.length ? admin.from("subscriptions").select("id, stripe_subscription_id, status, plan_key").in("stripe_subscription_id", subIds) : Promise.resolve({ data: [] }),
      ]);
      const byCustomer = new Map(((members ?? []) as { id: number; name: string; stripe_customer_id: string }[]).map((m) => [m.stripe_customer_id, m]));
      const bySub = new Map(((subs ?? []) as { id: number; stripe_subscription_id: string; status: string; plan_key: string }[]).map((s) => [s.stripe_subscription_id, s]));
      lines.push(`${invoices.length} open · ${usd(invoices.reduce((n, i) => n + (i.amount_remaining ?? i.amount_due ?? 0), 0))} outstanding`);
      for (const inv of invoices) {
        const cust = typeof inv.customer === "string" ? inv.customer : inv.customer?.id;
        const m = cust ? byCustomer.get(cust) : undefined;
        const subId = stripeInvoiceSubscription(inv);
        const local = subId ? bySub.get(subId) : undefined;
        const note = local && !isBilled(local.status) ? ` · ⚠️ its subscription (#${local.id}) is ${local.status}: likely voidable` : "";
        lines.push(`- ${stripeInvoiceLine(inv)} · ${m ? `${m.name} (member ${m.id})` : inv.customer_email ?? cust ?? "unknown customer"}` +
          `${local ? ` · ${planLabel(local.plan_key)}` : ""}${note}`);
      }
    } catch (e) {
      lines.push(`_(Stripe lookup failed: ${errorText(e)})_`);
    }
  }

  lines.push("", "## Crypto (on-chain) unpaid invoices");
  const { data: invoices, error } = await admin.from("onchain_invoices").select(ONCHAIN_INVOICE_COLUMNS)
    .in("status", ["open", "submitted", "detected", "exception"]).order("due_at");
  if (error) return fail(`onchain_invoices query failed: ${error.message}`);
  const rows = (invoices ?? []) as unknown as OnchainInvoiceRow[];
  const ids = [...new Set(rows.map((r) => r.member_id))];
  const { data: members } = ids.length ? await admin.from("members").select("id, name").in("id", ids) : { data: [] };
  const names = new Map(((members ?? []) as { id: number; name: string }[]).map((m) => [m.id, m.name]));
  // A day pass purchase past due_at isn't overdue: the billing cron expires it.
  const overdue = rows.filter((r) => r.kind !== "day_pass" && r.status !== "exception" && Date.parse(r.due_at) < Date.now());
  lines.push(`${rows.length} unpaid · ${overdue.length} overdue (${usd(overdue.reduce((n, r) => n + r.amount_cents, 0))})`);
  for (const r of rows) lines.push(`- ${onchainInvoiceLine(r)} · ${names.get(r.member_id) ?? "?"} (member ${r.member_id})`);
  return text(lines.join("\n"));
}

// ── summary ─────────────────────────────────────────────────

/** `billing_summary` — MRR by plan and rail, counts, overdue, prepaid days outstanding. */
export async function billingSummaryHandler(admin: ServiceClient, auth: McpAuthInfo): Promise<ToolResult> {
  const denied = scopeDenied(auth, "billing_summary", "read");
  if (denied) return denied;
  const [subs, overdue, balances, pools] = await Promise.all([
    admin.from("subscriptions").select("id, member_id, plan_key, payment_rail, status, monthly_cents, net_cents, cancel_at_period_end, admin_cancel_mode").in("status", [...BILLED_STATUSES]),
    membershipInvoices((kindColumn) => {
      const query = admin.from("onchain_invoices").select("id, amount_cents, due_at").in("status", ["open", "submitted", "detected"]).lt("due_at", new Date().toISOString());
      return kindColumn ? query.eq("kind", "membership") : query;
    }),
    admin.from("members").select("day_passes_balance").gt("day_passes_balance", 0),
    admin.from("day_passes").select("allowed_uses, used_count, expires_at"),
  ]);
  for (const [name, r] of Object.entries({ subscriptions: subs, onchain_invoices: overdue, members: balances, day_passes: pools })) {
    if (r.error) return fail(`${name} query failed: ${r.error.message}`);
  }
  type S = RevenueRow & { payment_rail: string; cancel_at_period_end: boolean; admin_cancel_mode: string | null };
  const allRows = (subs.data ?? []) as S[];
  // Subsidized ($0) memberships are counted apart: not paying, no MRR (lib/membershipRevenue.ts).
  const rows = allRows.filter((s) => s.payment_rail !== "subsidized");
  // MRR is the shared definition (lib/membershipRevenue.ts), the same the admin pages and the scoreboard show.
  const revenue = membershipRevenue(allRows);
  const byPlan = new Map<string, { count: number; card: number; crypto: number; pastDue: number; ending: number }>();
  for (const s of rows) {
    const p = byPlan.get(s.plan_key) ?? { count: 0, card: 0, crypto: 0, pastDue: 0, ending: 0 };
    p.count += 1;
    if (s.payment_rail === "onchain") p.crypto += 1; else p.card += 1;
    if (s.status === "past_due") p.pastDue += 1;
    if (s.cancel_at_period_end || s.admin_cancel_mode) p.ending += 1;
    byPlan.set(s.plan_key, p);
  }
  const planMrr = (key: string) => revenue.byPlan[key] ?? { netCents: 0, listCents: 0 };
  const lines = [
    "## Billing summary",
    `Live subscriptions: ${rows.length} (${rows.filter((s) => s.payment_rail !== "onchain").length} card, ${rows.filter((s) => s.payment_rail === "onchain").length} crypto)`,
    `Paying members: ${revenue.members} (active or trialing, either rail, once each).`,
    `Subsidized ($0, the hub pays; not paying, not in MRR): ${revenue.subsidized.subscriptions}.`,
    `MRR: ${usd(revenue.netCents)} net of discounts (${usd(revenue.listCents)} at list prices), from active and trialing rows; rows set to end ` +
      `are counted until they do. Past due, not in MRR: ${revenue.pastDue.subscriptions} (${usd(revenue.pastDue.netCents)}). ` +
      "Crypto rows count at their last payment, never above plan price.",
    "",
    "| plan | live | card | crypto | past due | ending | MRR net | MRR list |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const [key, p] of [...byPlan.entries()].sort((a, b) => planMrr(b[0]).netCents - planMrr(a[0]).netCents)) {
    lines.push(`| ${planLabel(key)} | ${p.count} | ${p.card} | ${p.crypto} | ${p.pastDue} | ${p.ending} | ${usd(planMrr(key).netCents)} | ${usd(planMrr(key).listCents)} |`);
  }
  const overdueRows = (overdue.data ?? []) as { amount_cents: number }[];
  const pastDue = rows.filter((s) => s.status === "past_due").length;
  lines.push("", `Overdue: ${pastDue} past-due subscription${pastDue === 1 ? "" : "s"}; ${overdueRows.length} overdue crypto invoice${overdueRows.length === 1 ? "" : "s"} (${usd(overdueRows.reduce((n, r) => n + r.amount_cents, 0))}). ` +
    "Card invoices aren't counted here; list_open_invoices reads them from Stripe.");
  const balanceTotal = ((balances.data ?? []) as { day_passes_balance: number }[]).reduce((n, m) => n + m.day_passes_balance, 0);
  const now = Date.now();
  const poolLeft = ((pools.data ?? []) as { allowed_uses: number; used_count: number; expires_at: string | null }[])
    .filter((p) => !p.expires_at || Date.parse(p.expires_at) > now)
    .reduce((n, p) => n + Math.max(0, p.allowed_uses - p.used_count), 0);
  lines.push(`Prepaid days outstanding: ${balanceTotal} day passes across ${(balances.data ?? []).length} members' balances, plus ${poolLeft} unused uses in unexpired guest-pass pools.`);
  return text(lines.join("\n"));
}

// ── write: waive one open invoice (either rail) ─────────────

export type WaiveInvoiceArgs = { rail: WaiveRail; invoice_id: string; member_id?: number; reason: string; confirm?: boolean };
/** The old name's arguments: a Stripe invoice. */
export type VoidInvoiceArgs = { invoice_id: string; reason: string; confirm?: boolean };

/**
 * `waive_invoice` — forgive ONE open invoice, card or USDC, through lib/invoiceWaive.ts (the member page's Waive…):
 * void it, keep the membership, stop the past-due clock when nothing else is owed. Already void is success.
 */
export async function waiveInvoiceHandler(admin: ServiceClient, auth: McpAuthInfo, args: WaiveInvoiceArgs, tool = "waive_invoice"): Promise<ToolResult> {
  const refused = tierDenied(auth, tool);
  if (refused) return refused;
  if (args.rail === "stripe" ? !/^in_[A-Za-z0-9]+$/.test(args.invoice_id) : !/^\d+$/.test(args.invoice_id)) {
    return fail(args.rail === "stripe" ? "A card invoice id starts with in_ (from list_open_invoices)." : "A USDC invoice id is its number (from list_open_invoices).");
  }
  if (args.rail === "stripe" && !isStripeConfigured()) return fail("Stripe isn't configured on this deployment.");
  const describe = async () => {
    if (args.rail === "onchain") {
      const { data, error } = await admin.from("onchain_invoices").select(ONCHAIN_INVOICE_COLUMNS).eq("id", Number(args.invoice_id)).maybeSingle();
      if (error) throw error;
      if (!data) return `No crypto invoice #${args.invoice_id}.`;
      return `${onchainInvoiceLine(data as unknown as OnchainInvoiceRow)}
` +
        "Waiving forgives it: it's voided and can't be paid; if it's the current renewal the next period is billed as usual; " +
        "past due clears when nothing else is overdue, and a door the sweep took comes back.";
    }
    const inv = await getStripe().invoices.retrieve(args.invoice_id);
    const subId = stripeInvoiceSubscription(inv);
    const { data: local } = subId
      ? await admin.from("subscriptions").select("id, member_id, status, plan_key").eq("stripe_subscription_id", subId).maybeSingle()
      : { data: null };
    const l = local as { id: number; member_id: number; status: string; plan_key: string } | null;
    return `${stripeInvoiceLine(inv)}
${l ? `Subscription #${l.id} (member ${l.member_id}, ${planLabel(l.plan_key)}) is ${l.status}.` : "No local subscription matches it."}
` +
      "Voiding forgives the amount due: Stripe stops collecting it and it can't be paid or reopened.";
  };
  let gate: WriteGate;
  try {
    gate = await gateWrite(admin, auth, tool, args.confirm, describe);
  } catch (e) {
    return fail(`Couldn't read invoice ${args.invoice_id}: ${errorText(e)}. Nothing was changed.`);
  }
  if (!gate.ok) return gate.result;

  const auditArgs = { rail: args.rail, invoice_id: args.invoice_id, ...(args.member_id != null ? { member_id: args.member_id } : {}), reason: args.reason };
  const target = args.rail === "stripe" ? { table: "stripe_invoices", id: args.invoice_id } : { table: "onchain_invoices", id: args.invoice_id };
  const auditId = await auditStart(admin, gate.actor, tool, target, auditArgs);
  if (auditId == null) return fail(AUDIT_UNAVAILABLE);
  let result: WaiveResult;
  try {
    result = await waiveInvoice(admin, {
      memberId: args.member_id ?? null, rail: args.rail, invoiceId: args.rail === "onchain" ? Number(args.invoice_id) : args.invoice_id,
      actor: gate.actor.id, reason: args.reason,
    });
  } catch (e) {
    const unclear = e instanceof WaiveInvoiceError && e.unclear;
    await auditFinish(admin, auditId, tool, auditArgs, unclear ? "unknown" : "failed", { error: errorText(e) });
    const said = e instanceof WaiveInvoiceError || e instanceof LockWriterBusyError ? e.message : `Couldn't waive ${args.invoice_id}: ${errorText(e)}.`;
    return fail(unclear || /Nothing was changed\.$/.test(said) ? said : `${said} Nothing was changed.`);
  }
  const warning = await auditFinish(admin, auditId, tool, auditArgs, result.outcome === "voided" ? "voided" : "already_void", {
    amount_due_cents: result.amountCents, member_id: result.memberId, period_advanced: result.periodAdvanced,
    past_due_cleared: result.pastDueCleared, door_restored: result.doorRestored,
  });
  return text([`${waiveSummary(result)} Audit row #${auditId}.`, warning].filter(Boolean).join("\n"));
}

/** `void_stripe_invoice` — the old name, kept for one release: waive_invoice with rail "stripe". */
export async function voidStripeInvoiceHandler(admin: ServiceClient, auth: McpAuthInfo, args: VoidInvoiceArgs): Promise<ToolResult> {
  return waiveInvoiceHandler(admin, auth, { ...args, rail: "stripe" }, "void_stripe_invoice");
}

// ── write: cancel a subscription ─────────────────────────────

export type CancelArgs = { member_id: number; subscription_id?: number; mode: CancelMode; reason: string; void_open_invoices?: boolean; confirm?: boolean };

/** `cancel_subscription` — the admin "Cancel membership" (lib/membershipCancel.ts), on either rail. */
export async function cancelSubscriptionHandler(admin: ServiceClient, auth: McpAuthInfo, args: CancelArgs): Promise<ToolResult> {
  const tool = "cancel_subscription";
  const loadSubs = async () => {
    const { data, error } = await admin.from("subscriptions").select(SUB_COLUMNS).eq("member_id", args.member_id).order("created_at", { ascending: false });
    if (error) throw error;
    return (data ?? []) as unknown as SubRow[];
  };
  // The row cancelMembership would pick: a paid one before a subsidy (lib/membershipCancel.ts), which it refuses.
  const findTarget = (subs: SubRow[]) => args.subscription_id != null ? subs.find((s) => s.id === args.subscription_id)
    : subs.find((s) => s.payment_rail !== "subsidized" && isLiveSubscription(s.status))
      ?? subs.find((s) => s.payment_rail === "subsidized" && s.status === "active") ?? mainSubscription(subs);
  const describe = async () => {
    const subs = await loadSubs();
    const target = findTarget(subs);
    if (!target) return `Member ${args.member_id} has no such subscription.`;
    if (target.payment_rail === "subsidized") return `${subLine(target)}\n${SUBSIDIZED_PLAN}`;
    const { data: open } = await admin.from("onchain_invoices").select("id, amount_cents").eq("subscription_id", target.id).in("status", ["open"]);
    return `${subLine(target)}\n` +
      (args.mode === "now"
        ? "Cancel NOW: access, door code and member benefits end immediately; a card subscription is deleted at Stripe (no refund is made)."
        : `Cancel at PERIOD END: nothing renews; access ends ${day(target.current_period_end)}.`) +
      (args.void_open_invoices ? `\nOpen unpaid invoices are voided${target.payment_rail === "onchain" ? ` (${(open ?? []).length} crypto)` : " (card: every open one on this subscription)"}.` : "\nOpen invoices are left as they are.");
  };
  let gate: WriteGate;
  try {
    gate = await gateWrite(admin, auth, tool, args.confirm, describe);
  } catch (e) {
    return fail(`Couldn't read member ${args.member_id}'s subscriptions: ${errorText(e)}. Nothing was changed.`);
  }
  if (!gate.ok) return gate.result;
  try {
    if (findTarget(await loadSubs())?.payment_rail === "subsidized") return fail(`${SUBSIDIZED_PLAN} Nothing was changed.`);
  } catch (e) {
    return fail(`Couldn't read member ${args.member_id}'s subscriptions: ${errorText(e)}. Nothing was changed.`);
  }

  const auditArgs = { ...args, confirm: undefined };
  const auditId = await auditStart(admin, gate.actor, tool, { table: "members", id: args.member_id }, auditArgs);
  if (auditId == null) return fail(AUDIT_UNAVAILABLE);
  let started = false;
  let finished: Awaited<ReturnType<typeof cancelMembership>> | null = null;
  const run = async () => {
    started = true;
    finished = await cancelMembership(admin, {
    memberId: args.member_id,
    subscriptionId: args.subscription_id,
    actorMemberId: gate.actor.id,
    mode: args.mode,
    reason: args.reason.trim().slice(0, 500),
    voidOpenInvoices: args.void_open_invoices === true,
    });
    return finished;
  };
  try {
    // Cancel now clears the door code: hold the PIN-writer reservation first, as the admin route does.
    // The cancel itself can succeed and releasing the reservation fail: that is still a cancel.
    const result = await (args.mode === "now" ? withLockWriter(admin, run, "MCP cancel") : run())
      .catch((e) => { if (finished) return finished; throw e; });
    const warning = await auditFinish(admin, auditId, tool, auditArgs, result.outcome, {
      subscription_id: result.subscriptionId, rail: result.rail, access_ends_at: result.accessEndsAt, voided: result.voidedInvoiceIds, resumed: result.resumed,
    });
    const door = result.door?.revokedSlot ? `\nDoor code cleared from slot ${result.door.revokedSlot}${result.door.lockStatus ? ` (${result.door.lockStatus})` : ""}.` : "";
    return text([
      `${result.outcome.replace(/_/g, " ")}: subscription #${result.subscriptionId} (${result.rail === "onchain" ? "crypto" : "card"}, ${result.mode === "now" ? "now" : "at period end"}). Access ends ${day(result.accessEndsAt)}.${door}`,
      result.voidedInvoiceIds.length ? `Voided invoices: ${result.voidedInvoiceIds.join(", ")}.` : "",
      ...result.warnings.map((w) => `⚠️ ${w}`),
      `Audit row #${auditId}.`,
      warning,
    ].filter(Boolean).join("\n"));
  } catch (e) {
    const message = e instanceof CancelMembershipError ? e.message
      : !started ? `The door-code writer reservation couldn't be taken (busy or unavailable), so nothing was changed: ${errorText(e)}. Try again in a minute.`
      : `Cancellation failed partway: ${errorText(e)}. Repeating is safe; the billing cron also carries an unfinished cancel on.`;
    await auditFinish(admin, auditId, tool, auditArgs, "failed", { error: errorText(e) });
    return fail(message);
  }
}

// ── write: change a member's plan ────────────────────────────

export type ChangePlanArgs = { member_id: number; plan_key: string; confirm?: boolean };

const CARD_RULES =
  "Card: Hot/Cold Desk → a daily plan is scheduled for the end of the paid period (no proration; desk and door code stay until then). " +
  "Every other card change applies NOW with Stripe proration (create_prorations): nothing is charged now; the next renewal invoice credits the " +
  "unused time at the old price and adds the rest of this period at the new price. Discounts stay attached.";
const CRYPTO_RULES =
  "Crypto: no proration. The next unpaid invoice is priced at the new plan, including one already issued, unless a payment for it is " +
  "already on its way. Leaving a desk keeps it (and its door code) to the end of the period paid for.";

const SUBSIDIZED_PLAN = "This membership is subsidized ($0, the hub pays): change or end it on the member page (Adjust membership), not here.";

/** `change_member_plan` — the member's own plan change, done by an admin. Same code as /api/portal/change-plan. */
export async function changeMemberPlanHandler(admin: ServiceClient, auth: McpAuthInfo, args: ChangePlanArgs): Promise<ToolResult> {
  const tool = "change_member_plan";
  const target = getPlan(args.plan_key);
  if (!target) return fail(`Unknown plan "${args.plan_key}".`);
  const loadSub = async () => {
    const { data, error } = await admin.from("subscriptions").select(SUB_COLUMNS).eq("member_id", args.member_id)
      .in("status", [...BILLED_STATUSES]).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (error) throw error;
    return data as unknown as SubRow | null;
  };
  const describe = async () => {
    const sub = await loadSub();
    if (!sub) return `Member ${args.member_id} has no live subscription.`;
    if (sub.payment_rail === "subsidized") return `${subLine(sub)}\n${SUBSIDIZED_PLAN}`;
    const card = sub.payment_rail !== "onchain";
    const what = sub.plan_key === args.plan_key ? (card ? "Already on that plan: nothing would change." : "Already on that plan: an open invoice still priced at another plan (and with no payment on its way) would be repriced to it.")
      : card && isDeskToDaily(sub.plan_key, args.plan_key) ? `Scheduled: ${planLabel(sub.plan_key)} → ${target.label} on ${day(sub.current_period_end)}, no proration.`
      : card ? `Now, with proration: ${planLabel(sub.plan_key)} → ${target.label} (${usd(target.defaultMonthlyCents)}/mo).`
      : `Crypto: ${planLabel(sub.plan_key)} → ${target.label} (${usd(target.defaultMonthlyCents)}/mo) from the next unpaid invoice.`;
    return `${subLine(sub)}\n${what}\n${card ? CARD_RULES : CRYPTO_RULES}`;
  };
  let gate: WriteGate;
  try {
    gate = await gateWrite(admin, auth, tool, args.confirm, describe);
  } catch (e) {
    return fail(`Couldn't read member ${args.member_id}'s subscription: ${errorText(e)}. Nothing was changed.`);
  }
  if (!gate.ok) return gate.result;

  const sub = await loadSub().catch(() => null);
  if (!sub) return fail(`Member ${args.member_id} has no live subscription (or it couldn't be read). Nothing was changed.`);
  const { data: member, error: memberError } = await admin.from("members").select("disabled").eq("id", args.member_id).maybeSingle();
  if (memberError || !member) return fail(`Couldn't read member ${args.member_id}. Nothing was changed; try again.`);
  if ((member as { disabled: boolean }).disabled) return fail(`Member ${args.member_id} is disabled. Enable them first; nothing was changed.`);
  if (sub.payment_rail === "subsidized") return fail(`${SUBSIDIZED_PLAN} Nothing was changed.`);
  const canceling = await adminCancelInProgress(admin, sub.id).catch(() => null);
  if (canceling == null) return fail("Couldn't check for an admin cancel. Nothing was changed; try again.");
  if (canceling) return fail(`Subscription #${sub.id} is being canceled by an admin, so its plan can't change. Nothing was changed.`);

  const card = sub.payment_rail !== "onchain";
  // Idempotent: the plan it already has (or a card switch to it already scheduled) is success, not an error.
  if (sub.plan_key === args.plan_key && card && !sub.pending_plan_key) return text(`Member ${args.member_id} is already on ${target.label}. Nothing to do.`);
  if (sub.plan_key === args.plan_key && !card) {
    // Crypto, already on the plan: an invoice issued at an older price (before migration 062, or while a payment
    // was on its way that has since failed) is repriced. Nothing open at another price: nothing to do.
    const { data: open } = await admin.from("onchain_invoices").select("id, plan_key, amount_cents")
      .eq("subscription_id", sub.id).eq("status", "open");
    if (!((open ?? []) as { plan_key: string | null }[]).some((i) => i.plan_key !== args.plan_key)) {
      return text(`Member ${args.member_id} is already on ${target.label}, and no open invoice is priced at another plan. Nothing to do.`);
    }
    const auditArgs = { member_id: args.member_id, plan_key: args.plan_key, subscription_id: sub.id, reprice_only: true };
    const auditId = await auditStart(admin, gate.actor, tool, { table: "subscriptions", id: sub.id }, auditArgs);
    if (auditId == null) return fail(AUDIT_UNAVAILABLE);
    let data: unknown;
    try {
      const result = await withLockWriter(admin, async () => admin.rpc("reprice_open_onchain_invoices", { p_subscription_id: sub.id }), "MCP reprice");
      if (result.error) throw result.error;
      data = result.data;
    } catch (e) {
      await auditFinish(admin, auditId, tool, auditArgs, "failed", { error: errorText(e) });
      return fail(`Repricing failed: ${errorText(e)}. Nothing was changed; retrying is safe.`);
    }
    const moved = (data ?? []) as { invoice_id: number; old_amount_cents: number; new_amount_cents: number }[];
    const warning = await auditFinish(admin, auditId, tool, auditArgs, moved.length ? "repriced" : "nothing_to_reprice", { repriced: moved });
    return text([
      `Member ${args.member_id} is already on ${target.label}.`,
      moved.length
        ? moved.map((m) => `Repriced crypto invoice #${m.invoice_id}: ${usd(m.old_amount_cents)} → ${usd(m.new_amount_cents)}.`).join("\n")
        : "The open invoice at another price has a payment on its way, so it keeps its price.",
      `Audit row #${auditId}.`, warning,
    ].filter(Boolean).join("\n"));
  }
  if (card && sub.pending_plan_key) {
    if (sub.pending_plan_key === args.plan_key) return text(`A switch to ${target.label} is already scheduled for ${day(sub.pending_plan_at)}. Nothing to do.`);
    return fail(`A switch to ${planLabel(sub.pending_plan_key)} is already scheduled for ${day(sub.pending_plan_at)}. The member (or an admin in the portal) must cancel it first. Nothing was changed.`);
  }
  if (card && !sub.stripe_subscription_id) return fail(`Subscription #${sub.id} has no Stripe id. Nothing was changed.`);
  if (card && !isStripeConfigured()) return fail("Stripe isn't configured on this deployment. Nothing was changed.");

  const auditArgs = { member_id: args.member_id, plan_key: args.plan_key, subscription_id: sub.id, from: sub.plan_key, rail: sub.payment_rail };
  const auditId = await auditStart(admin, gate.actor, tool, { table: "subscriptions", id: sub.id }, auditArgs);
  if (auditId == null) return fail(AUDIT_UNAVAILABLE);
  const finish = async (outcome: string, message: string, detail: Record<string, unknown> = {}) => {
    const warning = await auditFinish(admin, auditId, tool, auditArgs, outcome, detail);
    return text([message, `Audit row #${auditId}.`, warning].filter(Boolean).join("\n"));
  };
  const failed = async (e: unknown) => {
    await auditFinish(admin, auditId, tool, auditArgs, "failed", { error: errorText(e) });
    return fail(e instanceof PlanSwitchError ? `${e.message} (HTTP ${e.status})` : `Plan change failed: ${errorText(e)}. Check get_member_billing before retrying; retrying is safe.`);
  };

  try {
    if (!card) {
      const result = await changeOnchainPlan(admin, { subscriptionId: sub.id, targetKey: args.plan_key, refuseWhenCanceling: true });
      if (!result.changed) {
        await auditFinish(admin, auditId, tool, auditArgs, "refused", { canceling: result.canceling });
        return fail(result.canceling ? "An admin cancel is in progress; nothing was changed." : "The membership isn't active any more; nothing was changed.");
      }
      await logAction({ action: AuditAction.ONCHAIN_SUBSCRIPTION_CHANGED, actorMemberId: gate.actor.id,
        target: { table: "subscriptions", id: sub.id }, payload: { member_id: args.member_id, from: result.from, ...result.changes, source: "mcp" } }, admin);
      return finish("changed", onchainChangeMessage(result.switchColumns, args.plan_key, result.issued), { issued: result.issued });
    }
    if (isDeskToDaily(sub.plan_key, args.plan_key)) {
      const { effectiveAt } = await scheduleDeskToDaily(admin, { sub: sub as unknown as PendingSwitchRow, targetKey: args.plan_key, actorMemberId: gate.actor.id });
      return finish("scheduled", `Scheduled: ${planLabel(sub.plan_key)} → ${target.label} on ${day(effectiveAt)}. The desk and door code stay until then; no proration.`, { effective_at: effectiveAt });
    }
    const { changed } = await changeCardPlanNow(getStripe(), sub.stripe_subscription_id!, args.plan_key);
    if (changed) {
      await logAction({ action: AuditAction.CARD_PLAN_CHANGED, actorMemberId: gate.actor.id, target: { table: "subscriptions", id: sub.id },
        payload: { subscription_id: sub.id, from: sub.plan_key, to: args.plan_key, source: "mcp" } }, admin);
    }
    const desk = isDeskPlan(sub.plan_key) && isDeskPlan(args.plan_key) ? " The member keeps their door code; assign the new desk in person." : "";
    return finish(changed ? "changed" : "already_at_stripe", changed
      ? `Changed now: ${planLabel(sub.plan_key)} → ${target.label} (${usd(target.defaultMonthlyCents)}/mo) with proration on the next renewal invoice. The webhook updates the local row in a few seconds.${desk}`
      : `Stripe already runs ${target.label} on this subscription; nothing was changed. The local row catches up from the webhook.`);
  } catch (e) {
    return failed(e);
  }
}

export const DESCRIPTIONS = {
  list_members:
    "Read-only. Lists RegenHub members with their main subscription: plan, rail (card/crypto), status, monthly price, start date, paid-through " +
    "date, day-pass balance. Filter by `search` (name, email or Telegram handle), `plan_key`, `status` (active, trialing, past_due, canceled, or " +
    "'none' for no live subscription), `rail`. Disabled members are hidden unless include_disabled is true.",
  get_member_billing:
    "Read-only. One member's whole billing picture, by member_id or email: subscriptions (both rails, with any admin cancel or pending plan " +
    "switch), crypto invoices, day-pass balance, guest-pass pools, day-pass and 5-pack purchases, monthly pass grants, and, read live from Stripe, " +
    "the customer's subscriptions and invoices.",
  list_open_invoices:
    "Read-only. Every unpaid invoice: open card invoices from Stripe (with failed-attempt counts, and a flag when the subscription is already " +
    "canceled, which usually means it should be voided) and unpaid crypto invoices (open, submitted, detected or exception), with overdue flags.",
  billing_summary:
    "Read-only. Paying members and MRR by plan (net of discounts and at list price; active and trialing only, the same definition as the " +
    "admin pages and /admin/scoreboard), live subscription counts by rail, past-due (kept out of MRR) and ending counts, overdue crypto " +
    "invoices, and prepaid days outstanding (day-pass balances plus unused guest-pass pool uses).",
  waive_invoice:
    "WAIVES one open invoice, card (rail 'stripe', in_…) or USDC (rail 'onchain', the invoice number), through the same code as the " +
    "member page's Waive…: it's voided and can't be paid, the membership carries on. USDC: if it's the current renewal, the period moves on " +
    "so the next one is billed; refused while a payment is on its way or a cancel runs. Either rail: past due clears when nothing else is " +
    "overdue, and a door the past-due sweep took comes back. Already void returns success. member_id (optional) refuses an invoice that " +
    "isn't that member's. Requires `confirm: true`; without it you get a preview and nothing changes. Admin-only; audited (invoice_waived).",
  void_stripe_invoice:
    "Old name of waive_invoice with rail 'stripe' (kept for one release). " +
    "VOIDS a Stripe invoice: forgives its amount due; it can't be paid or reopened. Only an OPEN invoice can be voided; an already-void one " +
    "returns success, anything else is refused (paid invoices need a refund in the dashboard). Use it for open invoices left on canceled " +
    "subscriptions (list_open_invoices flags them). Requires `confirm: true`; without it you get a preview and nothing changes. Admin-only; audited.",
  cancel_subscription:
    "CANCELS a member's membership, on either rail, through the same code as the admin page's Cancel membership. mode 'now' ends access, the door " +
    "code and benefits at once (card: the Stripe subscription is deleted, no refund); mode 'period_end' stops renewal and access ends when the paid " +
    "period does. void_open_invoices voids that subscription's open unpaid invoices. Repeating is safe; an unfinished earlier cancel is finished " +
    "with its own settings. Requires `confirm: true` (preview without it). Admin-only; audited.",
  change_member_plan:
    "CHANGES a member's plan, through the same code as the member's own Change plan. " + CARD_RULES + " " + CRYPTO_RULES + " Hot ↔ Cold Desk " +
    "on card is allowed here (it applies now, with proration). Refused while an admin cancel runs or a different switch is scheduled. Asking for " +
    "the plan the member already has is a no-op. Requires `confirm: true` (preview without it). Admin-only; audited.",
} as const;
