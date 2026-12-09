import type { createServiceClient } from "@/lib/supabase/admin";
import { readAll } from "@/lib/supabase/readAll";
import {
  byIssue, byKind, problems, summarize,
  type EventRow, type IssueRow, type Problem, type SentRow, type Summary, type Funnel, type KindGroup,
} from "@/lib/emailAnalytics";

/** The reads behind /admin/mail → Analytics (T-651). Counts are lib/emailAnalytics.ts. Staff only (the page checks). */

type Admin = ReturnType<typeof createServiceClient>;

export const ANALYTICS_DAYS = 30;
const ISSUES_SHOWN = 6;

export interface Suppression { email: string; reason: "bounce" | "complaint"; detail: string | null; created_at: string }

export type EmailAnalytics =
  | { state: "no_table" }
  | { state: "error" }
  | {
    state: "ok";
    summary: Summary;
    kinds: { key: KindGroup; label: string; funnel: Funnel }[];
    issues: IssueRow[];
    problems: Problem[];
    suppressions: Suppression[];
  };

const missing = (e: { code?: string; message?: string } | null) =>
  !!e && (e.code === "42P01" || e.code === "PGRST205" || /email_events|email_suppressions/.test(e.message ?? "") && /does not exist|could not find/i.test(e.message ?? ""));

const EVENT_COLUMNS = "id, provider_id, event_type, recipient_email, kind, occurred_at, bounce_type, raw_summary";

export async function readEmailAnalytics(admin: Admin, now = new Date()): Promise<EmailAnalytics> {
  const since = new Date(now.getTime() - ANALYTICS_DAYS * 86400_000).toISOString();
  // The table check first: before 077 runs, the page says so rather than "couldn't read".
  const probe = await admin.from("email_suppressions").select("email", { count: "exact", head: true });
  if (missing(probe.error)) return { state: "no_table" };
  if (probe.error) {
    console.error("[email analytics] read failed:", probe.error.message);
    return { state: "error" };
  }
  try {
    const [logRows, nlRows, events, suppressions, issueList] = await Promise.all([
      readAll<{ provider_id: string | null; kind: string }>("email_log", (from, to) =>
        admin.from("email_log").select("id, provider_id, kind").eq("status", "sent").gte("sent_at", since).order("id").range(from, to)),
      readAll<{ resend_id: string | null }>("newsletter_sends", (from, to) =>
        admin.from("newsletter_sends").select("id, resend_id").eq("status", "sent").gte("sent_at", since).order("id").range(from, to)),
      readAll<EventRow>("email_events", (from, to) =>
        admin.from("email_events").select(EVENT_COLUMNS).gte("occurred_at", since).order("id").range(from, to)),
      admin.from("email_suppressions").select("email, reason, detail, created_at").order("created_at", { ascending: false }).limit(50),
      admin.from("newsletter_issues").select("id, issue_key, subject, updated_at").eq("status", "sent")
        .order("updated_at", { ascending: false }).limit(ISSUES_SHOWN),
    ]);
    if (suppressions.error) throw new Error(`email_suppressions: ${suppressions.error.message}`);
    if (issueList.error) throw new Error(`newsletter_issues: ${issueList.error.message}`);

    const sends: SentRow[] = [
      ...logRows.map((r) => ({ provider_id: r.provider_id, kind: r.kind })),
      ...nlRows.map((r) => ({ provider_id: r.resend_id, kind: "newsletter" })),
    ];

    // Per issue: every sent row's message id, and every event for them (an issue may be older than the window).
    const issues = await Promise.all(((issueList.data ?? []) as { id: number; issue_key: string; subject: string; updated_at: string | null }[])
      .map(async (i) => {
        const rows = await readAll<{ resend_id: string | null }>(`newsletter_sends ${i.id}`, (from, to) =>
          admin.from("newsletter_sends").select("id, resend_id").eq("issue_id", i.id).eq("status", "sent").order("id").range(from, to));
        return { id: i.id, issue_key: i.issue_key, subject: i.subject, sent_at: i.updated_at, providerIds: rows.flatMap((r) => (r.resend_id ? [r.resend_id] : [])) };
      }));
    const ids = [...new Set(issues.flatMap((i) => i.providerIds))];
    const issueEvents: EventRow[] = [];
    for (let k = 0; k < ids.length; k += 100) {
      const chunk = ids.slice(k, k + 100);
      issueEvents.push(...await readAll<EventRow>("email_events by message", (from, to) =>
        admin.from("email_events").select(EVENT_COLUMNS).in("provider_id", chunk).order("id").range(from, to)));
    }

    return {
      state: "ok",
      summary: summarize(sends, events, probe.count ?? 0),
      kinds: byKind(sends, events),
      issues: byIssue(issues, issueEvents),
      problems: problems(events),
      suppressions: (suppressions.data ?? []) as Suppression[],
    };
  } catch (err) {
    console.error("[email analytics] read failed:", err instanceof Error ? err.message : err);
    return { state: "error" };
  }
}
