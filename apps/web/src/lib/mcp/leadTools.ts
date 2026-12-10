import type { McpAuthInfo } from "./oauth";
import { fail, scopeDenied, text, type ToolResult } from "./billingTools";
import { callerTier } from "./tiers";
import type { createServiceClient } from "@/lib/supabase/admin";
import {
  LEAD_STATUS_LABEL, NOT_READY, boulderDate, annotateLead, claimLead, filterLeads, leadsCsv, readLeads,
  type Lead, type LeadActor, type LeadFilter, type LeadSource, type LeadStatus,
} from "@/lib/leadOutreach";

/**
 * The warm-lead tools (T-661): the coop tier and up. One data layer with People → Outreach (lib/leadOutreach.ts).
 * Reads need `read`; annotate_lead and claim_lead need `leads` and act as the token's member (notes are signed by them).
 */

type ServiceClient = ReturnType<typeof createServiceClient>;
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const day = (iso: string | null) => boulderDate(iso) || "—";

const actorOf = (auth: McpAuthInfo): LeadActor => {
  const tier = callerTier(auth);
  return { id: auth.extra.memberId, isAdmin: tier === "admin" || tier === "ops" };
};

function leadLines(l: Lead): string[] {
  const lines = [
    `- **${l.name || "(no name)"}** <${l.email}> · ${LEAD_STATUS_LABEL[l.status]}` +
      `${l.locationNote ? ` · ${l.locationNote}` : ""}` +
      ` · ${l.claimedBy ? `claimed by ${l.claimedBy.name}` : "unclaimed"}` +
      ` · visits ${l.visits}${l.passesLeft ? ` · ${l.passesLeft} pass(es) left` : ""}` +
      `${l.lastContactedAt ? ` · contacted ${day(l.lastContactedAt)}` : ""}${l.nextFollowupAt ? ` · follow up ${day(l.nextFollowupAt)}` : ""}`,
    `  Sources: ${l.sources.map((s) => `${s.label} ${day(s.at)}`).join("; ")}`,
  ];
  if (l.telegram) lines.push(`  Telegram: ${l.telegram}`);
  if (l.about) lines.push(`  Works on: ${l.about}`);
  for (const n of l.notes) lines.push(`  - ${n.by}, ${day(n.at)}: ${n.text}`);
  return lines;
}

export type ListLeadsArgs = {
  status?: LeadStatus; source?: LeadSource; unclaimed_only?: boolean; has_visited?: boolean; search?: string; limit?: number;
};

const toFilter = (a: ListLeadsArgs): LeadFilter => ({
  status: a.status, source: a.source, unclaimedOnly: a.unclaimed_only, hasVisited: a.has_visited, q: a.search,
});

export async function listWarmLeadsHandler(admin: ServiceClient, auth: McpAuthInfo, args: ListLeadsArgs): Promise<ToolResult> {
  const denied = scopeDenied(auth, "list_warm_leads", "read");
  if (denied) return denied;
  try {
    const read = await readLeads(admin);
    const all = filterLeads(read.leads, toFilter(args));
    const shown = all.slice(0, args.limit ?? 50);
    const lines = [`## Warm leads: ${all.length}${shown.length < all.length ? ` (showing ${shown.length})` : ""}`];
    if (!read.ready) lines.push(`(${NOT_READY} Statuses, claims and notes aren't saved yet.)`);
    lines.push("");
    if (shown.length === 0) lines.push("None match.");
    for (const l of shown) lines.push(...leadLines(l));
    return text(lines.join("\n"));
  } catch (e) {
    return fail(`Couldn't read the leads: ${errorText(e)}`);
  }
}

export async function exportLeadsCsvHandler(admin: ServiceClient, auth: McpAuthInfo, args: ListLeadsArgs): Promise<ToolResult> {
  const denied = scopeDenied(auth, "export_leads_csv", "read");
  if (denied) return denied;
  try {
    const leads = filterLeads((await readLeads(admin)).leads, { ...toFilter(args), limit: args.limit });
    return text(leadsCsv(leads));
  } catch (e) {
    return fail(`Couldn't read the leads: ${errorText(e)}`);
  }
}

export type AnnotateArgs = { email: string; status?: LeadStatus; location_note?: string; next_followup_at?: string; note?: string };

export async function annotateLeadHandler(admin: ServiceClient, auth: McpAuthInfo, args: AnnotateArgs): Promise<ToolResult> {
  const denied = scopeDenied(auth, "annotate_lead", "leads");
  if (denied) return denied;
  try {
    const r = await annotateLead(admin, actorOf(auth), args.email, {
      status: args.status, locationNote: args.location_note, nextFollowupAt: args.next_followup_at, note: args.note,
    });
    if (!r.ok) return fail(r.error);
    return text([r.message, ...(r.lead ? leadLines(r.lead) : [])].join("\n"));
  } catch (e) {
    return fail(`Couldn't save: ${errorText(e)}`);
  }
}

export type ClaimArgs = { email: string; action: "claim" | "unclaim" | "contacted" };

export async function claimLeadHandler(admin: ServiceClient, auth: McpAuthInfo, args: ClaimArgs): Promise<ToolResult> {
  const denied = scopeDenied(auth, "claim_lead", "leads");
  if (denied) return denied;
  try {
    const r = await claimLead(admin, actorOf(auth), args.email, args.action);
    if (!r.ok) return fail(r.error);
    return text([r.message, ...(r.lead ? leadLines(r.lead) : [])].join("\n"));
  } catch (e) {
    return fail(`Couldn't save: ${errorText(e)}`);
  }
}

export const LEAD_DESCRIPTIONS = {
  list_warm_leads:
    "Read-only. Warm leads who aren't members: unused or used free days, day passes, the stay-in-touch list and applications " +
    "(members, unsubscribed, opted-out and bounced addresses left out). Each with name, email, where they came from and when, " +
    "door visits, outreach status, location note, who claimed them and members' notes. For co-op members and admins; never share outside RegenHub.",
  export_leads_csv:
    "Read-only. The same leads as list_warm_leads (same filters) as a CSV spreadsheet. Cells that would run as a formula are prefixed with '.",
  annotate_lead:
    "Update a lead: set its status (prime_boulder = lives near Boulder and worth a call; not_in_boulder; not_a_fit; contacted; converted; new), " +
    "a location note (\"Boulder\", \"Lives in Denver now\"; empty string clears), a next follow-up date (YYYY-MM-DD; empty clears), " +
    "and/or add a context note signed by you (\"met at Boulder Blockchain\", \"works in AI\"). Saved at once.",
  claim_lead:
    "Claim a lead to call (claim), let it go (unclaim), or record that you contacted them (contacted: sets status and last contacted). " +
    "A lead someone else claimed stays theirs.",
} as const;
