/**
 * Email analytics for /admin/mail → Analytics (T-651). Pure: counts from the rows lib/emailAnalyticsData.ts reads.
 *
 * Sent comes from our own records (email_log, newsletter_sends), so it counts every provider. Delivered, opened,
 * clicked, bounced and complained come from Amazon SES events (email_events, migration 077), joined by the provider's
 * message id; mail sent through Resend has none. Each message goes to one person, so a message counts once per event
 * type however many times it was opened or clicked. Rates are over delivered messages.
 */

export interface SentRow { provider_id: string | null; kind: string }
export interface EventRow {
  provider_id: string | null;
  event_type: string;
  recipient_email: string | null;
  kind: string | null;
  occurred_at: string;
  bounce_type?: string | null;
  raw_summary?: Record<string, unknown> | null;
}

export interface Funnel {
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  complained: number;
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

const empty = (): Funnel => ({ sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, complained: 0 });
const STEP: Record<string, keyof Funnel | undefined> = {
  delivery: "delivered", open: "opened", click: "clicked", bounce: "bounced", complaint: "complained",
};

/** For each message id, which steps happened. A message with no id (shouldn't happen) is skipped. */
function stepsByMessage(events: EventRow[]): Map<string, Set<keyof Funnel>> {
  const out = new Map<string, Set<keyof Funnel>>();
  for (const e of events) {
    const step = STEP[e.event_type];
    if (!step || !e.provider_id) continue;
    // A soft (transient) bounce isn't a lost message; only a permanent or undetermined one counts.
    if (step === "bounced" && e.bounce_type === "Transient") continue;
    let s = out.get(e.provider_id);
    if (!s) out.set(e.provider_id, (s = new Set()));
    s.add(step);
  }
  return out;
}

function addSteps(f: Funnel, steps: Set<keyof Funnel> | undefined) {
  if (!steps) return;
  for (const s of steps) f[s] += 1;
}

const people = (events: EventRow[], type: string) =>
  new Set(events.filter((e) => e.event_type === type && e.recipient_email).map((e) => e.recipient_email!)).size;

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
  for (const steps of stepsByMessage(events).values()) addSteps(f, steps);
  return { ...f, openedPeople: people(events, "open"), clickedPeople: people(events, "click"), suppressed, hasEvents: events.length > 0 };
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

export interface Problem { email: string; type: "bounce" | "complaint" | "reject"; when: string; detail: string | null; kind: string | null }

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
    out.push({ email: e.recipient_email, type: e.event_type as Problem["type"], when: e.occurred_at, detail, kind: e.kind });
    if (out.length >= limit) break;
  }
  return out;
}

/** "45%" of delivered, or "–" with nothing delivered. */
export function rate(n: number, of: number): string {
  return of > 0 ? `${Math.round((n / of) * 100)}%` : "–";
}
