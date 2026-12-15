/**
 * Email analytics for /admin/mail → Analytics (T-651). Pure: counts from the rows lib/emailAnalyticsData.ts reads.
 *
 * Sent comes from our own records (email_log, newsletter_sends), so it counts every provider. Delivered, opened,
 * clicked, bounced and complained come from Amazon SES events (email_events, migration 077), joined by the provider's
 * message id; mail sent through Resend has none. Each message goes to one person, so a message counts once per event
 * type however many times it was opened or clicked. Rates are over delivered messages.
 *
 * Clicked means a person clicked (T-771): a mail security scanner that opens every link in a message within seconds
 * is told apart by `scannerClicks` and counted on its own (`Funnel.scannerClicks`), never as a click.
 */

export interface SentRow { provider_id: string | null; kind: string }
export interface EventRow {
  provider_id: string | null;
  event_type: string;
  recipient_email: string | null;
  kind: string | null;
  occurred_at: string;
  bounce_type?: string | null;
  /** The clicked link, without its query string (lib/sesEvents.ts). Only on click events. */
  link_url?: string | null;
  raw_summary?: Record<string, unknown> | null;
}

export interface Funnel {
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  complained: number;
  /** Click events left out of `clicked` as an inbox scanner's (see `scannerClicks`). A count of events, not messages. */
  scannerClicks: number;
}

export interface Summary extends Funnel {
  openedPeople: number;
  clickedPeople: number;
  suppressed: number;
  /** True when any SES event was read: otherwise the delivery columns mean "no data", not zero. */
  hasEvents: boolean;
}

export type KindGroup = "newsletter" | "free_day" | "night_followup" | "member";
export const KIND_GROUPS: { key: KindGroup; label: string }[] = [
  { key: "newsletter", label: "Newsletter" },
  { key: "free_day", label: "Free day" },
  { key: "night_followup", label: "Notes after a night" },
  { key: "member", label: "Member emails" },
];

export function kindGroup(kind: string | null | undefined): KindGroup {
  if (kind === "newsletter") return "newsletter";
  if (kind === "night_followup") return "night_followup";
  if (kind?.startsWith("free_day")) return "free_day";
  return "member";
}

const empty = (): Funnel => ({ sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, complained: 0, scannerClicks: 0 });
type Step = Exclude<keyof Funnel, "sent" | "scannerClicks">;
const STEP: Record<string, Step | undefined> = {
  delivery: "delivered", open: "opened", click: "clicked", bounce: "bounced", complaint: "complained",
};

/**
 * A burst is an inbox scanner's when one recipient's clicks on one message reach this many DIFFERENT links inside the
 * window. Nobody reads and clicks four links in ten seconds, or three in two; a scanner fetches them all at once.
 */
export const SCANNER_BURSTS: readonly { links: number; withinMs: number }[] = [
  { links: 4, withinMs: 10_000 },
  { links: 3, withinMs: 2_000 },
];

/**
 * The click events that look like a mail security scanner's, not a person's (T-771). Pure and deterministic.
 *
 * Clicks are grouped by message and recipient (a message goes to one person; a click with no message id is grouped
 * by recipient alone) and put in time order. For every click, the clicks from it to the end of each `SCANNER_BURSTS`
 * window are looked at: if they cover enough different links, all of them are flagged. Only the clicks inside such a
 * window are flagged, so the same person's click five minutes after their mail server pre-scanned the message still
 * counts. Links are compared as stored (no query string); a click with no link is its own one "link". A scanner that
 * opens only one or two links is not caught, and a click with an unreadable time is never flagged.
 */
export function scannerClicks(events: readonly EventRow[]): Set<EventRow> {
  const groups = new Map<string, { e: EventRow; t: number }[]>();
  for (const e of events) {
    if (e.event_type !== "click") continue;
    const t = Date.parse(e.occurred_at);
    if (Number.isNaN(t)) continue;
    const key = `${e.provider_id ?? ""}\u0000${(e.recipient_email ?? "").trim().toLowerCase()}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = []));
    g.push({ e, t });
  }
  const flagged = new Set<EventRow>();
  for (const g of groups.values()) {
    g.sort((a, b) => a.t - b.t);
    for (const { links, withinMs } of SCANNER_BURSTS) {
      for (let i = 0; i < g.length; i++) {
        let j = i;
        const distinct = new Set<string>();
        while (j < g.length && g[j].t - g[i].t <= withinMs) distinct.add(g[j++].e.link_url ?? "");
        if (distinct.size >= links) for (let k = i; k < j; k++) flagged.add(g[k].e);
      }
    }
  }
  return flagged;
}

interface MessageSteps { steps: Set<Step>; scannerClicks: number }

/** For each message id, which steps happened, and how many of its clicks were a scanner's (those are not a "clicked"
 *  step). A message with no id (shouldn't happen) is skipped. */
function stepsByMessage(events: EventRow[], scanner = scannerClicks(events)): Map<string, MessageSteps> {
  const out = new Map<string, MessageSteps>();
  for (const e of events) {
    const step = STEP[e.event_type];
    if (!step || !e.provider_id) continue;
    // A soft (transient) bounce isn't a lost message; only a permanent or undetermined one counts.
    if (step === "bounced" && e.bounce_type === "Transient") continue;
    let s = out.get(e.provider_id);
    if (!s) out.set(e.provider_id, (s = { steps: new Set(), scannerClicks: 0 }));
    if (scanner.has(e)) s.scannerClicks += 1;
    else s.steps.add(step);
  }
  return out;
}

function addSteps(f: Funnel, m: MessageSteps | undefined) {
  if (!m) return;
  for (const s of m.steps) f[s] += 1;
  f.scannerClicks += m.scannerClicks;
}

const people = (events: EventRow[], type: string, skip?: Set<EventRow>) =>
  new Set(events.filter((e) => e.event_type === type && e.recipient_email && !skip?.has(e)).map((e) => e.recipient_email!)).size;

/** Only the events for messages sent in the window, so a rate never mixes an older send's opens with this window's
 *  deliveries. Messages we have no send record for (another app on the same SES account) are left out too. */
export function eventsForSends(sends: SentRow[], events: EventRow[]): EventRow[] {
  const ids = new Set(sends.flatMap((s) => (s.provider_id ? [s.provider_id] : [])));
  return events.filter((e) => e.provider_id && ids.has(e.provider_id));
}

export function summarize(sends: SentRow[], allEvents: EventRow[], suppressed: number): Summary {
  const events = eventsForSends(sends, allEvents);
  const f = empty();
  f.sent = sends.length;
  const scanner = scannerClicks(events);
  for (const steps of stepsByMessage(events, scanner).values()) addSteps(f, steps);
  return { ...f, openedPeople: people(events, "open"), clickedPeople: people(events, "click", scanner), suppressed, hasEvents: events.length > 0 };
}

/** One row per kind group: sends by their own kind, events by the kind the message was sent as (its log row, else
 *  the SES tag). */
export function byKind(sends: SentRow[], allEvents: EventRow[]): { key: KindGroup; label: string; funnel: Funnel; hasEvents: boolean }[] {
  const events = eventsForSends(sends, allEvents);
  const rows = new Map<KindGroup, Funnel>(KIND_GROUPS.map((g) => [g.key, empty()]));
  const kindOf = new Map<string, string>();
  for (const s of sends) {
    rows.get(kindGroup(s.kind))!.sent += 1;
    if (s.provider_id) kindOf.set(s.provider_id, s.kind);
  }
  const tagged = new Map<string, string | null>();
  for (const e of events) if (e.provider_id && !tagged.has(e.provider_id)) tagged.set(e.provider_id, e.kind);
  // Whether a kind has any SES event: during the Resend → SES switch one kind may have none yet, and its zeros
  // would read as "nobody opened" rather than "no data".
  const withEvents = new Set<KindGroup>();
  for (const [id, steps] of stepsByMessage(events)) {
    const g = kindGroup(kindOf.get(id) ?? tagged.get(id));
    withEvents.add(g);
    addSteps(rows.get(g)!, steps);
  }
  return KIND_GROUPS.map((g) => ({ ...g, funnel: rows.get(g.key)!, hasEvents: withEvents.has(g.key) }));
}

export interface IssueSends { id: number; issue_key: string; subject: string; sent_at: string | null; providerIds: string[] }
export interface IssueRow { id: number; issue_key: string; subject: string; sent_at: string | null; funnel: Funnel; hasEvents: boolean }

/** Per newsletter issue: its sent rows' message ids, against every event for them. */
export function byIssue(issues: IssueSends[], events: EventRow[]): IssueRow[] {
  const steps = stepsByMessage(events);
  return issues.map((i) => {
    const f = empty();
    f.sent = i.providerIds.length;
    let hasEvents = false;
    for (const id of i.providerIds) {
      const s = steps.get(id);
      if (s) { hasEvents = true; addSteps(f, s); }
    }
    return { id: i.id, issue_key: i.issue_key, subject: i.subject, sent_at: i.sent_at, funnel: f, hasEvents };
  });
}

export interface Problem {
  email: string;
  type: "bounce" | "complaint" | "reject";
  bounceType: string | null;
  when: string;
  detail: string | null;
  kind: string | null;
}

export type PersonSource =
  | "member"
  | "disabled_member"
  | "application"
  | "free_day"
  | "interest"
  | "unknown";

export interface EmailPerson {
  name: string | null;
  source: PersonSource;
  sourceLabel: string;
  memberId: number | null;
  memberType: string | null;
}

export interface PeopleLookupTables {
  members: { id: number; name: string | null; email: string | null; disabled?: boolean | null; member_type?: string | null }[];
  applications: { name: string | null; email: string | null }[];
  freeDayClaims: { name: string | null; email: string | null }[];
  interests: { name: string | null; email: string | null }[];
}

export const UNKNOWN_EMAIL_PERSON: EmailPerson = {
  name: null,
  source: "unknown",
  sourceLabel: "Unknown",
  memberId: null,
  memberType: null,
};

export function normalizeLookupEmail(email: string | null | undefined): string {
  return typeof email === "string" ? email.trim().toLowerCase() : "";
}

function cleanName(name: string | null | undefined): string | null {
  const s = typeof name === "string" ? name.trim() : "";
  return s || null;
}

/**
 * Resolve normalized email addresses to the best-known person record across members, applications, free_day_claims,
 * and interests (T-660). Priority: active member > disabled member > application > free day > stay in touch > unknown.
 * If the winning record has a blank name, a non-empty name from a lower-priority table fills it in without changing
 * the primary source or member link.
 */
export function resolveEmailPeople(emails: Iterable<string>, tables: PeopleLookupTables): Map<string, EmailPerson> {
  const wanted = new Set<string>();
  for (const raw of emails) {
    const e = normalizeLookupEmail(raw);
    if (e) wanted.add(e);
  }
  const result = new Map<string, EmailPerson>();
  if (wanted.size === 0) return result;

  // First collect fallback names from lower-priority tables so a nameless member row still displays a name if known.
  const interestByEmail = new Map<string, string | null>();
  for (const row of tables.interests) {
    const e = normalizeLookupEmail(row.email);
    if (!e || !wanted.has(e)) continue;
    const name = cleanName(row.name);
    if (!interestByEmail.has(e) || (!interestByEmail.get(e) && name)) interestByEmail.set(e, name);
  }

  const freeDayByEmail = new Map<string, string | null>();
  for (const row of tables.freeDayClaims) {
    const e = normalizeLookupEmail(row.email);
    if (!e || !wanted.has(e)) continue;
    const name = cleanName(row.name);
    if (!freeDayByEmail.has(e) || (!freeDayByEmail.get(e) && name)) freeDayByEmail.set(e, name);
  }

  const appByEmail = new Map<string, string | null>();
  for (const row of tables.applications) {
    const e = normalizeLookupEmail(row.email);
    if (!e || !wanted.has(e)) continue;
    const name = cleanName(row.name);
    if (!appByEmail.has(e) || (!appByEmail.get(e) && name)) appByEmail.set(e, name);
  }

  const memberByEmail = new Map<string, { id: number; name: string | null; disabled: boolean; memberType: string | null }>();
  for (const row of tables.members) {
    const e = normalizeLookupEmail(row.email);
    if (!e || !wanted.has(e)) continue;
    const candidate = { id: row.id, name: cleanName(row.name), disabled: !!row.disabled, memberType: row.member_type ?? null };
    const prev = memberByEmail.get(e);
    // Prefer an active member over a disabled duplicate; otherwise keep first match (or one with a name).
    if (!prev || (prev.disabled && !candidate.disabled) || (prev.disabled === candidate.disabled && !prev.name && candidate.name)) {
      memberByEmail.set(e, candidate);
    }
  }

  for (const e of wanted) {
    const m = memberByEmail.get(e);
    if (m) {
      result.set(e, {
        name: m.name ?? appByEmail.get(e) ?? freeDayByEmail.get(e) ?? interestByEmail.get(e) ?? null,
        source: m.disabled ? "disabled_member" : "member",
        // A free-day claim makes a day_pass member row (no plan), so say what they are: free day, day pass, member.
        sourceLabel: m.disabled ? "Disabled member"
          : m.memberType === "day_pass" ? (freeDayByEmail.has(e) ? "Free day" : "Day pass")
          : "Member",
        memberId: m.id,
        memberType: m.memberType,
      });
      continue;
    }
    if (appByEmail.has(e)) {
      result.set(e, {
        name: appByEmail.get(e) ?? freeDayByEmail.get(e) ?? interestByEmail.get(e) ?? null,
        source: "application",
        sourceLabel: "Application",
        memberId: null,
        memberType: null,
      });
      continue;
    }
    if (freeDayByEmail.has(e)) {
      result.set(e, {
        name: freeDayByEmail.get(e) ?? interestByEmail.get(e) ?? null,
        source: "free_day",
        sourceLabel: "Free day",
        memberId: null,
        memberType: null,
      });
      continue;
    }
    if (interestByEmail.has(e)) {
      result.set(e, {
        name: interestByEmail.get(e) ?? null,
        source: "interest",
        sourceLabel: "Stay in touch",
        memberId: null,
        memberType: null,
      });
      continue;
    }
    result.set(e, { ...UNKNOWN_EMAIL_PERSON });
  }
  return result;
}

/** Hard bounces, complaints and rejects, newest first, one per address and type. */
export function problems(events: EventRow[], limit = 20): Problem[] {
  const seen = new Set<string>();
  const out: Problem[] = [];
  const sorted = [...events].sort((a, b) => b.occurred_at.localeCompare(a.occurred_at));
  for (const e of sorted) {
    if (e.event_type !== "bounce" && e.event_type !== "complaint" && e.event_type !== "reject") continue;
    if (e.event_type === "bounce" && e.bounce_type === "Transient") continue;
    const key = `${e.event_type}:${e.recipient_email}`;
    if (!e.recipient_email || seen.has(key)) continue;
    seen.add(key);
    const s = e.raw_summary ?? {};
    const detail = (s.diagnostic ?? s.feedback_type ?? s.reason ?? null) as string | null;
    const bounceType = e.event_type === "bounce" ? (e.bounce_type ?? null) : null;
    out.push({ email: e.recipient_email, type: e.event_type as Problem["type"], bounceType, when: e.occurred_at, detail, kind: e.kind });
    if (out.length >= limit) break;
  }
  return out;
}

/** "45%" of delivered, or "–" with nothing delivered. */
export function rate(n: number, of: number): string {
  return of > 0 ? `${Math.round((n / of) * 100)}%` : "–";
}
