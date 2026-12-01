/**
 * Site visits on the scoreboard (T-497): regenhub.xyz's visits and page views, from Cloudflare's own analytics. Pure:
 * the query text, the parse of Cloudflare's answer and the counts. The read is lib/siteVisitsData.ts.
 *
 * Dataset: `httpRequests1dGroups` (one row per UTC day: `sum { requests pageViews }`, `uniq { uniques }`). The adaptive
 * dataset has a `visits` field, but Cloudflare keeps it only "at least 31 days on every plan" (docs, GraphQL API
 * limits), too short for 8 weeks and last month. So a visit here is Cloudflare's daily unique visitor: one IP address
 * on one UTC day; a week's or a month's visits are those days added up. Page views are Cloudflare's: responses that
 * are HTML pages, bots included.
 */

export const SITE_WEEKS = 8;

export interface SiteDay {
  /** YYYY-MM-DD, a UTC day (Cloudflare's). */
  date: string;
  visits: number;
  pageViews: number;
}

/** A week (Monday to Sunday, UTC days) or a month; null counts = before what Cloudflare keeps. */
export interface SitePeriod {
  /** The first day (a week) or YYYY-MM (a month). */
  key: string;
  visits: number | null;
  pageViews: number | null;
  /** Still running: counts so far. */
  soFar: boolean;
}

export interface SiteVisits {
  /** Today, UTC. */
  today: string;
  /** The first day Cloudflare keeps on this plan (null: it didn't say, so the whole range was asked for). */
  oldest: string | null;
  weeks: SitePeriod[];
  thisMonth: SitePeriod;
  lastMonth: SitePeriod;
}

// ── The query ────────────────────────────────────────────────────────────────

/** How far back Cloudflare lets this zone read the daily dataset. One line: Cloudflare asks for single-line queries. */
export const REACH_QUERY =
  "query Reach($zoneTag: string) { viewer { zones(filter: { zoneTag: $zoneTag }) { settings { httpRequests1dGroups { enabled notOlderThan maxDuration } } } } }";

export const DAYS_QUERY =
  "query SiteDays($zoneTag: string, $since: Date, $until: Date) { viewer { zones(filter: { zoneTag: $zoneTag }) { " +
  "httpRequests1dGroups(limit: 100, filter: { date_geq: $since, date_leq: $until }, orderBy: [date_ASC]) { " +
  "dimensions { date } sum { requests pageViews } uniq { uniques } } } } }";

// ── Dates (UTC days) ─────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
const ms = (date: string) => Date.parse(`${date}T00:00:00Z`);
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
export const addDays = (date: string, n: number) => iso(ms(date) + n * DAY_MS);
/** The Monday on or before `date`. */
export const mondayOf = (date: string) => addDays(date, -((new Date(ms(date)).getUTCDay() + 6) % 7));
const monthStart = (month: string) => `${month}-01`;
export const prevMonth = (month: string) => {
  const [y, m] = month.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
};

/** The days to ask for: from the earlier of the 8 weeks' first Monday and last month's first day, to today.
 *  `month` is the scoreboard's current month (America/Denver), which runs a few hours behind UTC on the 1st. */
export function wantedRange(today: string, month = today.slice(0, 7), weeks = SITE_WEEKS): { since: string; until: string } {
  const firstMonday = addDays(mondayOf(today), -7 * (weeks - 1));
  const lastMonthStart = monthStart(prevMonth(month));
  return { since: firstMonday < lastMonthStart ? firstMonday : lastMonthStart, until: today };
}

/** The first day inside Cloudflare's reach (`notOlderThan` seconds back from `now`), as a whole UTC day. */
export const oldestKept = (now: Date, notOlderThan: number) => iso(Math.ceil((now.getTime() - notOlderThan * 1000) / DAY_MS) * DAY_MS);

// ── The parse ────────────────────────────────────────────────────────────────

export class SiteVisitsError extends Error {}

type Obj = Record<string, unknown>;
const obj = (x: unknown): Obj | null => (x && typeof x === "object" && !Array.isArray(x) ? (x as Obj) : null);

/** Cloudflare's answer to either query, down to the one zone; throws on errors, a missing zone or a bad shape. */
function zoneOf(json: unknown): Obj {
  const body = obj(json);
  if (!body) throw new SiteVisitsError("Cloudflare's answer wasn't JSON");
  const errors = Array.isArray(body.errors) ? body.errors : [];
  if (errors.length > 0) {
    const words = errors.map((e) => String(obj(e)?.message ?? e)).join("; ");
    throw new SiteVisitsError(`Cloudflare said: ${words}`);
  }
  const zones = obj(obj(body.data)?.viewer)?.zones;
  if (!Array.isArray(zones)) throw new SiteVisitsError("Cloudflare's answer had no zones");
  const zone = obj(zones[0]);
  // An unknown zone, or one the token can't read, comes back as an empty list.
  if (!zone) throw new SiteVisitsError("Cloudflare returned no zone: check CF_ZONE_ID and the token's zone");
  return zone;
}

const count = (x: unknown): number => {
  const n = typeof x === "string" ? Number(x) : x;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : NaN;
};

/** The days from the DAYS_QUERY answer, oldest first. */
export function parseDays(json: unknown): SiteDay[] {
  const groups = zoneOf(json).httpRequests1dGroups;
  if (!Array.isArray(groups)) throw new SiteVisitsError("Cloudflare's answer had no httpRequests1dGroups");
  const days = groups.map((g) => {
    const row = obj(g);
    const date = obj(row?.dimensions)?.date;
    const day = {
      date: typeof date === "string" ? date : "",
      visits: count(obj(row?.uniq)?.uniques),
      pageViews: count(obj(row?.sum)?.pageViews),
    };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day.date) || Number.isNaN(day.visits) || Number.isNaN(day.pageViews)) {
      throw new SiteVisitsError("Cloudflare's answer had a day without a date, uniques or pageViews");
    }
    return day;
  });
  return days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/** The REACH_QUERY answer: whether the daily dataset is on, how far back it reads and how wide one query may be
 *  (seconds; null if unsaid). */
export function parseReach(json: unknown): { enabled: boolean; notOlderThan: number | null; maxDuration: number | null } {
  const s = obj(obj(zoneOf(json).settings)?.httpRequests1dGroups);
  if (!s) throw new SiteVisitsError("Cloudflare's answer had no settings for httpRequests1dGroups");
  const secs = (x: unknown) => {
    const n = count(x);
    return Number.isNaN(n) || n === 0 ? null : n;
  };
  return { enabled: s.enabled !== false, notOlderThan: secs(s.notOlderThan), maxDuration: secs(s.maxDuration) };
}

/** [since, until] cut into ranges of at most `days` days each (one query each), oldest first. */
export function chunkRange(since: string, until: string, days: number): { since: string; until: string }[] {
  const step = Math.max(1, Math.floor(days));
  const out: { since: string; until: string }[] = [];
  for (let from = since; from <= until; from = addDays(from, step)) {
    const to = addDays(from, step - 1);
    out.push({ since: from, until: to < until ? to : until });
  }
  return out;
}

// ── The counts ───────────────────────────────────────────────────────────────

/** Visits and page views over [from, to]; null when part of it is before what Cloudflare keeps. */
function sumOver(days: readonly SiteDay[], from: string, to: string, oldest: string | null): Pick<SitePeriod, "visits" | "pageViews"> {
  if (oldest && from < oldest) return { visits: null, pageViews: null };
  let visits = 0;
  let pageViews = 0;
  for (const d of days) {
    if (d.date >= from && d.date <= to) {
      visits += d.visits;
      pageViews += d.pageViews;
    }
  }
  return { visits, pageViews };
}

/** The last `weeks` Monday-to-Sunday weeks (UTC days), oldest first; the last one is this week, so far. */
export function weeklyVisits(days: readonly SiteDay[], today: string, oldest: string | null, weeks = SITE_WEEKS): SitePeriod[] {
  const thisMonday = mondayOf(today);
  return Array.from({ length: weeks }, (_, i) => {
    const start = addDays(thisMonday, -7 * (weeks - 1 - i));
    return { key: start, ...sumOver(days, start, addDays(start, 6), oldest), soFar: i === weeks - 1 };
  });
}

/** This month so far and last month whole. `month` is the scoreboard's (Denver) month, so the keys match the month
 *  table's rows; the days are Cloudflare's UTC days. */
export function monthVisits(
  days: readonly SiteDay[], today: string, oldest: string | null, month = today.slice(0, 7),
): { thisMonth: SitePeriod; lastMonth: SitePeriod } {
  const last = prevMonth(month);
  return {
    thisMonth: { key: month, ...sumOver(days, monthStart(month), today, oldest), soFar: true },
    lastMonth: { key: last, ...sumOver(days, monthStart(last), addDays(monthStart(month), -1), oldest), soFar: false },
  };
}

export function siteVisits(days: readonly SiteDay[], today: string, oldest: string | null, month = today.slice(0, 7)): SiteVisits {
  return { today, oldest, weeks: weeklyVisits(days, today, oldest), ...monthVisits(days, today, oldest, month) };
}

/** A month's visits for the month table (its months are Denver months; these are UTC days, close enough to say so). */
export function siteForMonth(read: SiteVisits | "failed" | null, month: string): Pick<SitePeriod, "visits" | "pageViews"> | null {
  if (read == null || read === "failed") return null;
  const p = [read.thisMonth, read.lastMonth].find((x) => x.key === month);
  return p && p.visits != null ? { visits: p.visits, pageViews: p.pageViews } : null;
}

// ── Words ────────────────────────────────────────────────────────────────────

const n = (x: number) => x.toLocaleString("en-US");
const plural = (x: number, one: string, many: string) => `${n(x)} ${x === 1 ? one : many}`;
export const monthWord = (month: string) =>
  new Date(`${month}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "long", timeZone: "UTC" });

/**
 * One month of the way in, as a line: "November: 1,240 site visits → 12 free days approved → 2 new members." Visits
 * are left out when they aren't known (Cloudflare not set up, unreadable, or before what it keeps).
 */
export function visitFunnelLine(input: {
  month: string;
  soFar: boolean;
  visits: number | null;
  freeDays: number | null;
  members: number | null;
}): string | null {
  const parts = [
    input.visits != null ? plural(input.visits, "site visit", "site visits") : null,
    input.freeDays != null ? plural(input.freeDays, "free day approved", "free days approved") : null,
    input.members != null ? plural(input.members, "new member", "new members") : null,
  ].filter((p): p is string => p != null);
  if (parts.length === 0) return null;
  return `${input.soFar ? `${monthWord(input.month)} so far` : monthWord(input.month)}: ${parts.join(" → ")}.`;
}

/** "Nov 24": a week by its Monday. */
export const weekWord = (start: string) =>
  new Date(`${start}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** The read as text (the MCP's scoreboard_summary). */
export function siteVisitsLines(read: SiteVisits | "failed" | null): string[] {
  if (read == null) return [];
  const lines = ["### Site visits (regenhub.xyz, Cloudflare; a visit = one visitor's IP on one UTC day)"];
  if (read === "failed") return [...lines, "Couldn't read visits from Cloudflare."];
  const cell = (x: number | null) => (x == null ? "—" : n(x));
  lines.push("| week of | visits | page views |", "|---|---|---|");
  for (const w of read.weeks) lines.push(`| ${w.key}${w.soFar ? " (so far)" : ""} | ${cell(w.visits)} | ${cell(w.pageViews)} |`);
  const m = (p: SitePeriod) => `${monthWord(p.key)}${p.soFar ? " so far" : ""}: ${cell(p.visits)} visits, ${cell(p.pageViews)} page views`;
  lines.push(`${m(read.thisMonth)}. ${m(read.lastMonth)}.`);
  if (read.oldest) lines.push(`Cloudflare keeps this from ${read.oldest} on ("—" is before that).`);
  return lines;
}
