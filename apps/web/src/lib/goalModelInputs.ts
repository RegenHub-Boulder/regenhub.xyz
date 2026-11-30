/**
 * The "What it takes" model's starting numbers (T-538), from our own rows, each with where it came from. Pure: the
 * scoreboard reads the rows (lib/scoreboardData.ts), this picks the numbers, lib/goalModel.ts does the arithmetic.
 * A number we can't measure honestly yet (too few people behind it) falls back to an estimate, marked as one.
 */
import { REVENUE_GOALS, goalLine, goalOutcome, inputsSentence, outcomeSentences, type GoalOutcome, type ModelInputs } from "./goalModel";
import type { LeakFunnels } from "./leakFunnel";
import { isBilled, isGoodStanding } from "./membershipRevenue";
import { firstStartedAt, monthOf, payingMemberIds, started, usd, type SubRow } from "./scoreboard";
import { PLAN_BUCKETS, bucketOf, monthEndMs, monthStartMs, nextMonth, subsAt } from "./scoreboardMonths";
import { effectiveMonthlyCents } from "./stripeNet";

/** Complete months the churn and the new members' average are measured over. */
export const MODEL_MONTHS = 6;
/** Below these, a measured number is too thin to lean on and the estimate is used. */
export const MIN_CHURN_BASE = 30; // member-months
export const MIN_RATE_BASE = 5; // people whose window has closed
export const MIN_ARPU_BASE = 3; // new members

/** Estimates used when our own numbers are too thin. Michael's example (11-25) used 10% at each step. */
export const MODEL_ESTIMATES = { churn: 0.05, cameIn: 0.6, joined: 0.1, arpuCents: 5_000 } as const;

export interface Source {
  text: string;
  estimate: boolean;
}

export interface ModelDefaults {
  inputs: ModelInputs;
  sources: { churn: Source; steps: Source[]; arpu: Source };
  /** Free days approved (people new to the free-day way in) last complete month and this month so far. */
  topRecent: { lastMonth: string; last: number; thisMonth: string; soFar: number } | null;
}

export interface GoalModel {
  defaults: ModelDefaults;
  outcomes: GoalOutcome[];
}

const monthName = (key: string) =>
  new Date(`${key}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });

/** The last `n` complete Denver months before the month `now` is in, oldest first. */
export function completeMonths(now: Date, n = MODEL_MONTHS): string[] {
  const [y, m] = monthOf(now.toISOString()).split("-").map(Number);
  const out: string[] = [];
  for (let i = n; i >= 1; i--) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  return out;
}

/** Each paying member's net per month among these rows (the goal's paying members only). */
function payingNets(subs: readonly SubRow[]): Map<number, number> {
  const ids = payingMemberIds(subs);
  const out = new Map<number, number>();
  for (const s of subs) {
    if (!ids.has(s.member_id) || !isGoodStanding(s.status)) continue;
    out.set(s.member_id, (out.get(s.member_id) ?? 0) + effectiveMonthlyCents(s));
  }
  return out;
}

/**
 * Monthly churn from subscription history, by revenue (the model loses a share of revenue a month, so a desk leaving
 * weighs more than a day plan): for each complete month, the goal's paying members at its start and their net. Lost:
 * all of it for those with no billed subscription at the month's end, the drop for those billed for less (a move to a
 * cheaper plan). A past-due spell isn't a loss (its rows still count at the end); someone who left and came back within
 * the month isn't seen. Net lost over net at the months' starts, summed across the months; `lost` counts the members
 * who left outright.
 */
export function measuredChurn(subs: readonly SubRow[], now: Date, months = completeMonths(now)) {
  let lost = 0;
  let base = 0;
  let lostCents = 0;
  let baseCents = 0;
  for (const m of months) {
    const atStart = payingNets(subsAt(subs, monthStartMs(m)));
    const billedAtEnd = new Map<number, number>();
    for (const s of subsAt(subs, monthEndMs(m, now))) {
      if (isBilled(s.status)) billedAtEnd.set(s.member_id, (billedAtEnd.get(s.member_id) ?? 0) + effectiveMonthlyCents(s));
    }
    for (const [id, net] of atStart) {
      base += 1;
      baseCents += net;
      const end = billedAtEnd.get(id);
      if (end === undefined) lost += 1;
      lostCents += Math.max(0, net - (end ?? 0));
    }
  }
  return { lost, base, lostCents, baseCents, rate: baseCents > 0 ? lostCents / baseCents : null, months };
}

/** What new members pay: each member whose first subscription started in the window, at that plan's net. */
export function newMemberRevenue(subs: readonly SubRow[], now: Date, months = completeMonths(now)) {
  const from = monthStartMs(months[0]);
  const to = monthStartMs(nextMonth(months[months.length - 1]));
  const first = firstStartedAt(subs);
  const plans: { planKey: string; net: number }[] = [];
  for (const [memberId, at] of first) {
    if (at < from || at >= to) continue;
    const s = subs.find((x) => x.member_id === memberId && started(x) && Date.parse(x.created_at) === at);
    if (!s) continue;
    const net = effectiveMonthlyCents(s);
    if (net > 0) plans.push({ planKey: s.plan_key, net });
  }
  const mix = PLAN_BUCKETS.map((b) => ({ label: b.label, n: plans.filter((p) => bucketOf(p.planKey) === b.key).length })).filter((x) => x.n > 0);
  return {
    members: plans.length,
    avgCents: plans.length ? Math.round(plans.reduce((n, p) => n + p.net, 0) / plans.length) : null,
    mix: mix.map((x) => `${x.n} ${x.label}`).join(", "),
  };
}

export function modelDefaults(input: {
  subs: readonly SubRow[];
  now: Date;
  leaks: LeakFunnels | null;
  /** Today's net (the headline's): where the goals start from. */
  netCents: number;
}): ModelDefaults {
  const months = completeMonths(input.now);
  const span = `${monthName(months[0])}–${monthName(months[months.length - 1])}`;

  const churn = measuredChurn(input.subs, input.now, months);
  // A rate that rounds to 0.0% would say holding takes no one: the estimate stands in, as for no one leaving.
  const churnOk = churn.rate != null && churn.base >= MIN_CHURN_BASE && churn.rate >= 0.0005;
  const churnSource: Source = churnOk
    ? { estimate: false, text: `${usd(churn.lostCents)} of ${usd(churn.baseCents)} monthly revenue at the months' starts, ${span}, lost as members left (${churn.lost} of ${churn.base} member-months had no plan by the month's end) or moved to cheaper plans.` }
    : {
      estimate: true,
      text: churn.base < MIN_CHURN_BASE
        ? `Estimate: only ${churn.base} member-months on record for ${span}, too few to measure.`
        : churn.lostCents === 0
          ? `Estimate: no revenue was lost in ${span} (${churn.base} member-months), and 0% would say holding takes no one.`
          : `Estimate: ${usd(churn.lostCents)} of ${usd(churn.baseCents)} lost in ${span} rounds to 0.0%, which would say holding takes no one.`,
    };

  const door = input.leaks?.doors.find((d) => d.door === "free_day" && d.read) ?? null;
  const step = (key: "came_in" | "joined", estimate: number, words: string): { rate: number; source: Source } => {
    const s = door?.steps.find((x) => x.key === key)?.settled;
    if (s && s.prev >= MIN_RATE_BASE) {
      return { rate: s.reached / s.prev, source: { estimate: false, text: `${s.reached} of ${s.prev} ${words} (Where people drop off, free days).` } };
    }
    return {
      rate: estimate,
      source: { estimate: true, text: door ? `Estimate: only ${s?.prev ?? 0} people to measure this by so far, too few.` : "Estimate: the free-day funnel couldn't be read." },
    };
  };
  const cameIn = step("came_in", MODEL_ESTIMATES.cameIn, "came in, of free days approved 30+ days ago");
  const joined = step("joined", MODEL_ESTIMATES.joined, "of those who came in joined, of free days approved 60+ days ago");

  const fresh = newMemberRevenue(input.subs, input.now, months);
  const nets = [...payingNets(input.subs).values()];
  const today = nets.length > 0 ? Math.round(nets.reduce((a, b) => a + b, 0) / nets.length) : null;
  const arpu: { cents: number; source: Source } = fresh.members >= MIN_ARPU_BASE && fresh.avgCents != null
    ? { cents: fresh.avgCents, source: { estimate: false, text: `Average of the ${fresh.members} members who first joined ${span}, at their first plan's net (${fresh.mix}).` } }
    : today != null
      ? { cents: today, source: { estimate: true, text: `Stand-in: the average of today's ${nets.length} paying members, since only ${fresh.members} first joined ${span}.` } }
      : { cents: MODEL_ESTIMATES.arpuCents, source: { estimate: true, text: "Estimate: no paying members to average yet." } };

  const thisMonth = monthOf(input.now.toISOString());
  const lastMonth = months[months.length - 1];
  const count = (m: string) => door?.cohorts.find((c) => c.month === m)?.started ?? 0;

  // Rounded once here (0.1%, whole dollars), so the page's editable inputs and the MCP compute from the same numbers.
  const r1 = (x: number) => Math.round(x * 1000) / 1000;
  return {
    inputs: {
      churn: r1(churnOk ? churn.rate! : MODEL_ESTIMATES.churn),
      top: "free days approved",
      steps: [{ label: "come in", rate: r1(cameIn.rate) }, { label: "join", rate: r1(joined.rate) }],
      arpuCents: Math.round(arpu.cents / 100) * 100,
    },
    sources: { churn: churnSource, steps: [cameIn.source, joined.source], arpu: arpu.source },
    topRecent: door ? { lastMonth, last: count(lastMonth), thisMonth, soFar: count(thisMonth) } : null,
  };
}

/** The model with its starting numbers, for the page's first render and the MCP. */
export function goalModel(input: Parameters<typeof modelDefaults>[0]): GoalModel {
  const defaults = modelDefaults(input);
  return { defaults, outcomes: REVENUE_GOALS.map((g) => goalOutcome(g, input.netCents, input.now, defaults.inputs)) };
}

/** The goals and the model as text (the MCP's scoreboard_summary): the same sentences the page shows. */
export function modelLines(model: GoalModel, nowCents: number): string[] {
  const { defaults } = model;
  const src = defaults.sources;
  const lines = ["### Goals and what it takes", ...REVENUE_GOALS.map((g) => `- ${goalLine(g, nowCents)}`), "", inputsSentence(defaults.inputs)];
  lines.push(
    `- Lost a month: ${src.churn.text}`,
    `- Come in: ${src.steps[0].text}`,
    `- Join: ${src.steps[1].text}`,
    `- A new member pays: ${src.arpu.text}`,
  );
  for (const o of model.outcomes) lines.push("", `**${o.goal.title}**`, ...outcomeSentences(o, defaults.inputs));
  const r = defaults.topRecent;
  if (r) lines.push("", `Free days approved (people new to it): ${r.last} in ${monthName(r.lastMonth)}, ${r.soFar} so far in ${monthName(r.thisMonth)}.`);
  lines.push("Counts only the free-day way in: members who join after a day pass or a night lower these numbers.");
  return lines;
}
