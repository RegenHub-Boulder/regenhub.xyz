import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { sendEmailDetailed, adminDigestEmail, type DigestData } from "@/lib/email";
import { hasBearerSecret } from "@/lib/secretAuth";
import { logAction, releaseAction } from "@/lib/auditLog";
import { hubDay } from "@/lib/presence";
import { mustRead } from "@/lib/supabase/readAll";
import { GOOD_STANDING_STATUSES, REVENUE_COLUMNS, membershipRevenue, type RevenueRow } from "@/lib/membershipRevenue";

/**
 * POST /api/cron/admin-digest
 *
 * Sends each admin a morning rundown of what needs attention + what
 * happened yesterday (the Boulder day). Skips entirely if there's nothing to
 * report. Any failed read is a 500 and no email: a digest of zeros would look
 * like a quiet day.
 *
 * Once per Boulder day: `admin-digest:<YYYY-MM-DD>` in admin_actions is claimed
 * before the first send, and given back if every send was refused outright.
 *
 * Designed to be hit daily by Coolify cron. Auth via the same
 * CRON_SECRET as past-due-sweep.
 */
export async function POST(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 503 });
  }
  if (!hasBearerSecret(req, secret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const admin = createServiceClient();

  // Yesterday in Boulder: from local midnight to local midnight, 23 or 25 hours when the clocks change.
  const today = hubDay(new Date());
  const yesterday = hubDay(new Date(today.start.getTime() - 1));
  const yStartIso = yesterday.start.toISOString();
  const tStartIso = today.start.toISOString();

  // Pull every signal we need in parallel
  let signals;
  try {
    signals = await readSignals(admin, yStartIso, tStartIso);
  } catch (err) {
    console.error("[admin-digest] read failed, nothing sent:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Couldn't read the digest's numbers. Nothing was sent." }, { status: 500 });
  }
  const {
    pendingApplications, pendingFreeDays, pastDueSubs, newApplicationsYesterday, newSignupsYesterday,
    newSubsYesterday, yesterdayCodeRows, lastSyncRun, admins,
  } = signals;

  const yesterdayVisits = (yesterdayCodeRows ?? []).map((r) => ({
    name: r.members?.name ?? "Unknown",
    code: r.code,
    at: r.created_at,
  }));

  const lockSyncFailed =
    (lastSyncRun as { failed: number; created_at: string } | null)?.failed ?? null;

  const data: DigestData = {
    pendingApplications: pendingApplications ?? 0,
    pendingFreeDays: pendingFreeDays ?? 0,
    pastDueSubs: pastDueSubs ?? 0,
    newApplicationsYesterday: newApplicationsYesterday ?? 0,
    newSignupsYesterday: newSignupsYesterday ?? 0,
    // New paying members: the shared definition, so a second subscription isn't a second member.
    newMembersYesterday: membershipRevenue(newSubsYesterday ?? []).members,
    yesterdayVisits,
    lockSyncFailed,
    siteUrl: process.env.NEXT_PUBLIC_SITE_URL ?? "https://regenhub.xyz",
  };

  const tpl = adminDigestEmail(data);
  if (!tpl) {
    return NextResponse.json({ ok: true, skipped: "nothing to report" });
  }

  const recipients = (admins ?? []).filter((a) => a.email);
  if (recipients.length === 0) {
    return NextResponse.json({ ok: true, skipped: "no admin recipients" });
  }

  const claimKey = `admin-digest:${today.date}`;
  const claim = await logAction(
    { action: "admin_digest_sent", actorMemberId: null, idempotencyKey: claimKey, payload: { day: today.date } },
    admin,
  );
  if (!claim.ok) {
    if (claim.reason === "already_recorded") return NextResponse.json({ ok: true, skipped: "already sent", day: today.date });
    return NextResponse.json({ error: "Couldn't record the digest. Nothing was sent." }, { status: 500 });
  }

  let sent = 0;
  let mayHaveSent = false;
  for (const a of recipients) {
    const result = await sendEmailDetailed({
      kind: "admin_digest", memberId: a.id, to: a.email!, subject: tpl.subject, html: tpl.html, text: tpl.text,
    });
    if (result.ok) sent++;
    else console.error(`[admin-digest] send to member ${a.id} failed:`, result.error);
    if (result.ok || result.ambiguous) mayHaveSent = true;
  }
  if (!mayHaveSent) await releaseAction(claimKey, admin);

  return NextResponse.json({ ok: true, sent, failed: recipients.length - sent, recipients: recipients.length });
}

/** Every number in the digest. Throws if any of them can't be read. */
async function readSignals(admin: ReturnType<typeof createServiceClient>, from: string, to: string) {
  const [applications, freeDays, pastDue, newApplications, newSignups, newSubs, codes, syncRun, admins] = await Promise.all([
    admin.from("applications").select("*", { count: "exact", head: true }).eq("status", "pending"),
    admin.from("free_day_claims").select("*", { count: "exact", head: true }).eq("status", "pending"),
    admin.from("subscriptions").select("*", { count: "exact", head: true }).eq("status", "past_due"),
    admin.from("applications").select("*", { count: "exact", head: true })
      .gte("created_at", from).lt("created_at", to),
    admin.from("interests").select("*", { count: "exact", head: true })
      .gte("created_at", from).lt("created_at", to),
    admin.from("subscriptions").select(REVENUE_COLUMNS)
      .gte("created_at", from).lt("created_at", to)
      .in("status", [...GOOD_STANDING_STATUSES]).returns<RevenueRow[]>(),
    admin.from("day_codes")
      .select("code, created_at, members(name)")
      .gte("created_at", from).lt("created_at", to)
      .returns<{ code: string; created_at: string; members: { name: string } | null }[]>(),
    admin.from("lock_sync_runs").select("failed, created_at")
      .order("created_at", { ascending: false }).limit(1).maybeSingle(),
    admin.from("members").select("id, name, email").eq("is_admin", true).not("email", "is", null),
  ]);
  return {
    pendingApplications: mustRead("applications", applications).count,
    pendingFreeDays: mustRead("free_day_claims", freeDays).count,
    pastDueSubs: mustRead("subscriptions past due", pastDue).count,
    newApplicationsYesterday: mustRead("applications yesterday", newApplications).count,
    newSignupsYesterday: mustRead("interests yesterday", newSignups).count,
    newSubsYesterday: mustRead("subscriptions yesterday", newSubs).data,
    yesterdayCodeRows: mustRead("day_codes yesterday", codes).data,
    lastSyncRun: mustRead("lock_sync_runs", syncRun).data,
    admins: mustRead("admins", admins).data,
  };
}
