/**
 * "What it takes" on /admin/scoreboard (T-538): how many new members a month, and how many people at the top of the
 * funnel, it takes to reach each revenue goal by its date and then to hold it. Michael (family meeting, 11-25): "if we
 * have this goal of we want to be making $5K MRR ... what that looks like in terms of like retention rate and like how
 * many people we need to have at the top of the funnel and like how different conversion rates affect that."
 *
 * Pure and client-safe: the page's inputs are editable in the browser (not saved), so the arithmetic runs there too.
 * The real-data defaults are worked out in lib/goalModelInputs.ts.
 *
 * The model, per month: revenue R loses a share c (churn) and gains n new members paying a each.
 *   R(t+1) = R(t)·(1 − c) + n·a
 * - Hold a goal G: n = c·G / a (replace what churn takes).
 * - Reach G in T months from R0: R(T) = R0·(1−c)^T + n·a·(1 − (1−c)^T)/c, solved for n (c = 0: n = (G − R0)/(a·T)).
 * - Top of the funnel: n divided by every step's conversion rate, step by step from the bottom.
 * Revenue rather than head count, so a $30 day plan and a $250 desk both count at what they pay (Kevin, 11-25).
 */
import { LONG_TERM_WORDS, SCOREBOARD_GOALS, usd } from "./scoreboard";

/** What the short-term goal covers (the long-term one's words are LONG_TERM_WORDS, lib/scoreboard.ts). */
export const SHORT_TERM_LABEL = "rent, a cleaner and snacks";

export interface RevenueGoal {
  key: "short" | "long";
  title: string;
  /** What the figure covers, in words only (no amounts). */
  covers: string;
  targetCents: number;
  /** YYYY-MM-DD, America/Denver. */
  date: string;
}

export const REVENUE_GOALS: readonly RevenueGoal[] = [
  { key: "short", title: "Short term", covers: SHORT_TERM_LABEL, targetCents: SCOREBOARD_GOALS.revenueGoalCents, date: SCOREBOARD_GOALS.goalDate },
  { key: "long", title: "Long term", covers: LONG_TERM_WORDS, targetCents: SCOREBOARD_GOALS.longTermGoalCents, date: SCOREBOARD_GOALS.longTermGoalDate },
];

/** One funnel step: people at the step before → this one. */
export interface FunnelStep {
  /** The people at this step, plural noun phrase for the sentence ("come in"). */
  label: string;
  /** 0–1. */
  rate: number;
}

export interface ModelInputs {
  /** Share of paying members lost per month, 0–1. */
  churn: number;
  /** What the top of the funnel is ("free days approved"). */
  top: string;
  /** In order from the top; the last step's people are new members. */
  steps: readonly FunnelStep[];
  /** What a new member pays per month, net (cents). */
  arpuCents: number;
}

export interface GoalOutcome {
  goal: RevenueGoal;
  /** Months left until the goal date (fractional); 0 once it has passed. */
  monthsLeft: number;
  reached: boolean;
  /** New members a month to get from today to the goal by its date; null once reached or the date has passed. */
  growNew: number | null;
  /** New members a month to hold the goal once there. */
  holdNew: number;
  /** People needed at each level for growNew / holdNew, top first, ending with the new members. */
  growFunnel: number[] | null;
  holdFunnel: number[];
}

const MONTH_MS = (365.25 / 12) * 86_400_000;
const denverNoon = (date: string) => Date.parse(`${date}T19:00:00Z`);

/** New members a month that hold revenue at `goalCents`. */
export function holdNewMembers(goalCents: number, churn: number, arpuCents: number): number {
  if (churn <= 0) return 0;
  return arpuCents > 0 ? (churn * goalCents) / arpuCents : Infinity;
}

/** New members a month (the same each month) that take revenue from `fromCents` to `goalCents` in `months`. */
export function growNewMembers(fromCents: number, goalCents: number, months: number, churn: number, arpuCents: number): number {
  if (fromCents >= goalCents) return 0;
  if (months <= 0 || arpuCents <= 0) return Infinity;
  if (churn <= 0) return (goalCents - fromCents) / (arpuCents * months);
  const keep = Math.pow(1 - churn, months);
  return ((goalCents - fromCents * keep) * churn) / (arpuCents * (1 - keep));
}

/** People at each level, top first, so that `members` come out the bottom. A 0% step needs infinitely many. */
export function funnelFor(members: number, steps: readonly FunnelStep[]): number[] {
  const out = [members];
  for (let i = steps.length - 1; i >= 0; i--) out.unshift(out[0] === 0 ? 0 : steps[i].rate > 0 ? out[0] / steps[i].rate : Infinity);
  return out;
}

export function goalOutcome(goal: RevenueGoal, nowCents: number, now: Date, inputs: ModelInputs): GoalOutcome {
  const monthsLeft = Math.max(0, (denverNoon(goal.date) - now.getTime()) / MONTH_MS);
  const reached = nowCents >= goal.targetCents;
  const growNew = reached || monthsLeft <= 0 ? null : growNewMembers(nowCents, goal.targetCents, monthsLeft, inputs.churn, inputs.arpuCents);
  const holdNew = holdNewMembers(goal.targetCents, inputs.churn, inputs.arpuCents);
  return {
    goal, monthsLeft, reached, growNew, holdNew,
    growFunnel: growNew == null ? null : funnelFor(growNew, inputs.steps),
    holdFunnel: funnelFor(holdNew, inputs.steps),
  };
}

// ── Words ────────────────────────────────────────────────────────────────────

/** "about 2", "about 0.4", "about 1,200"; a number that can't be reached reads as such. */
export function about(n: number): string {
  if (!Number.isFinite(n)) return "no number of";
  if (n <= 0) return "0";
  if (n < 0.05) return "under 0.1";
  const shown = n < 10 ? Math.round(n * 10) / 10 : Math.round(n);
  return `about ${shown.toLocaleString("en-US")}`;
}

const pctWord = (r: number) => `${Math.round(r * 1000) / 10}%`;

export const longDate = (date: string) =>
  new Date(`${date}T19:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Denver" });

/** "200 free days approved → 20 come in → 2 join". */
export function funnelWords(funnel: readonly number[], inputs: ModelInputs): string {
  const parts = [`${about(funnel[0]).replace(/^about /, "")} ${inputs.top}`];
  inputs.steps.forEach((s, i) => parts.push(`${about(funnel[i + 1]).replace(/^about /, "")} ${s.label}`));
  return parts.join(" → ");
}

/** The goal and where we are: one line, the long-term goal as one figure with its words. */
export function goalLine(goal: RevenueGoal, nowCents: number): string {
  const pct = goal.targetCents > 0 ? Math.round((nowCents / goal.targetCents) * 100) : 0;
  return `${goal.title}: ${usd(goal.targetCents)}/mo by ${longDate(goal.date)} (${goal.covers}). Today ${usd(nowCents)}/mo, ${pct}%.`;
}

/** The model's plain sentences for one goal. */
export function outcomeSentences(o: GoalOutcome, inputs: ModelInputs): string[] {
  const target = usd(o.goal.targetCents);
  if (inputs.arpuCents <= 0 && !(o.reached && inputs.churn <= 0)) {
    return [o.reached
      ? `We're at ${target} or more already, but at $0 a new member no number of new members holds it.`
      : `At $0 a new member, no number of new members reaches or holds ${target}.`];
  }
  const out: string[] = [];
  if (o.reached) out.push(`We're at ${target} or more already.`);
  else if (o.growNew == null) out.push(`The date for ${target} has passed.`);
  else {
    out.push(
      `To reach ${target} by ${longDate(o.goal.date)} we need ${about(o.growNew)} new members a month, ` +
        `which at these rates means ${about(o.growFunnel![0])} ${inputs.top} a month (${funnelWords(o.growFunnel!, inputs)}).`,
    );
  }
  out.push(
    `To hold ${target} we need ${about(o.holdNew)} new members a month, which means ${about(o.holdFunnel[0])} ${inputs.top} a month.`,
  );
  return out;
}

/** The assumptions in one line, for the MCP and the copy text. */
export function inputsSentence(inputs: ModelInputs): string {
  const steps = inputs.steps.map((s) => `${pctWord(s.rate)} ${s.label}`).join(", then ");
  return `Assumes ${pctWord(inputs.churn)} of paying members lost a month; of ${inputs.top}, ${steps}; a new member pays ${usd(inputs.arpuCents)}/mo.`;
}
