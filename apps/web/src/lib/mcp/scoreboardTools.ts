import type { McpAuthInfo } from "./oauth";
import { fail, scopeDenied, text, type ToolResult } from "./billingTools";
import { callerTier } from "./tiers";
import type { createServiceClient } from "@/lib/supabase/admin";
import { readScoreboard, recordActionMark, type Scoreboard } from "@/lib/scoreboardData";
import { SCOREBOARD_GOALS, headlineText, usd } from "@/lib/scoreboard";
import { MARK_WORDS, parseActionMark, type ActionState, type RecommendedAction } from "@/lib/scoreboardActions";
import { ACTION_KIND_LABEL } from "@/lib/scoreboardActionKinds";
import { readWhoIsComing } from "@/lib/whoIsComingData";
import { dateIn } from "@/lib/series";
import { MONTH_NOTES, PLAN_BUCKETS, monthCsv } from "@/lib/scoreboardMonths";
import { leakCsv, leakNotes, type LeakFunnels } from "@/lib/leakFunnel";
import { modelLines } from "@/lib/goalModelInputs";
import { siteVisitsLines } from "@/lib/siteVisits";

/**
 * The MCP's scoreboard tools (T-497): the numbers /admin/scoreboard shows and the recommended actions on /admin (Today), so Uni can
 * prepare the every-other-Wednesday numbers itself. The reads are `read` scope, co-op tier (lib/mcp/tiers.ts); both read
 * through readScoreboard (lib/scoreboardData.ts), so every number has the one definition the page uses. No payment
 * details; no email addresses except contact emails on `who_is_coming`, and only for a
 * site admin (same rule as /admin/events). mark_recommended_action (T-687, `write` scope, co-op tier) is the page's
 * Done / Not now / Not relevant / Bring back: the same check (parseActionMark) and the same admin_actions row.
 */

type ServiceClient = ReturnType<typeof createServiceClient>;

async function read(admin: ServiceClient, opts: { leaks?: boolean } = {}): Promise<Scoreboard | ToolResult> {
  try {
    return await readScoreboard(admin, new Date(), opts);
  } catch (e) {
    return fail(`Couldn't read the scoreboard: ${e instanceof Error ? e.message : String(e)}`);
  }
}
const isResult = (x: Scoreboard | ToolResult): x is ToolResult => "content" in x;

/** `scoreboard_summary` — headline numbers, goal pace, the month-by-month table, by plan now, event turnout; with
 *  `who_is_coming`, who is going to each upcoming night (names, handles, and contact emails for a site admin, as /admin/events shows). */
export async function scoreboardSummaryHandler(
  admin: ServiceClient, auth: McpAuthInfo, args: { who_is_coming?: boolean } = {},
): Promise<ToolResult> {
  const denied = scopeDenied(auth, "scoreboard_summary", "read");
  if (denied) return denied;
  const s = await read(admin, { leaks: true });
  if (isResult(s)) return s;
  const { goal, pace } = s;
  const lines = [
    "## Scoreboard",
    headlineText({ today: s.today, goal, flow: s.flow, funnel: s.funnel, pool: s.pool, newsletter: s.newsletter, goals: SCOREBOARD_GOALS }),
    "",
    `### Goal pace (straight line from ${SCOREBOARD_GOALS.baselineDate} to ${SCOREBOARD_GOALS.goalDate}, ${Math.round(pace.elapsed * 100)}% of the way)`,
    `Members: ${goal.payingMembers} now, ${pace.expectedMembers.toFixed(1)} on the line today (` +
      (pace.membersBehind > 0 ? `${pace.membersBehind.toFixed(1)} behind` : `${(-pace.membersBehind).toFixed(1)} ahead`) +
      `); ${pace.membersNeededFortnight} more in the next two weeks keeps pace.`,
    `Revenue: ${usd(goal.revenue.netCents)}/mo net now, ${usd(pace.expectedNetCents)} on the line today (` +
      (pace.netBehindCents > 0 ? `${usd(pace.netBehindCents)} behind` : `${usd(-pace.netBehindCents)} ahead`) +
      `); ${usd(pace.netNeededFortnightCents)}/mo more in the next two weeks keeps pace.`,
    "",
    ...(s.model ? modelLines(s.model, goal.revenue.netCents, s.visitFunnel) : []),
    "",
    ...(s.siteVisits != null ? [...siteVisitsLines(s.siteVisits), ""] : []),
    "### Month by month (from July 2026, America/Denver; the current month is so far)",
    "The same table as the page and its Download CSV. Counts only. How each column is counted:",
    ...MONTH_NOTES.map((n) => `- ${n}`),
    "```csv",
    monthCsv(s.monthTable).trimEnd().replace(/\r\n/g, "\n"),
    "```",
    "",
    ...leakLines(s.leaks),
    "",
    "### By plan now (total paying and net are the headline's)",
    "| plan | paying | net/mo | comped | past due |",
    "|---|---|---|---|---|",
    ...PLAN_BUCKETS.map((b) => {
      const c = s.byPlanNow.byPlan[b.key];
      return `| ${b.label} | ${c.paying} | ${usd(c.netCents)} | ${c.comped} | ${c.pastDue} |`;
    }),
    `| all plans | ${s.byPlanNow.total.paying} | ${usd(s.byPlanNow.total.netCents)} | ${s.byPlanNow.total.comped} | ${s.byPlanNow.total.pastDue} |`,
    "",
    "### Event turnout (RSVPs going, on Techne; upcoming and the last 60 days)",
  ];
  if (s.turnout == null) lines.push("The Techne calendar isn't configured or couldn't be read.");
  else if (s.turnout.length === 0) lines.push("No events in this window.");
  else {
    for (const g of s.turnout) {
      lines.push(`**${g.series}**` + (g.past.length > 0 ? ` — ${g.pastGoing} going over ${g.past.length} past` : ""));
      for (const e of [...g.upcoming, ...[...g.past].reverse()]) {
        lines.push(`- ${e.startAt ? e.startAt.slice(0, 10) : "—"} ${e.name}: ${e.going == null ? "?" : `${e.going} going`}` +
          (g.upcoming.includes(e) ? " (upcoming)" : ""));
      }
    }
  }
  if (args.who_is_coming) lines.push("", ...(await comingLines(admin, s.turnout, ["admin", "ops"].includes(callerTier(auth) ?? ""))));
  lines.push("", `Open recommended actions: ${s.actions.open.length} (recommended_actions lists them).`);
  return text(lines.join("\n"));
}

/** "Where people drop off": the biggest drop, each way in as one line, and the CSV (counts only). */
function leakLines(leaks: LeakFunnels | null): string[] {
  const lines = ["### Where people drop off (one funnel per way in; % of the step before / of the start)"];
  if (!leaks) return [...lines, "Couldn't work this out right now."];
  lines.push(leaks.biggest ? leaks.biggest.sentence : "No drop to name yet: nobody's window has closed.");
  for (const d of leaks.doors) {
    if (!d.read) {
      lines.push(`- ${d.label}: couldn't be read`);
      continue;
    }
    const steps = d.steps.map((st) => `${st.label.toLowerCase()} ${st.count} (${st.ofPrev ?? "–"}% / ${st.ofStart ?? "–"}%)`);
    lines.push(`- ${d.label} ${d.started} → ${steps.join(" → ")}` +
      (d.alreadyMembers ? `; ${d.alreadyMembers} already members not counted` : "") +
      (d.noMemberRow ? `; ${d.noMemberRow} with no member row, counted at the start only` : ""));
  }
  return [...lines, "How it's counted:", ...leakNotes(leaks.cardPeriods).map((n) => `- ${n}`),
    "```csv", leakCsv(leaks).trimEnd().replace(/\r\n/g, "\n"), "```"];
}

/** Who is going to each upcoming night: names and handles (members first); contact emails only for a site admin
 *  (the token's tier, admin or ops: lib/mcp/tiers.ts, capped at the member's flags now), as /admin/events shows them. */
async function comingLines(admin: ServiceClient, turnout: Scoreboard["turnout"], withEmails: boolean): Promise<string[]> {
  const lines = ["### Who's coming (upcoming nights; RSVPs going on Techne)"];
  const upcoming = (turnout ?? []).flatMap((g) => g.upcoming).sort((a, b) => Date.parse(a.startAt ?? "") - Date.parse(b.startAt ?? ""));
  if (upcoming.length === 0) return [...lines, "No upcoming nights."];
  const lists = await readWhoIsComing(admin, upcoming.map((e) => (e.going == null ? null : { goingRsvps: e.goingRsvps ?? [] })), { withEmails });
  upcoming.forEach((e, i) => {
    const list = lists[i];
    lines.push(`**${e.startAt ? dateIn(e.startAt, "America/Denver") : "—"} ${e.name}**`);
    if (!list) lines.push("Couldn't load who's coming.");
    else if (list.length === 0) lines.push("No RSVPs yet.");
    else for (const p of list) {
      lines.push(`- ${p.name}${p.handle && p.name !== `@${p.handle}` ? ` (@${p.handle})` : ""}${p.email ? ` <${p.email}>` : ""} — ${p.kind === "member" ? `member, ${p.plan ?? "no current plan"}` : "guest"}`);
    }
  });
  return lines;
}

/** How a dismissed action was put away, in words: "not relevant: "Moved to Denver" (by Robin Sample, 2026-12-10)". */
export function markLine(m: ActionState): string {
  const word = m.state === "open" ? "open" : MARK_WORDS[m.state].toLowerCase();
  const who = [m.actorName ? `by ${m.actorName}` : null, dateIn(m.at, "America/Denver")].filter(Boolean).join(", ");
  return `${word}${m.reason ? `: "${m.reason}"` : ""} (${who})`;
}

function actionLines(a: RecommendedAction, n: number, mark?: ActionState): string[] {
  return [
    `${n}. [${a.priority}] ${a.who}${a.memberId != null ? ` (member ${a.memberId})` : ""} — ${ACTION_KIND_LABEL[a.kind].toLowerCase()}${mark ? ` — ${markLine(mark)}` : ""}`,
    `   Why: ${a.reason}`,
    `   Step: ${a.step}`,
    `   id: ${a.id}`,
    `   fingerprint: ${a.fingerprint}`,
  ];
}

/** `recommended_actions` — the open "what to do next" list, ranked; optionally the dismissed ones. */
export async function recommendedActionsHandler(
  admin: ServiceClient, auth: McpAuthInfo, args: { limit?: number; include_dismissed?: boolean },
): Promise<ToolResult> {
  const denied = scopeDenied(auth, "recommended_actions", "read");
  if (denied) return denied;
  const s = await read(admin);
  if (isResult(s)) return s;
  const limit = args.limit ?? 20;
  const { open, hidden } = s.actions;
  const lines = [
    `## What to do next, ${s.today}`,
    `${open.length} open${hidden.length > 0 ? `, ${hidden.length} dismissed (Done, Not relevant, or Not now for two weeks)` : ""}. ` +
      "Ranked by goal impact, then urgency. Mark them on /admin (Today) or with mark_recommended_action (id and fingerprint below).",
    "",
  ];
  if (open.length === 0) lines.push("Nothing needs doing right now.");
  open.slice(0, limit).forEach((a, i) => lines.push(...actionLines(a, i + 1)));
  if (open.length > limit) lines.push("", `…and ${open.length - limit} more (raise limit to see them).`);
  if (args.include_dismissed && hidden.length > 0) {
    lines.push("", "### Dismissed");
    hidden.forEach((a, i) => lines.push(...actionLines(a, i + 1, a.mark)));
  }
  return text(lines.join("\n"));
}

/** `mark_recommended_action` — Done, Not now, Not relevant (with a reason) or open again, as the member who connected. */
export async function markRecommendedActionHandler(
  admin: ServiceClient, auth: McpAuthInfo, args: { id: string; fingerprint: string; state: string; reason?: string },
): Promise<ToolResult> {
  const denied = scopeDenied(auth, "mark_recommended_action", "write");
  if (denied) return denied;
  const parsed = parseActionMark(args);
  if (!parsed.ok) return fail(parsed.error);
  const result = await recordActionMark(admin, auth.extra.memberId, parsed.mark);
  if (!result.ok) return fail("Couldn't save that; try again.");
  const m = parsed.mark;
  return text(m.state === "open"
    ? `Brought back ${m.id}: it shows on /admin again.`
    : `Marked ${m.id} ${MARK_WORDS[m.state].toLowerCase()}${m.reason ? ` ("${m.reason}")` : ""}. ` +
      (m.state === "not_now" ? "It comes back in two weeks or when its facts change." : "It comes back if its facts change."));
}

export const SCOREBOARD_DESCRIPTIONS = {
  scoreboard_summary:
    "Read-only. The co-op scoreboard (/admin/scoreboard) as text: paying members ($30+/mo plans) and net membership revenue against the " +
    "short-term goals (net +10 members and $2,750/mo by 2027-01-20), pace against the straight line to the goal, the long-term revenue goal " +
    "(one figure: rent, running costs and a paid steward), \"what it takes\" (new members and free days approved a month to reach and to hold " +
    "each goal, from measured churn, the free-day funnel's conversion rates and what new members pay, each number's source given), " +
    "last month and this month as site visits → free days approved → new members, regenhub.xyz's site visits and page views per week for 8 weeks " +
    "and this month vs last (Cloudflare analytics; left out when not set up), " +
    "the month-by-month table from July 2026 as CSV (space visits, site visits for this month and last, stay-in-touch list, free days asked for and what came of them, day passes by kind and rail, memberships new, " +
    "cancelled and paying at month end by plan with net revenue, and four conversion rates, each column defined), \"where people drop off\" (one funnel per way in: free day approved, first day pass, passes given by an admin, RSVP to a night as a non-member; " +
    "came in, joined, paid a 2nd/3rd/4th month; the biggest drop named; as CSV by month started, too-early cells marked), paying members and " +
    "revenue by plan now with comped and past-due counts, event turnout from Techne by series, " +
    "and the newsletter list. Same definitions as the scoreboard page, the admin home and billing_summary. No names or contact details, " +
    "unless who_is_coming: then each upcoming night also lists who is going (names, handles, contact emails when known and the caller is a site admin, member or guest).",
  recommended_actions:
    "Read-only. The scoreboard's \"what to do next\" list, ranked by goal impact then urgency: past-due members (send the reminder), members " +
    "set to end (talk first), people who left in the last 90 days (a personal note), new members (welcome), day-pass buyers and regular " +
    "guests who never joined (invite), thin upcoming nights (promote), and goal pace. Each has who (name and member id, never an email), " +
    "why (the fact behind it), the step, a stable id and the fingerprint of its facts. Actions marked Done, Not now or Not relevant " +
    "are left out unless include_dismissed, which lists each with its mark, the reason given, who marked it and the date.",
  mark_recommended_action:
    "Marks one recommended action, as on /admin (Today): done (hidden until its facts change), not_now (hidden two weeks or until " +
    "its facts change), not_relevant (hidden until its facts change; needs a reason of 3 to 400 characters, kept with the mark), or " +
    "open (bring it back). Pass the id and fingerprint recommended_actions gave. A reason may go with done and not_now too. " +
    "Recorded under your name in the audit log; the site and recommended_actions(include_dismissed) show it.",
} as const;
