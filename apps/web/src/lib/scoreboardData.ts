/**
 * Reads what /admin/scoreboard shows. Server only (service client, after the staff gate). Every count is done by
 * the pure functions in lib/scoreboard.ts; this file only fetches rows. Nothing here is written or sent anywhere.
 */
import type { createServiceClient } from "@/lib/supabase/admin";
import { compileAudience } from "@/lib/newsletter";
import { issueProgress } from "@/lib/newsletterSend";
import { fetchAttendance, fetchCollectiveEvents } from "@/lib/regenos/events";
import { mapLimit } from "@/lib/mapLimit";
import { isMissingColumn, membershipInvoices } from "@/lib/onchain/invoiceKind";
import { dateIn } from "@/lib/series";
import { readFreeDayFacts } from "@/lib/freeDayData";
import { readAll } from "@/lib/supabase/readAll";
import { handleFor } from "@/lib/techne/did";
import { AuditAction, logAction } from "@/lib/auditLog";
import { REASON_MAX, normalizeReason } from "@/lib/scoreboardActionKinds";
import { readLeakFunnels } from "@/lib/leakFunnelData";
import type { LeakFunnels } from "@/lib/leakFunnel";
import { goalModel } from "@/lib/goalModelInputs";
import { readSiteVisits, type SiteVisitsRead } from "@/lib/siteVisitsData";
import { siteForMonth, visitFunnelLine } from "@/lib/siteVisits";
import {
  SCOREBOARD_GOALS, SCOREBOARD_TZ, canceledSince, dayPassPool, followupFunnel, funnelByMonth, goalPace, goalProgress, headlineText, lastMonths,
  lastVisits, passBuyersNeverSubscribed, subscriptionFlow, turnoutBySeries,
  type MemberRow, type SubRow, type TurnoutEvent,
} from "@/lib/scoreboard";
import {
  ACTION_RULES, frequentGuests, latestStates, recommendedActions, visibleActions, type ActionMark, type ActionState, type MarkInput,
} from "@/lib/scoreboardActions";
import {
  MONTH_TABLE_FROM, firstSignups, monthByMonth, monthStartMs, monthsSince, planBreakdown,
  type DoorRow, type InterestRow, type MonthRow, type PassRow, type PlanChange,
} from "@/lib/scoreboardMonths";

type Admin = ReturnType<typeof createServiceClient>;

const TURNOUT_PAST_DAYS = 60;
/** How far back "Where people drop off" reads the nights' RSVPs: before the first night posted on Techne. */
export const LEAK_NIGHTS_FROM = "2026-01-01T00:00:00Z";
/** How far back "last visit" looks. */
const VISIT_LOOKBACK_DAYS = 365;

/** `fn` over `ids` in chunks of 200 (a short URL), four chunks at a time. */
const inChunks = <R>(ids: number[], fn: (chunk: number[]) => Promise<R[]>): Promise<R[]> => {
  const chunks: number[][] = [];
  for (let i = 0; i < ids.length; i += 200) chunks.push(ids.slice(i, i + 200));
  return mapLimit(chunks, 4, fn).then((r) => r.flat());
};

/** The listed people's latest granted door visit within the last year: one read per 200 people, bounded in time. */
async function lastVisitOf(admin: Admin, memberIds: number[], now: Date): Promise<Map<number, string>> {
  const since = new Date(now.getTime() - VISIT_LOOKBACK_DAYS * 86_400_000).toISOString();
  const rows = await inChunks(memberIds, (ids) =>
    readAll<{ member_id: number | null; created_at: string }>("access_logs", (f, t) =>
      admin.from("access_logs").select("id, member_id, created_at").eq("result", "granted").in("member_id", ids)
        .gte("created_at", since).order("id", { ascending: true }).range(f, t)));
  return lastVisits(rows);
}

/**
 * Which of these cancelled USDC subscriptions had a membership invoice paid (the ones that started). Only cancelled
 * rows need asking: a USDC row turns active only on a payment, and stays `incomplete` until then.
 */
async function paidOnchain(admin: Admin, subscriptionIds: number[]): Promise<Set<number>> {
  const rows = await inChunks(subscriptionIds, (ids) =>
    readAll<{ subscription_id: number }>("onchain_invoices", (from, to) =>
      membershipInvoices((kindColumn) => {
        const q = admin.from("onchain_invoices").select("id, subscription_id").eq("status", "paid").in("subscription_id", ids);
        return (kindColumn ? q.eq("kind", "membership") : q).order("id", { ascending: true }).range(from, to);
      })));
  return new Set(rows.map((r) => r.subscription_id));
}

async function newsletterNumbers(admin: Admin) {
  try {
    const [audience, { data: issue, error }] = await Promise.all([
      compileAudience(admin),
      admin.from("newsletter_issues").select("id, subject, issue_key, status, created_at")
        .in("status", ["sent", "sending"]).order("created_at", { ascending: false }).limit(1).maybeSingle(),
    ]);
    if (error) throw error;
    const last = issue as { id: number; subject: string; issue_key: string; status: string; created_at: string } | null;
    const progress = last ? await issueProgress(admin, last.id) : null;
    return {
      listSize: audience.length,
      lastIssue: last && progress
        ? { subject: last.subject, issueKey: last.issue_key, status: last.status, createdAt: last.created_at, sent: progress.sent, failed: progress.failed, pending: progress.pending, total: progress.total }
        : null,
    };
  } catch (e) {
    console.error("[scoreboard] newsletter read failed", e);
    return { listSize: null, lastIssue: null };
  }
}

/** Guest notes sent after nights (migration 066), from `since`. Null when unreadable (066 not applied yet): the rows
 *  show "—" and nothing else breaks. */
async function followupsSent(admin: Admin, since: string) {
  try {
    return await readAll<{ member_id: number | null; email: string; sent_at: string | null }>("night_followups", (f, t) =>
      admin.from("night_followups").select("id, member_id, email, sent_at").eq("status", "sent").eq("variant", "guest")
        .gte("sent_at", since).order("id", { ascending: true }).range(f, t));
  } catch (e) {
    console.error("[scoreboard] night follow-ups read failed", e);
    return null;
  }
}

/** The collective's events from 60 days back on, each with its going count (the same read /admin/events does). */
async function turnout(now: Date): Promise<TurnoutEvent[] | null> {
  const events = await fetchCollectiveEvents({ after: new Date(now.getTime() - TURNOUT_PAST_DAYS * 86_400_000).toISOString() });
  if (!events) return null;
  // The same per-event read /admin/events does; a few at a time so a long calendar doesn't fan out at once.
  const going = await mapLimit(events, 6, (e) => fetchAttendance(e.uri));
  return events.map((e, i) => ({
    uri: e.uri, name: e.name, startAt: e.startAt, url: e.url, seriesName: e.series?.name ?? null,
    going: going[i]?.going ?? null, goingDids: going[i]?.goingDids ?? [], goingRsvps: going[i]?.goingRsvps ?? [],
  }));
}

/** `admin_actions.action` for a Done / Not now / Not relevant / reopen on a recommended action; target is the action id. */
export const ACTION_MARK = AuditAction.SCOREBOARD_ACTION_MARKED;

type MarkRow = {
  target_id: string; actor_member_id: number | null; created_at: string;
  payload: { state?: ActionMark; fingerprint?: string; reason?: unknown };
};

/**
 * The marks on recommended actions, latest per action, each with its reason and who made it (their member name,
 * read once for all the marks). A failed read shows every action (nothing is hidden); a failed name read only leaves
 * the names out.
 */
export async function readActionStates(admin: Admin): Promise<Map<string, ActionState>> {
  try {
    const rows = await readAll<MarkRow>(
      "admin_actions", (f, t) => admin.from("admin_actions").select("id, target_id, actor_member_id, payload, created_at")
        .eq("action", ACTION_MARK).order("id", { ascending: true }).range(f, t));
    const states = latestStates(rows.flatMap((r) => {
      if (!r.payload?.state || typeof r.payload.fingerprint !== "string") return [];
      // Cleaned on read as well as on write, so a row written any other way still prints as one line.
      const reason = typeof r.payload.reason === "string" ? normalizeReason(r.payload.reason).slice(0, REASON_MAX) || null : null;
      return [{ actionId: r.target_id, state: r.payload.state, fingerprint: r.payload.fingerprint, at: r.created_at, reason, actorId: r.actor_member_id }];
    }));
    const ids = [...new Set([...states.values()].map((st) => st.actorId).filter((x): x is number => x != null))];
    const names = new Map<number, string>();
    if (ids.length > 0) {
      const { data, error } = await admin.from("members").select("id, name").in("id", ids);
      if (error) console.error("[scoreboard] mark actors read failed", error);
      for (const m of (data ?? []) as { id: number; name: string | null }[]) if (m.name) names.set(m.id, m.name);
    }
    for (const st of states.values()) st.actorName = st.actorId != null ? names.get(st.actorId) ?? null : null;
    return states;
  } catch (e) {
    console.error("[scoreboard] action marks read failed", e);
    return new Map();
  }
}

/**
 * Records one mark (parsed by parseActionMark): one admin_actions row, the latest per action wins. The page's route
 * and the MCP's mark_recommended_action both write through here.
 */
export async function recordActionMark(admin: Admin, actorMemberId: number, m: MarkInput) {
  return logAction({
    action: ACTION_MARK,
    actorMemberId,
    target: { table: "scoreboard_actions", id: m.id },
    payload: { state: m.state, fingerprint: m.fingerprint, ...(m.reason ? { reason: m.reason } : {}) },
  }, admin);
}

/** Day-pass purchases with their rail. `onchain_invoice_id` comes with migration 063: before it, every pass is card. */
async function readPurchases(admin: Admin): Promise<PassRow[]> {
  const read = (cols: string) => readAll<PassRow>("purchases", (f, t) => admin.from("purchases").select(cols)
    .order("id", { ascending: true }).range(f, t));
  try {
    return await read("id, member_id, email, created_at, passes_granted, kind, onchain_invoice_id");
  } catch (e) {
    const { error } = await admin.from("purchases").select("onchain_invoice_id").limit(1);
    if (!isMissingColumn(error)) throw e;
    return read("id, member_id, email, created_at, passes_granted, kind");
  }
}

/** Plans changed in place on a subscription row, from the audit log: a desk → daily switch landing
 *  (`plan_switch_completed`, migration 060), a USDC plan change (`onchain_subscription_changed`) and a card plan
 *  changed now (`card_plan_changed`, logged from T-497 on). Null when unreadable: "day plan → desk" shows blank. */
async function planChangesLogged(admin: Admin): Promise<PlanChange[] | null> {
  const rows = await readAll<{ target_table: string | null; target_id: string | null; payload: Record<string, unknown> | null; created_at: string }>("admin_actions", (f, t) =>
    admin.from("admin_actions").select("id, target_table, target_id, payload, created_at")
      .in("action", [AuditAction.PLAN_SWITCH_COMPLETED, AuditAction.ONCHAIN_SUBSCRIPTION_CHANGED, AuditAction.CARD_PLAN_CHANGED])
      .order("id", { ascending: true }).range(f, t)).catch((e) => {
    // Only "day plan → desk" needs it: that column goes blank, and nothing else breaks.
    console.error("[scoreboard] plan change log read failed", e);
    return null;
  });
  return rows?.flatMap((r) => {
    const p = r.payload ?? {};
    // The subscription: in the payload (060's row targets the member), else the target of a row about a subscription.
    const id = Number(p.subscription_id ?? (r.target_table === "subscriptions" ? r.target_id : NaN));
    const to = p.to ?? p.plan_key;
    return Number.isInteger(id) && id > 0 && typeof p.from === "string" && typeof to === "string"
      ? [{ subscription_id: id, at: r.created_at, from: p.from, to }] : [];
  }) ?? null;
}

/**
 * The rows both the page and the month table count, read once. `since` bounds the dated lists (a day early in UTC,
 * so no Denver-local row of the first month is cut; months outside are ignored by the counts).
 */
async function readRows(admin: Admin, since: string, doorsSince: string) {
  const [rawSubs, members, interests, unsubscribes, applications, purchases, doors, followups, planChanges, freeDays] = await Promise.all([
    readAll<SubRow>("subscriptions", (f, t) => admin.from("subscriptions")
      .select("id, member_id, plan_key, status, monthly_cents, net_cents, payment_rail, created_at, canceled_at, updated_at, " +
        "cancel_at_period_end, admin_canceled_at, admin_cancel_mode, past_due_since, current_period_end")
      .order("id", { ascending: true }).range(f, t)),
    readAll<MemberRow>("members", (f, t) => admin.from("members").select("id, name, email, member_type, disabled, did, created_at")
      .order("id", { ascending: true }).range(f, t)),
    // All of it: the list's size at each month end counts everyone who ever signed up.
    readAll<InterestRow>("interests", (f, t) => admin.from("interests").select("id, email, source_path, member_id, created_at")
      .order("id", { ascending: true }).range(f, t)),
    readAll<{ email: string; created_at: string }>("email_unsubscribes", (f, t) => admin.from("email_unsubscribes")
      .select("email, created_at").order("email", { ascending: true }).range(f, t)),
    readAll<{ created_at: string }>("applications", (f, t) => admin.from("applications").select("id, created_at")
      .gte("created_at", since).order("id", { ascending: true }).range(f, t)),
    readPurchases(admin),
    readAll<DoorRow>("access_logs", (f, t) => admin.from("access_logs").select("id, member_id, slot, method, result, created_at")
      .eq("result", "granted").gte("created_at", doorsSince).order("id", { ascending: true }).range(f, t)),
    followupsSent(admin, since),
    planChangesLogged(admin),
    // The free-day columns (lib/freeDayFunnel.ts, the same facts as People → Free days); a failed read blanks them.
    readFreeDayFacts(admin).catch((e) => {
      console.error("[scoreboard] free-day read failed", e);
      return null;
    }),
  ]);

  const canceledOnchain = rawSubs.filter((s) => s.payment_rail === "onchain" && s.status === "canceled").map((s) => s.id);
  const paid = await paidOnchain(admin, canceledOnchain);
  // A subsidized row (migration 083) never "started" as a paid membership: it is no join and pays nothing, so a move
  // from a paid plan onto one is lost revenue in churn. It stays in the list, so that member isn't named as "left".
  const subs: SubRow[] = rawSubs.map((s) => (s.payment_rail === "subsidized" ? { ...s, paid: false }
    : s.payment_rail === "onchain" && s.status === "canceled" ? { ...s, paid: paid.has(s.id) } : s));
  // A note to someone known only by their Techne sign-in (T-497) has no member_id: it counts as the member with that
  // email if they have joined since, so "followed up → joined" sees them.
  const memberByEmail = new Map(members.flatMap((m) => (m.email ? [[m.email.trim().toLowerCase(), m.id] as const] : [])));
  const notes = followups?.map((f) => (f.member_id == null ? { ...f, member_id: memberByEmail.get(f.email) ?? null } : f)) ?? null;
  return { subs, members, interests, unsubscribes, applications, purchases, doors, notes, planChanges, freeDays };
}

type Rows = Awaited<ReturnType<typeof readRows>>;

/** The day before `month` starts in Denver, as an ISO instant: the lower bound for reading a month's rows. */
const dayBefore = (month: string) => new Date(monthStartMs(month) - 86_400_000).toISOString();

const monthRows = (rows: Rows, now: Date, site: SiteVisitsRead): MonthRow[] => monthByMonth({
  subs: rows.subs, members: rows.members, interests: rows.interests, unsubscribes: rows.unsubscribes,
  applications: rows.applications, purchases: rows.purchases, doors: rows.doors,
  followUps: rows.notes ? followupFunnel(rows.notes, rows.subs, monthsSince(MONTH_TABLE_FROM, now)) : null,
  planChanges: rows.planChanges,
  freeDays: rows.freeDays,
}, now).map((r) => ({ ...r, site: siteForMonth(site, r.month) }));

/**
 * The way in by month, last month then this one: site visits (Cloudflare) → free days approved (the model's free-day
 * door, people new to it) → new members (first-time, the month table's). A part that isn't known is left out.
 */
function visitFunnel(
  site: SiteVisitsRead, recent: { lastMonth: string; last: number; thisMonth: string; soFar: number } | null, table: readonly MonthRow[],
): string[] {
  if (!recent) return [];
  const months = [
    { month: recent.lastMonth, soFar: false, freeDays: recent.last },
    { month: recent.thisMonth, soFar: true, freeDays: recent.soFar },
  ];
  return months.flatMap((m) => {
    const line = visitFunnelLine({
      ...m,
      visits: siteForMonth(site, m.month)?.visits ?? null,
      members: table.find((r) => r.month === m.month)?.memberships.firstTime ?? null,
    });
    return line ? [line] : [];
  });
}

/** Where reading starts: the earlier of the six-month lists and the month table. */
function readBounds(now: Date) {
  const months = lastMonths(now);
  const first = months[0] < MONTH_TABLE_FROM ? months[0] : MONTH_TABLE_FROM;
  return { months, since: dayBefore(first), doorsSince: dayBefore(MONTH_TABLE_FROM) };
}

/** The month table alone (the CSV download): the same rows and counts as the page's. */
export async function readMonthTable(admin: Admin, now = new Date()): Promise<MonthRow[]> {
  const { since, doorsSince } = readBounds(now);
  const [rows, site] = await Promise.all([readRows(admin, since, doorsSince), readSiteVisits(now)]);
  return monthRows(rows, now, site);
}

/**
 * The collective's own past nights since LEAK_NIGHTS_FROM with who went (the RSVP door). Read strictly, so a calendar
 * that comes back short is unread (null) rather than quietly missing nights; listed events of other groups aren't
 * RegenHub's nights. Going counts already read for the page (`known`) are reused.
 */
/** The calendar read behind pastNights, started early so it runs beside the other reads. */
const leakCalendar = (now: Date) =>
  fetchCollectiveEvents({ after: LEAK_NIGHTS_FROM, before: now.toISOString(), ownOnly: true, strict: true }).catch((e) => {
    console.error("[scoreboard] nights read failed; the RSVP door is unread", e);
    return null;
  });

async function pastNights(now: Date, calendar: ReturnType<typeof leakCalendar>, known: readonly TurnoutEvent[] | null): Promise<TurnoutEvent[] | null> {
  const events = await calendar;
  if (!events) return null;
  const seen = new Map((known ?? []).map((e) => [e.uri, e]));
  const past = events.filter((e) => e.startAt && Date.parse(e.startAt) < now.getTime());
  const going = await mapLimit(past, 6, async (e) => {
    const k = seen.get(e.uri);
    return k && k.going != null ? { goingDids: k.goingDids ?? [] } : fetchAttendance(e.uri);
  });
  // A night whose RSVPs couldn't be read leaves the door unread, rather than counting nobody.
  if (going.some((g) => g == null)) return null;
  return past.map((e, i) => ({ uri: e.uri, name: e.name, startAt: e.startAt, url: e.url, seriesName: null, going: null, goingDids: going[i]!.goingDids ?? [] }));
}

/** "Where people drop off" from rows already read; null (and logged) when it fails, so the rest of the page stands. */
const leaksFrom = async (
  admin: Admin, rows: Rows, calendar: ReturnType<typeof leakCalendar>, known: TurnoutEvent[] | null, now: Date,
): Promise<LeakFunnels | null> => {
  try {
    const nights = await pastNights(now, calendar, known).catch((e) => {
      console.error("[scoreboard] nights read failed; the RSVP door is unread", e);
      return null;
    });
    return await readLeakFunnels(admin, rows, nights, now);
  } catch (e) {
    console.error("[scoreboard] drop-off read failed", e);
    return null;
  }
};

/** "Where people drop off" alone (its CSV download): the same rows and counts as the page's. */
export async function readLeaks(admin: Admin, now = new Date()): Promise<LeakFunnels> {
  const { since, doorsSince } = readBounds(now);
  const [rows, nights] = await Promise.all([
    readRows(admin, since, doorsSince),
    pastNights(now, leakCalendar(now), null).catch((e) => {
      console.error("[scoreboard] nights read failed; the RSVP door is unread", e);
      return null;
    }),
  ]);
  return readLeakFunnels(admin, rows, nights, now);
}

/**
 * Everything /admin/scoreboard shows. `leaks` adds "Where people drop off" (the scoreboard page and the MCP summary
 * ask for it; the admin home doesn't, since it reads every night's RSVPs and asks Stripe about card renewals).
 */
export async function readScoreboard(admin: Admin, now = new Date(), opts: { leaks?: boolean } = {}) {
  const { months, since, doorsSince } = readBounds(now);
  const calendar = opts.leaks ? leakCalendar(now) : null;
  const [rows, newsletter, events, site] = await Promise.all([
    readRows(admin, since, doorsSince),
    newsletterNumbers(admin),
    turnout(now).catch((e) => {
      console.error("[scoreboard] events read failed", e);
      return null;
    }),
    // Only the scoreboard page and the MCP show visits (they ask for leaks); the admin home doesn't wait on Cloudflare.
    opts.leaks ? readSiteVisits(now) : Promise.resolve(null),
  ]);
  const leaksRead = calendar ? leaksFrom(admin, rows, calendar, events, now) : Promise.resolve(null);
  const { subs, members, purchases } = rows;

  // Last visits only for the people on the follow-up lists and the leavers the actions name: find who, then read.
  const followUpSince = SCOREBOARD_GOALS.followUpSince;
  const leftSince = dateIn(new Date(now.getTime() - ACTION_RULES.leftWithinDays * 86_400_000).toISOString(), SCOREBOARD_TZ);
  const onLists = new Set<number>([
    ...canceledSince(subs, members, new Map(), leftSince < followUpSince ? leftSince : followUpSince).map((c) => c.memberId),
    ...passBuyersNeverSubscribed(purchases, subs, members, new Map()).flatMap((b) => (b.memberId != null ? [b.memberId] : [])),
  ]);
  const visits = await lastVisitOf(admin, [...onLists], now);
  const canceled = canceledSince(subs, members, visits, followUpSince);
  const passBuyers = passBuyersNeverSubscribed(purchases, subs, members, visits);

  const goal = goalProgress(subs);
  const flow = subscriptionFlow(subs, months);
  // Signups are people (each email's first signup), as the month table's "added" counts them.
  const funnel = funnelByMonth({ interests: firstSignups(rows.interests), applications: rows.applications, purchases, subs }, months);
  const followUps = rows.notes ? followupFunnel(rows.notes, subs, months) : null;
  const pool = dayPassPool(members, subs);
  const today = dateIn(now.toISOString(), SCOREBOARD_TZ);

  // Guests with no member row are named by their verified Techne handle (cached; a failed lookup shows the DID).
  const linked = new Set(members.flatMap((m) => (m.did ? [m.did] : [])));
  const unnamed = [...frequentGuests({ now, subs, members, events }).keys()].filter((d) => !linked.has(d));
  const handles = new Map<string, string>();
  const [states] = await Promise.all([
    readActionStates(admin),
    mapLimit(unnamed, 4, async (did) => {
      const h = await handleFor(did).catch(() => null);
      if (h) handles.set(did, h);
    }),
  ]);
  const all = recommendedActions({ now, subs, members, visits, passBuyers, events, goal, handles });
  const leaks = await leaksRead;
  const actions = visibleActions(all, states, now);
  const model = opts.leaks ? goalModel({ subs, now, leaks, netCents: goal.revenue.netCents }) : null;
  const monthTable = monthRows(rows, now, site);
  return {
    today,
    months,
    goal,
    pace: goalPace(goal, now),
    flow,
    funnel,
    followUps,
    monthTable,
    byPlanNow: planBreakdown(subs),
    pool,
    actions,
    canceled,
    passBuyers,
    turnout: events ? turnoutBySeries(events, now, TURNOUT_PAST_DAYS) : null,
    newsletter,
    leaks,
    /** "What it takes" (T-538): the two revenue goals and the funnel it takes to reach and hold each. */
    model,
    /** regenhub.xyz's visits (Cloudflare): null = not set up here, "failed" = couldn't be read. */
    siteVisits: site,
    /** Last month and this month so far, site visits → free days approved → new members (beside "What it takes"). */
    visitFunnel: visitFunnel(site, model?.defaults.topRecent ?? null, monthTable),
    text: headlineText({ today, goal, flow, funnel, followUps, pool, newsletter, actions: actions.open, goals: SCOREBOARD_GOALS }),
  };
}

export type Scoreboard = Awaited<ReturnType<typeof readScoreboard>>;
