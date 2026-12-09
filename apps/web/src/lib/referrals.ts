/**
 * Referrals, one level (T-662, migration 079; RegenHub family meeting 2026-12-09). The rules, pure and client-safe:
 * the link's cookie and where it may send someone, the code a member gets, the 20% × 12-month credit, the DRI
 * checklist and the coopetition leaderboard. Reads and writes are in lib/referralsData.ts.
 *
 * Accounting only: nothing here touches Stripe. An admin applies a credit by hand.
 */
import { effectiveMonthlyCents } from "@/lib/stripeNet";
import { memberDisplayName } from "@/lib/memberMarks";
import { isGoodStanding } from "@/lib/membershipRevenue";

/** The first-party cookie /r/<code> sets: the code, nothing else. */
export const REFERRAL_COOKIE = "rh_ref";
export const REFERRAL_COOKIE_MAX_AGE = 30 * 24 * 60 * 60;

/** Where /r/<code>?to= may send someone. Anything else (another site, `//host`, a path not listed) goes to /freeday. */
export const REFERRAL_TARGETS = ["/freeday", "/membership", "/apply", "/"] as const;
export const DEFAULT_REFERRAL_TARGET = "/freeday";

/** The defaults migration 079 writes on each row: 20% for 12 months. Rows carry their own, which win. */
export const CREDIT_RATE_BPS = 2000;
export const CREDIT_MONTHS = 12;

const CODE_RE = /^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/;

/** A code as typed or carried in a cookie, lowercased; null unless it has the shape migration 079 allows. */
export function normalizeCode(raw: string | null | undefined): string | null {
  const code = (raw ?? "").trim().toLowerCase();
  return CODE_RE.test(code) ? code : null;
}

/** Exactly one of REFERRAL_TARGETS, compared as a whole string, else the free day. */
export function safeReferralTarget(to: string | null | undefined): string {
  return (REFERRAL_TARGETS as readonly string[]).includes(to ?? "") ? (to as string) : DEFAULT_REFERRAL_TARGET;
}

/** The raw `rh_ref` value from a request's Cookie header, or null. */
export function referralCookieRaw(header: string | null | undefined): string | null {
  for (const part of (header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at < 0 || part.slice(0, at).trim() !== REFERRAL_COOKIE) continue;
    try {
      return decodeURIComponent(part.slice(at + 1).trim()) || null;
    } catch {
      return null;
    }
  }
  return null;
}

const slug = (s: string) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
  .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/**
 * The codes to try for a member, in order: their first name ("ana"), then with their last initial ("ana-s"), then
 * numbered ("ana-2", "ana-3", …). Readable, and no more of their name than a first name and an initial.
 */
export function codeCandidates(name: string, count = 30): string[] {
  const parts = name.trim().split(/\s+/).map(slug).filter(Boolean);
  let base = (parts[0] ?? "").slice(0, 24).replace(/-+$/, "");
  if (base.length < 2) base = `member${base ? `-${base}` : ""}`;
  const out = [base];
  const initial = parts.length > 1 ? parts[parts.length - 1][0] : null;
  if (initial) out.push(`${base}-${initial}`);
  for (let n = 2; out.length < count; n++) out.push(`${base}-${n}`);
  return out.filter((c) => CODE_RE.test(c));
}

// ---------- DRI onboarding ----------

/** The five things a referrer does for the person they brought (they're that person's DRI). */
export const DRI_STEPS = [
  { key: "welcomed", column: "dri_welcomed_at", label: "Welcomed" },
  { key: "door_code", column: "dri_door_code_at", label: "Door code set" },
  { key: "profile", column: "dri_profile_at", label: "Profile complete" },
  { key: "chat", column: "dri_chat_at", label: "Joined chat" },
  { key: "first_event", column: "dri_first_event_at", label: "First event" },
] as const;
export type DriStepKey = (typeof DRI_STEPS)[number]["key"];
export type DriColumn = (typeof DRI_STEPS)[number]["column"];

export const driStep = (key: unknown) => DRI_STEPS.find((s) => s.key === key) ?? null;
export const driDoneCount = (row: Partial<Record<DriColumn, string | null>>) =>
  DRI_STEPS.filter((s) => !!row[s.column]).length;

// ---------- Statuses ----------

export const REFERRAL_STATUSES = ["invited", "visited", "applied", "active_member", "churned"] as const;
export type ReferralStatus = (typeof REFERRAL_STATUSES)[number];
export const REFERRAL_STATUS_LABEL: Record<ReferralStatus, string> = {
  invited: "Invited",
  visited: "Came in",
  applied: "Applied",
  active_member: "Member",
  churned: "Left",
};
/** Got at least as far as coming in (a member who left came in once). */
export const reachedVisit = (s: string) => s !== "invited";

export const WARM_STATUSES = ["to_reach_out", "invited", "visited", "joined", "passed"] as const;
export type WarmStatus = (typeof WARM_STATUSES)[number];
export const WARM_STATUS_LABEL: Record<WarmStatus, string> = {
  to_reach_out: "To reach out",
  invited: "Invited",
  visited: "Came in",
  joined: "Joined",
  passed: "Not now",
};
/** The drive's goal: five warm invites each. The list holds a few more, for the ones who say not now. */
export const WARM_GOAL = 5;
export const WARM_LIMIT = 20;

// ---------- Credit ----------

/** `date` plus `n` calendar months, the day held at the month's end when it runs over (Jan 31 + 1 = Feb 28/29). */
export function addMonths(date: Date, n: number): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + n;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(date.getUTCDate(), last), date.getUTCHours(), date.getUTCMinutes(),
    date.getUTCSeconds(), date.getUTCMilliseconds()));
}

/** Whole calendar months from `a` to `b` (0 when b is before a month has passed). */
export function fullMonthsBetween(a: Date, b: Date): number {
  if (b < a) return 0;
  let n = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());
  while (n > 0 && addMonths(a, n) > b) n--;
  return n;
}

export interface CreditSub {
  status: string;
  monthly_cents: number;
  net_cents?: number | null;
  created_at?: string | null;
  canceled_at?: string | null;
  past_due_since?: string | null;
  updated_at?: string | null;
}

export type CreditState = "none" | "earning" | "paused" | "ended" | "churned";

export interface Credit {
  /** Owed for this month: the row's share of what they pay now, while active/trialing and inside its months; else 0. */
  monthlyCents: number;
  /** The row's credit months (12 unless an admin set otherwise). */
  months: number;
  /** When the credit months run out (null before conversion). */
  endsAt: string | null;
  /** Credit months so far that began while a subscription of theirs was paying (the converting month is the first). */
  monthsCredited: number;
  /** Estimate: each credited month at the rate of the subscription paying then (its net today). */
  accruedCents: number;
  state: CreditState;
}

const share = (cents: number, bps: number) => Math.round((cents * bps) / 10_000);
const paying = (s: CreditSub) => isGoodStanding(s.status);

/** Statuses that keep the row but aren't paying right now (an open renewal on USDC is `incomplete`). */
const LATE = new Set(["past_due", "unpaid", "paused", "incomplete"]);

/**
 * When a subscription paid: from its start until it went late (`past_due_since`), ended (`canceled_at`, stamped by
 * every path that ends a row), or now if it still pays. A late row with no date stops at its last update. A row that
 * never paid (`incomplete`, `incomplete_expired`) or a canceled one with no date gets no span. A past due that
 * recovered clears `past_due_since`, so those weeks count: a known approximation of an estimate.
 */
function payingSpan(s: CreditSub, now: Date): [number, number] | null {
  const from = s.created_at ? Date.parse(s.created_at) : NaN;
  if (Number.isNaN(from)) return null;
  if (paying(s)) return [from, now.getTime()];
  const dated = [s.past_due_since, s.canceled_at].filter((d): d is string => !!d).map(Date.parse);
  if (dated.length) return [from, Math.min(...dated)];
  if (["past_due", "unpaid", "paused"].includes(s.status) && s.updated_at) return [from, Date.parse(s.updated_at)];
  return null;
}

/**
 * The one-level credit for one referral: `credit_rate_bps` of the referred member's own monthly rent (net of
 * discounts, never above list: effectiveMonthlyCents), for `credit_months` from `converted_at`. Only that member's
 * subscriptions go in, so nothing flows from the people they bring in turn. Paying means active or trialing (the
 * Scoreboard's definition, lib/membershipRevenue.ts); past due pauses it, leaving stops it, month 13 ends it.
 */
export function creditFor(input: {
  rateBps: number;
  months: number;
  convertedAt: string | null;
  subs: readonly CreditSub[];
  now: Date;
}): Credit {
  const { rateBps, months, convertedAt, subs, now } = input;
  if (!convertedAt) return { monthlyCents: 0, months, endsAt: null, monthsCredited: 0, accruedCents: 0, state: "none" };
  const start = new Date(convertedAt);
  const ends = addMonths(start, months);
  const payingNow = subs.filter(paying);
  const rateNow = share(payingNow.reduce((sum, s) => sum + effectiveMonthlyCents(s), 0), rateBps);

  // Each credit month counts when it begins inside a span in which one of their subscriptions was paying.
  const spans = subs.flatMap((s) => {
    const span = payingSpan(s, now);
    return span ? [{ span, rate: share(effectiveMonthlyCents(s), rateBps) }] : [];
  });
  let monthsCredited = 0;
  let accruedCents = 0;
  for (let m = 0; m < months; m++) {
    const t = addMonths(start, m).getTime();
    if (t > now.getTime()) break;
    const covering = spans.filter(({ span }) => span[0] <= t && t <= span[1]);
    if (!covering.length) continue;
    monthsCredited++;
    accruedCents += covering.reduce((sum, c) => sum + c.rate, 0); // as monthlyCents: every sub paying then
  }

  const state: CreditState = now >= ends ? "ended" : payingNow.length ? "earning"
    : subs.some((s) => LATE.has(s.status)) ? "paused" : "churned";
  return { monthlyCents: state === "earning" ? rateNow : 0, months, endsAt: ends.toISOString(), monthsCredited, accruedCents, state };
}

export const CREDIT_STATE_LABEL: Record<CreditState, string> = {
  none: "Not a member yet",
  earning: "Earning",
  paused: "Paused: their payment is late",
  ended: "Credit months done",
  churned: "Stopped: they left",
};

// ---------- Leaderboard ----------

export interface LeaderInput {
  referrerId: number;
  name: string;
  listed: boolean;
  referrals: readonly { status: string; driDone: number; monthlyCents: number }[];
}

/** One referrer on the coopetition board: counts only, never who they brought. */
export interface LeaderRow {
  rank: number;
  name: string;
  invited: number;
  visited: number;
  converted: number;
  /** DRI steps done over all the steps for everyone they brought, 0–100. */
  driPercent: number;
  monthlyCreditCents: number;
  mine: boolean;
}

/** Ranked by members brought (active now), then came in, then invited; ties share a rank. */
export function leaderboard(inputs: readonly LeaderInput[], viewerId: number | null): LeaderRow[] {
  const rows = inputs.filter((i) => i.referrals.length > 0).map((i) => {
    const steps = i.referrals.reduce((sum, r) => sum + r.driDone, 0);
    return {
      rank: 0,
      name: memberDisplayName(i.name, i.listed),
      invited: i.referrals.length,
      visited: i.referrals.filter((r) => reachedVisit(r.status)).length,
      converted: i.referrals.filter((r) => r.status === "active_member").length,
      driPercent: Math.round((100 * steps) / (DRI_STEPS.length * i.referrals.length)),
      monthlyCreditCents: i.referrals.reduce((sum, r) => sum + r.monthlyCents, 0),
      mine: i.referrerId === viewerId,
    };
  });
  rows.sort((a, b) => b.converted - a.converted || b.visited - a.visited || b.invited - a.invited || a.name.localeCompare(b.name));
  rows.forEach((r, i) => {
    const prev = rows[i - 1];
    r.rank = prev && prev.converted === r.converted && prev.visited === r.visited && prev.invited === r.invited ? prev.rank : i + 1;
  });
  return rows;
}

// ---------- CSV ----------

/**
 * One CSV cell. A cell a spreadsheet would read as a formula (starting =, +, -, @, tab or CR) gets a leading
 * apostrophe, so a name typed as `=HYPERLINK(…)` stays text; then the usual quoting.
 */
export function csvCell(v: string | number | null | undefined): string {
  let s = v == null ? "" : String(v);
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const toCsv = (header: readonly string[], rows: readonly (readonly (string | number | null)[])[]) =>
  [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\n") + "\n";

/** A credit in dollars: "$6", or "$5.40" when it has cents. */
export function formatCredit(cents: number): string {
  const d = cents / 100;
  return `$${Number.isInteger(d) ? d.toFixed(0) : d.toFixed(2)}`;
}
