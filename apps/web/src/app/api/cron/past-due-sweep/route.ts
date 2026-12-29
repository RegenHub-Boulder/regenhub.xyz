import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/admin";
import {
  BILLING_GRACE_DAYS,
  doorTaken,
  downgradeMembershipAccess,
  otherPaidMemberships,
} from "@/lib/membershipLifecycle";
import { withLockWriterOutcome } from "@/lib/lockWriter";
import { escapeTelegramMarkdown } from "@/lib/telegramMarkdown";
import { memberTypeLabel } from "@/lib/memberTypeLabel";
import { planLabel } from "@/lib/plans";
import { hasBearerSecret } from "@/lib/secretAuth";

const CHANGED_MID_SWEEP = "The membership was paid or canceled while its access was being taken";

/** True only when Telegram took the message. */
async function notifyTelegram(text: string): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_GROUP_CHAT_ID;
  if (!token || !chatId) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "Markdown",
        disable_web_page_preview: true,
      }),
    });
    if (!res.ok) console.error(`[PastDueCron] Telegram answered ${res.status}; not sent:`, text);
    return res.ok;
  } catch (err) {
    console.error("[PastDueCron] Telegram error:", err);
    return false;
  }
}

/**
 * POST /api/cron/past-due-sweep
 *
 * Flips members back to day_pass after the 7-day grace period on a
 * failed payment expires. Designed to be hit daily by Coolify cron.
 *
 * Auth: requires `Authorization: Bearer ${CRON_SECRET}`.
 */
export async function POST(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "CRON_SECRET is not set on this environment" },
      { status: 503 },
    );
  }
  if (!hasBearerSecret(req, secret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const admin = createServiceClient();
  const cutoff = new Date(
    Date.now() - BILLING_GRACE_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();

  type Lapse = { status: string; past_due_since: string | null; access_disabled_at: string | null };
  type CandidateRow = Lapse & {
    id: number;
    member_id: number;
  };
  type StaleRow = Lapse & {
    id: number;
    member_id: number;
    members: { name: string; pin_code_slot: number | null; member_type: string } | null;
  };

  const STALE_SELECT =
    "id, member_id, status, past_due_since, access_disabled_at, members!subscriptions_member_id_fkey(name, pin_code_slot, member_type)";

  // Find candidate subscriptions in their grace window that are past the cutoff and
  // haven't already been disabled for this lapse (doorTaken: a stamp left from an
  // earlier one doesn't count). Each row is re-read, downgraded, and stamped under
  // one hold of the door-code writer below.
  const { data: stale, error } = await admin
    .from("subscriptions")
    .select("id, member_id, status, past_due_since, access_disabled_at")
    .eq("status", "past_due")
    .lt("past_due_since", cutoff)
    .not("past_due_since", "is", null)
    .returns<CandidateRow[]>();

  if (error) {
    console.error("[PastDueCron] Query error:", error);
    return NextResponse.json({ error: "Query failed" }, { status: 500 });
  }

  const results: { subscription_id: number; member_id: number; ok: boolean; error?: string; /** Its own alert already went out. */ announced?: boolean }[] = [];

  for (const row of (stale ?? []).filter((r) => !doorTaken(r))) {
    try {
      const outcome = await withLockWriterOutcome(admin, async () => {
        // Re-read under the writer: a payment, waive, cancel, sweep or desk grant
        // that committed while waiting must decide what happens next.
        const { data: current, error: currentError } = await admin
          .from("subscriptions")
          .select(STALE_SELECT)
          .eq("id", row.id)
          .eq("status", "past_due")
          .lt("past_due_since", cutoff)
          .not("past_due_since", "is", null)
          .returns<StaleRow[]>()
          .maybeSingle();
        if (currentError) throw currentError;
        if (!current || doorTaken(current)) return { skipped: true as const };

        // Downgrade first, stamp after, all under the same writer hold: if the downgrade throws or its member update
        // fails, the row isn't stamped and the next run tries again. Keeping the writer until after the stamp stops
        // an admin ending a subsidy at the same moment from reading access_disabled_at as null and keeping the desk.
        // If they were a Full member (cold/hot desk), revoke the door code:
        // clear the slot, null the pin, and push null to the Z-Wave lock.
        // Hub friends + social tiers don't have permanent PINs so this is a no-op.
        const wasFullMember =
          current.members?.member_type === "cold_desk" || current.members?.member_type === "hot_desk";
        const slot = current.members?.pin_code_slot ?? null;
        // Not if they pay for a desk on another membership (a new payment link, a second checkout): that one keeps it.
        const { desk: paidDesk } = await otherPaidMemberships(admin, current.member_id, current.id);
        const downgrade = paidDesk ? null : await downgradeMembershipAccess(admin, {
          memberId: current.member_id,
          currentPinSlot: slot,
          revokePermanentPin: wasFullMember,
        });
        if (downgrade?.memberUpdateError) throw downgrade.memberUpdateError;

        // Stamped in every case: a subsidized (T-1416) or other paid desk keeping their access is a decided outcome too, so the
        // unpaid card row isn't picked up again every day (it is only billing now).
        // Only while it's still past due: a payment or a cancel changes the row without this writer, and a stamp
        // left on a paid row would hide its next lapse from this sweep.
        const { data: stamped, error: subErr } = await admin
          .from("subscriptions")
          .update({ access_disabled_at: new Date().toISOString() })
          .eq("id", current.id)
          .eq("status", "past_due")
          .lt("past_due_since", cutoff)
          .select("id")
          .maybeSingle();
        if (subErr) throw subErr;
        if (!stamped) throw new Error(CHANGED_MID_SWEEP);

        return {
          skipped: false as const,
          downgrade,
          paidDesk,
          memberType: current.members?.member_type ?? null,
          slot,
          name: escapeTelegramMarkdown(current.members?.name ?? "A member"),
        };
      }, "Past-due sweep");

      if (outcome.skipped) continue;
      if (!outcome.downgrade || outcome.downgrade.keptBySubsidy) {
        if (outcome.paidDesk && outcome.memberType !== outcome.paidDesk) {
          await notifyTelegram(
            `⚠️ *Action needed:* one of ${outcome.name}'s memberships is unpaid for over 7 days. They still pay for a ${planLabel(outcome.paidDesk)} on another, but they're set as ${memberTypeLabel(outcome.memberType)}; nothing was changed. Set their type and check their door code on their member page.`,
          );
        }
        results.push({ subscription_id: row.id, member_id: row.member_id, ok: true });
        continue;
      }

      // The locks didn't all confirm the clear: the member is off the desk, but their code may still work. The slot is
      // quarantined, so Lock Sync skips it (unless the clear failed before that), and the stamped row isn't swept again, so a person has to clear it.
      if (outcome.downgrade.lockRevokeFailed) {
        const at = outcome.slot ? `slot ${outcome.slot}` : "their slot";
        const announced = await notifyTelegram(
          `⚠️ *Action needed:* ${outcome.name}'s payment failed >7 days ago and they're on day-pass status now, but the locks didn't confirm clearing ${at}: their old code may still open the door. Clear ${at} under Quarantined slots on /admin/access; if it isn't listed there, save them as Day Pass on their member page, which clears it.`,
        );
        results.push({
          subscription_id: row.id, member_id: row.member_id, ok: false, announced,
          error: `Moved to day-pass status, but the door code in ${at} wasn't confirmed cleared`,
        });
        continue;
      }

      const lockRevokeNote = outcome.downgrade.revokedSlot
        ? `\n\n🔒 Cleared PIN slot ${outcome.downgrade.revokedSlot} on every lock.`
        : "";
      await notifyTelegram(
        `🔒 *Access downgraded*\n\n${outcome.name}'s payment failed >7 days ago. Moved to day-pass status.${lockRevokeNote}`,
      );
      results.push({ subscription_id: row.id, member_id: row.member_id, ok: true });
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.error(`[PastDueCron] Failed for subscription ${row.id}:`, errorMsg);
      results.push({ subscription_id: row.id, member_id: row.member_id, ok: false, error: errorMsg });
    }
  }

  const flipped = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);

  const unannounced = failed.filter((r) => !r.announced);
  if (unannounced.length > 0) {
    // The desk is already gone here and no later run comes back to it, so say what to check.
    const changed = unannounced.filter((f) => f.error === CHANGED_MID_SWEEP).map((f) => `sub#${f.subscription_id}`);
    const changedNote = changed.length
      ? `\n\n${changed.join(", ")}: paid or canceled while access was being taken. Check the member's desk and door code.`
      : "";
    // An unconfirmed clear whose own alert Telegram refused.
    const doorNote = unannounced.filter((f) => f.announced === false).map((f) => `\n\nsub#${f.subscription_id}: ${f.error}`).join("");
    await notifyTelegram(
      `⚠️ *Past-due sweep partial failure*\n\n${unannounced.length} of ${results.length} flips failed. Inspect: ${unannounced.map((f) => `sub#${f.subscription_id}`).join(", ")}${changedNote}${doorNote}`,
    );
  }

  return NextResponse.json({
    swept: results.length,
    flipped,
    failed: failed.length,
    failures: failed.map(({ subscription_id, member_id, ok, error }) => ({ subscription_id, member_id, ok, error })),
  });
}
