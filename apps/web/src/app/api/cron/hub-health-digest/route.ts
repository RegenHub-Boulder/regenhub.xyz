import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { sendEmailDetailed, hubHealthDigestEmail, type HubDigestStats } from "@/lib/email";
import { logAction, releaseAction } from "@/lib/auditLog";
import { GOOD_STANDING_STATUSES, REVENUE_COLUMNS, membershipRevenue, type RevenueRow } from "@/lib/membershipRevenue";
import { hasBearerSecret } from "@/lib/secretAuth";
import { listUnsubscribeHeaders, unsubscribeUrl } from "@/lib/newsletter";
import { normalizeEmail, readMailBlocklist } from "@/lib/mailBlocklist";
import { mustRead, readAll } from "@/lib/supabase/readAll";

/**
 * POST /api/cron/hub-health-digest
 *
 * Monthly "hub pulse" to every member who hasn't unsubscribed (nor bounced or
 * complained), with a one-click unsubscribe — radical transparency lite. Compiles
 * last calendar month's stats (MRR, members by tier, visits, signups) and
 * emails everyone. (Its admin-written note was retired with the old newsletter
 * note in T-482; a human word now goes in a newsletter issue on /admin/mail.)
 *
 * Designed to be scheduled on the 1st of each month. Safe to re-run: an
 * idempotency key `digest:<YYYY-MM>` in admin_actions means the second run
 * of the same month is a no-op. Every number is read before the key is claimed,
 * and any failed read is a 500 with nothing sent, so the run can be repeated;
 * the key is given back too if every send was refused outright.
 *
 * Auth: Authorization: Bearer ${CRON_SECRET}
 */

const SEND_DELAY_MS = 300;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function POST(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "CRON_SECRET not set" }, { status: 503 });
  if (!hasBearerSecret(req, secret)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const admin = createServiceClient();
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "https://regenhub.xyz";

  // "Last month" boundaries in UTC — fine-grained timezone precision doesn't
  // matter for a monthly aggregate.
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const monthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const monthLabel = monthStart.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
  const monthKey = `${monthStart.getUTCFullYear()}-${String(monthStart.getUTCMonth() + 1).padStart(2, "0")}`;

  const startIso = monthStart.toISOString();
  const endIso = monthEnd.toISOString();

  let read;
  try {
    read = await readMonth(admin, startIso, endIso);
  } catch (err) {
    console.error("[hub-health-digest] read failed, nothing sent:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Couldn't read the month's numbers. Nothing was sent.", month: monthKey }, { status: 500 });
  }

  const revenue = membershipRevenue(read.billingSubs);
  const stats: HubDigestStats = {
    monthLabel,
    // The shared definition (lib/membershipRevenue.ts): the same numbers the admin pages show.
    mrrCents: revenue.netCents,
    payingMembers: revenue.members,
    tierCounts: [
      { label: "Cold Desk", count: read.coldDesk },
      { label: "Hot Desk", count: read.hotDesk },
      { label: "Hub Friend", count: read.hubFriend },
      { label: "Day Pass", count: read.dayPass },
    ],
    newMembers: read.newMembers,
    totalVisits: read.monthVisits.length,
    distinctVisitors: new Set(read.monthVisits.map((v) => v.member_id).filter(Boolean)).size,
    dayCodesIssued: read.dayCodesIssued,
    freeDaySignups: read.freeDaySignups,
  };

  // Each address once, minus anyone who asked us to stop or whose mail bounces.
  const recipients = new Map<string, number>();
  for (const m of read.members) {
    const email = normalizeEmail(m.email ?? "");
    if (email && !read.blocked.has(email) && !recipients.has(email)) recipients.set(email, m.id);
  }

  // Claim the month before the first send — prevents double-send if the cron
  // fires twice (deploy races, manual + scheduled, etc).
  const claimKey = `digest:${monthKey}`;
  const claim = await logAction(
    { action: "hub_digest_sent", actorMemberId: null, idempotencyKey: claimKey, payload: { month: monthKey } },
    admin,
  );
  if (!claim.ok) {
    if (claim.reason === "already_recorded") return NextResponse.json({ skipped: true, reason: "already sent", month: monthKey });
    return NextResponse.json({ error: "Couldn't record the digest. Nothing was sent.", month: monthKey }, { status: 500 });
  }

  let sent = 0;
  let failed = 0;
  let mayHaveSent = false;
  for (const [email, memberId] of recipients) {
    const link = unsubscribeUrl(email, siteUrl);
    const tpl = hubHealthDigestEmail({ stats, siteUrl, unsubscribeUrl: link });
    const result = await sendEmailDetailed({
      kind: "hub_digest", memberId, to: email, subject: tpl.subject, html: tpl.html, text: tpl.text,
      headers: listUnsubscribeHeaders(link),
    });
    if (result.ok) sent++;
    else {
      failed++;
      console.error(`[hub-health-digest] send to member ${memberId} failed:`, result.error);
    }
    if (result.ok || result.ambiguous) mayHaveSent = true;
    if (result.quotaExceeded) break; // every later one would be refused too
    await sleep(SEND_DELAY_MS);
  }
  if (recipients.size > 0 && !mayHaveSent) await releaseAction(claimKey, admin);

  return NextResponse.json({ month: monthKey, stats, recipients: recipients.size, sent, failed, not_tried: recipients.size - sent - failed });
}

/** Last month's numbers and who gets them. Throws if any read fails; lists are paged past PostgREST's row cap. */
async function readMonth(admin: ReturnType<typeof createServiceClient>, from: string, to: string) {
  const ofType = (type: string) => admin.from("members").select("*", { count: "exact", head: true }).eq("disabled", false).eq("member_type", type);
  const [billingSubs, coldDesk, hotDesk, hubFriend, dayPass, newMembers, monthVisits, dayCodes, freeDays, members, blocked] = await Promise.all([
    readAll<RevenueRow>("subscriptions", (f, t) => admin.from("subscriptions").select(REVENUE_COLUMNS)
      .in("status", [...GOOD_STANDING_STATUSES]).order("id", { ascending: true }).range(f, t)),
    ofType("cold_desk"),
    ofType("hot_desk"),
    ofType("hub_friend"),
    ofType("day_pass"),
    admin.from("members").select("*", { count: "exact", head: true }).gte("created_at", from).lt("created_at", to),
    readAll<{ member_id: number | null }>("access_logs", (f, t) => admin.from("access_logs").select("member_id")
      .eq("result", "granted").gte("created_at", from).lt("created_at", to).order("id", { ascending: true }).range(f, t)),
    admin.from("day_codes").select("*", { count: "exact", head: true }).gte("issued_at", from).lt("issued_at", to),
    admin.from("free_day_claims").select("*", { count: "exact", head: true }).gte("created_at", from).lt("created_at", to),
    readAll<{ id: number; email: string | null }>("members", (f, t) => admin.from("members").select("id, email")
      .eq("disabled", false).not("email", "is", null).order("id", { ascending: true }).range(f, t)),
    readMailBlocklist(admin),
  ]);
  return {
    billingSubs, monthVisits, members, blocked,
    coldDesk: mustRead("cold desks", coldDesk).count ?? 0,
    hotDesk: mustRead("hot desks", hotDesk).count ?? 0,
    hubFriend: mustRead("hub friends", hubFriend).count ?? 0,
    dayPass: mustRead("day-pass members", dayPass).count ?? 0,
    newMembers: mustRead("new members", newMembers).count ?? 0,
    dayCodesIssued: mustRead("day_codes", dayCodes).count ?? 0,
    freeDaySignups: mustRead("free_day_claims", freeDays).count ?? 0,
  };
}
