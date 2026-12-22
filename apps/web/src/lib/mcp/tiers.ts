/**
 * Who may use which MCP tool (T-661; family meeting 12-09). Three tiers, each including the one below:
 *   - coop:  a co-op member (`is_coop_member`): ping, the scoreboard reads, marking recommended actions (T-687), the
 *            reach-out list, and the warm-lead tools.
 *   - admin: a site admin (`is_admin`): + member and billing reads, newsletter drafts, approvals and checkout emails.
 *   - ops:   a site admin who is also an ops admin (`is_admin` AND `is_ops_admin`): + billing writes and migrations.
 * A disabled member has no tier. A token's tier is the lower of what its consent granted and the member's tier now
 * (lib/mcp/oauth.ts verifyAccessToken), so a demotion takes effect on the next request.
 *
 * Enforced twice: buildServer registers only the caller's tools, and every handler asks `tierDenied` again with the
 * per-request token (scopeDenied in billingTools.ts and the migration tools call it), so a tool reached any other way
 * still refuses.
 */
import type { McpAuthInfo } from "./oauth";

export type McpTier = "coop" | "admin" | "ops";
export const MCP_TIERS: readonly McpTier[] = ["coop", "admin", "ops"];
const RANK: Record<McpTier, number> = { coop: 1, admin: 2, ops: 3 };

/** The lowest tier that may call each tool. A tool missing here is refused to everyone. */
export const TOOL_TIERS = {
  ping: "coop",
  scoreboard_summary: "coop",
  recommended_actions: "coop",
  mark_recommended_action: "coop",
  reach_out_list: "coop",
  list_warm_leads: "coop",
  annotate_lead: "coop",
  claim_lead: "coop",
  export_leads_csv: "coop",

  list_members: "admin",
  get_member_billing: "admin",
  list_open_invoices: "admin",
  billing_summary: "admin",
  save_newsletter_draft: "admin",
  audit_approvals: "admin",
  send_checkout_email: "admin",

  list_migrations: "ops",
  run_migration: "ops",
  waive_invoice: "ops",
  /** The old name of waive_invoice (rail stripe), kept for one release after T-1513. */
  void_stripe_invoice: "ops",
  cancel_subscription: "ops",
  change_member_plan: "ops",
} as const satisfies Record<string, McpTier>;

export type McpToolName = keyof typeof TOOL_TIERS;

export interface TierFlags {
  is_admin?: boolean | null;
  is_ops_admin?: boolean | null;
  is_coop_member?: boolean | null;
  disabled?: boolean | null;
}

/** Pure: a member row's tier now, or null (disabled, or none of the three). */
export function tierOf(m: TierFlags | null | undefined): McpTier | null {
  if (!m || m.disabled) return null;
  if (m.is_admin && m.is_ops_admin) return "ops";
  if (m.is_admin) return "admin";
  if (m.is_coop_member) return "coop";
  return null;
}

/** The lower of two tiers; null if either is null. A token never carries more than its member has now. */
export function capTier(granted: McpTier | null | undefined, live: McpTier | null): McpTier | null {
  if (!live) return null;
  if (!granted) return live; // a token from before 078: the member's tier, as it always was
  return RANK[granted] <= RANK[live] ? granted : live;
}

export const tierAllows = (tier: McpTier | null | undefined, tool: string): boolean => {
  const need = (TOOL_TIERS as Record<string, McpTier>)[tool];
  return !!tier && !!need && RANK[tier] >= RANK[need];
};

export const toolsFor = (tier: McpTier | null | undefined): McpToolName[] =>
  (Object.keys(TOOL_TIERS) as McpToolName[]).filter((t) => tierAllows(tier, t));

/**
 * The caller's tier as the token says. A token built without one (tests, and auth objects older than 078) is read
 * from its flags, the same rule as tierOf.
 */
export function callerTier(auth: McpAuthInfo): McpTier | null {
  const e = auth.extra;
  if (e.tier !== undefined) return e.tier;
  return tierOf({ is_admin: e.isAdmin, is_ops_admin: e.isOpsAdmin, is_coop_member: e.isCoopMember });
}

type Refusal = { content: { type: "text"; text: string }[]; isError: true };

/** Null when the caller's tier may use `tool`; otherwise the refusal to return. */
export function tierDenied(auth: McpAuthInfo, tool: string): Refusal | null {
  const tier = callerTier(auth);
  if (tierAllows(tier, tool)) return null;
  const need = (TOOL_TIERS as Record<string, McpTier>)[tool];
  return {
    isError: true,
    content: [{
      type: "text",
      text: `Denied: ${tool} is for ${need ? WHO[need] : "nobody over the MCP"}. ` +
        `This connection is ${tier ? TIER_LABEL[tier].toLowerCase() : "not allowed"} access.`,
    }],
  };
}

const WHO: Record<McpTier, string> = {
  coop: "RegenHub co-op members and admins", admin: "RegenHub admins", ops: "RegenHub admins with ops access",
};

export const TIER_LABEL: Record<McpTier, string> = { coop: "Co-op member", admin: "Site admin", ops: "Ops admin" };

/** What each tier may do, in words, for the consent page. */
export const TIER_WORDS: Record<McpTier, string> = {
  coop: "Read the scoreboard (with its recommended actions, which name members who are past due or leaving) and the warm leads; mark recommended actions done or not now, or dismiss one as not relevant with a reason; add lead notes and claim leads. No billing changes, door locks, member or billing records, or migrations.",
  admin: "Everything a co-op member can, plus member and billing reads, newsletter drafts, approvals and checkout emails. No billing changes, door locks or migrations.",
  ops: "Everything a site admin can, plus billing changes (void invoices, cancel, change plans) and database migrations.",
};
