import Link from "next/link";
import { workspaceViewerOrRedirect } from "@/lib/admin";
import { createServiceClient } from "@/lib/supabase/admin";
import { StatusMark } from "@/components/ui/status-mark";
import { NextActions, type NextAction } from "@/components/admin/NextActions";
import { readScoreboard } from "@/lib/scoreboardData";
import { ACTION_RULES, forCoopViewer, type RecommendedAction } from "@/lib/scoreboardActions";
import { SCOREBOARD_TZ, usd } from "@/lib/scoreboard";
import { adminQueue, lateItems, subsidyReviewItems, type SubsidyReview } from "@/lib/adminQueue";
import { planLabel } from "@/lib/plans";
import { boulderToday } from "@regenhub/shared";
import { missingColumn } from "@/lib/approval";
import { lockWriterStatus, readLockWriter } from "@/lib/lockWriterStatus";
import { fmtBoulderDateTime } from "@/lib/boulderTime";
import { readAll } from "@/lib/supabase/readAll";
import { BILLED_STATUSES } from "@/lib/membershipRevenue";
import { DESK_MEMBER_TYPES, countUnbilledDesks } from "@/lib/adminMemberFilters";
import { PEOPLE_PATH, readReachOut } from "@/lib/memberMarksData";
import { MARK_THRESHOLD } from "@/lib/memberMarks";

export const metadata = { title: "Today — Admin" };
export const dynamic = "force-dynamic";

const forList = (a: RecommendedAction & { rank: number }): NextAction => ({
  id: a.id, rank: a.rank, kind: a.kind, who: a.who, href: a.href, reason: a.reason, step: a.step, quick: a.quick, contact: a.contact ?? null,
  priority: a.priority, fingerprint: a.fingerprint,
});

/** Waiting on a co-op member who isn't a site admin (T-687): only the queues they can work, on People. */
const coopQueueItem = (q: { href: string }) => q.href.startsWith("/admin/people");

/**
 * The admin home (T-482): what an admin came for, in order. What's waiting on them (queues to clear), then the people
 * to talk to ("What to do next", the scoreboard's recommended actions), with the two goal numbers in one line above.
 * The numbers in full are on /admin/scoreboard; members, billing and the door each have their own page.
 *
 * Also the co-op workspace's home (T-687): a co-op member who isn't a site admin sees only the queues they can work
 * (applications and free days), Reach out, and What to do next without staff links, one-click steps or contacts.
 * They mark actions like an admin (Done, Not now, Not relevant with a reason). The door and billing reads are skipped.
 */
export default async function AdminHome() {
  const viewer = await workspaceViewerOrRedirect();
  const isAdmin = viewer.member.isAdmin;
  const admin = createServiceClient();

  // The queue reads stand alone: if the scoreboard can't be read, what's waiting still shows (and the other way round).
  const count = (r: { count: number | null; error: unknown }) => (r.error ? null : r.count ?? 0);
  const settle = <T,>(label: string, p: PromiseLike<T>) => Promise.resolve(p).then((v) => v, (err) => {
    console.error(`[admin home] ${label} read failed:`, err);
    return null;
  });
  // eslint-disable-next-line react-hooks/purity -- server component, renders once per request
  const nowMs = Date.now();
  const dayAgo = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
  // Staff-only reads (desks, billing, the door) aren't made for a co-op member: their items wouldn't show.
  const staff = <T,>(read: () => PromiseLike<T>, skipped: T): PromiseLike<T> => (isAdmin ? read() : Promise.resolve(skipped));
  // What a skipped read answers: no rows, no error, a count of 0 (typed as whichever read it stands in for).
  const none = { data: null, error: null, count: 0 } as never;
  const [s, reach, apps, freeDays, deskAsks, desks, live, lastSync, quarantine, doorFailures, writer, subsidies] = await Promise.all([
    settle("scoreboard", readScoreboard(admin)),
    settle("reach out", readReachOut(admin)),
    admin.from("applications").select("id, name, created_at").eq("status", "pending"),
    admin.from("free_day_claims").select("id, name, created_at").eq("status", "pending"),
    // Before migration 072 the columns are missing: no desk asks yet, not "couldn't check".
    staff(() => admin.from("members").select("id", { count: "exact", head: true }).not("desk_asked_at", "is", null).eq("desk_access", false).eq("disabled", false), none),
    staff(() => settle("desk members", readAll<{ id: number; disabled: boolean; member_type: string }>("desk members", (from, to) => admin.from("members")
      .select("id, disabled, member_type").in("member_type", [...DESK_MEMBER_TYPES]).order("id").range(from, to))), null),
    staff(() => settle("billed subscriptions", readAll<{ member_id: number; status: string }>("billed subscriptions", (from, to) => admin.from("subscriptions")
      .select("member_id, status").in("status", [...BILLED_STATUSES]).order("id").range(from, to))), null),
    staff(() => admin.from("lock_sync_runs").select("failed").order("created_at", { ascending: false }).limit(1).maybeSingle(), none),
    staff(() => admin.from("lock_slot_quarantine").select("slot", { count: "exact", head: true }), none),
    staff(() => admin.from("admin_actions").select("id", { count: "exact", head: true }).eq("action", "lock_writer_failed").gte("created_at", dayAgo), none),
    staff(() => readLockWriter(admin), none),
    // Live subsidies with a review date (migration 083): Today lists the ones due within two weeks.
    staff(() => admin.from("subscriptions").select("member_id, plan_key, subsidy_review_on, members!subscriptions_member_id_fkey(name)")
      .eq("payment_rail", "subsidized").eq("status", "active").not("subsidy_review_on", "is", null), none),
  ]);
  const writerNow = writer.error ? null : lockWriterStatus(writer.data, nowMs, fmtBoulderDateTime);
  const fullQueue = adminQueue({
    lastSyncFailures: lastSync.error ? null : (lastSync.data as { failed: number | null } | null)?.failed ?? 0,
    quarantinedSlots: count(quarantine),
    doorWriteFailures: count(doorFailures),
    // Every past-due subscription, as Billing counts them; the item opens Members filtered to overdue (per member).
    pastDue: live && live.filter((r) => r.status === "past_due").length,
    pendingApplications: apps.error ? null : (apps.data ?? []).length,
    pendingFreeDays: freeDays.error ? null : (freeDays.data ?? []).length,
    deskAsks: deskAsks.error ? (missingColumn(deskAsks.error) ? 0 : null) : deskAsks.count ?? 0,
    // The same predicate as its link (/admin/members?status=unbilled_desk), so the count is the list.
    unbilledDesks: desks && live ? countUnbilledDesks(desks, live) : null,
  }, writerNow?.state === "stuck" ? { holder: writerNow.holder, since: fmtBoulderDateTime(writerNow.since), recovers: writerNow.recovers } : null,
  lateItems([
    ...(apps.data ?? []).map((a) => ({ kind: "application" as const, id: a.id, name: a.name, createdAt: a.created_at })),
    ...(freeDays.data ?? []).map((c) => ({ kind: "free day" as const, id: c.id, name: c.name, createdAt: c.created_at })),
  ], nowMs));
  const reviews: SubsidyReview[] | null = subsidies.error ? null
    : ((subsidies.data ?? []) as unknown as { member_id: number; plan_key: string; subsidy_review_on: string; members: { name: string } | { name: string }[] | null }[])
      .map((r) => {
        const m = Array.isArray(r.members) ? r.members[0] : r.members; // a to-one embed; typed as a list by supabase-js
        return { memberId: r.member_id, name: m?.name ?? `Member ${r.member_id}`, planKey: r.plan_key, reviewOn: r.subsidy_review_on };
      });
  const withReviews = [...fullQueue, ...(isAdmin ? subsidyReviewItems(reviews, boulderToday().date, planLabel) : [])];
  const queue = isAdmin ? withReviews : withReviews.filter(coopQueueItem);
  const view = (a: NextAction) => (isAdmin ? a : forCoopViewer(a));
  const today = new Date().toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: SCOREBOARD_TZ });

  return (
    <div className="max-w-3xl space-y-10">
      <header>
        <h1 className="text-3xl font-bold text-forest">Today</h1>
        <p className="text-sm text-muted mt-2" data-testid="admin-goals">
          {today} ·{" "}
          {s ? (
            <>
              <span className="text-foreground">{s.goal.payingMembers} of {s.goal.targetMembers}</span> paying members ·{" "}
              <span className="text-foreground">{usd(s.goal.revenue.netCents)} of {usd(s.goal.revenueGoalCents)}</span> a month ·{" "}
            </>
          ) : null}
          <Link href="/admin/scoreboard" className="text-sage hover:underline">Scoreboard →</Link>
        </p>
      </header>

      <section aria-labelledby="waiting" data-testid="admin-waiting">
        <h2 id="waiting" className="text-sm font-semibold mb-3">Waiting on you</h2>
        {queue.length === 0 ? (
          <p className="text-sm text-muted">Nothing waiting.</p>
        ) : (
          <ul className="divide-y divide-rule border-y border-rule">
            {queue.map((q) => (
              <li key={q.key}>
                <Link href={q.href} className="flex items-center gap-3 py-2.5 text-sm hover:text-sage">
                  <StatusMark tone={q.urgent ? "danger" : "warn"} label={q.urgent ? "Urgent: " : undefined} />
                  <span className="flex-1">{q.label}</span>
                  <span className="text-muted">→</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="reach" data-testid="admin-reach-out">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 mb-3">
          <h2 id="reach" className="text-sm font-semibold">Reach out</h2>
          <p className="text-xs text-muted">
            People {MARK_THRESHOLD} or more members would like here. Someone reach out personally.{" "}
            <Link href={PEOPLE_PATH} className="text-sage hover:underline">Everyone members can mark →</Link>
          </p>
        </div>
        {reach === null ? (
          <p className="text-sm text-danger">Couldn&apos;t read the list just now.</p>
        ) : reach.length === 0 ? (
          <p className="text-sm text-muted">Nobody yet.</p>
        ) : (
          <ul className="divide-y divide-rule border-y border-rule">
            {reach.map((p) => (
              <li key={p.ref} className="py-2.5 text-sm space-y-0.5">
                <p><span className="font-medium">{p.name}</span>
                  <span className="text-muted"> · {p.sources.map((x) => x.label).join(" · ")}</span></p>
                <p className="text-muted">
                  {p.marks.map((m) => (m.note ? `${m.by}: ${m.note}` : m.by)).join(" · ")}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="next" data-testid="admin-next">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 mb-3">
          <h2 id="next" className="text-sm font-semibold">What to do next</h2>
          <p className="text-xs text-muted">
            People to talk to, ranked by what it does for the goals. Done and Not relevant hide one until its facts change; Not now, {ACTION_RULES.notNowDays} days.
          </p>
        </div>
        {s ? (
          <NextActions
            open={s.actions.open.map((a) => view(forList(a)))}
            hidden={s.actions.hidden.map((a) => ({
              ...view(forList(a)),
              dismissal: { state: a.mark.state, note: a.mark.reason ?? null, by: a.mark.actorName ?? null, at: a.mark.at },
            }))}
            top={ACTION_RULES.showTop}
          />
        ) : (
          <p className="text-sm text-danger">Couldn&apos;t read the scoreboard just now, so there&apos;s no list. Reload in a minute.</p>
        )}
      </section>

      {isAdmin && (
        <nav aria-label="Shortcuts" className="flex flex-wrap gap-x-5 gap-y-2 text-sm text-muted border-t border-rule pt-4">
          <Link href="/admin/access?tab=codes" className="hover:text-foreground">Quick door code</Link>
          <Link href="/admin/members" className="hover:text-foreground">Find a member</Link>
          <Link href="/admin/members/new" className="hover:text-foreground">Add a member</Link>
          <Link href="/admin/view-as" className="hover:text-foreground">View the portal as…</Link>
        </nav>
      )}
    </div>
  );
}
