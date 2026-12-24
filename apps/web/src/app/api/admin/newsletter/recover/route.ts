import { NextResponse } from "next/server";
import { requireAdminMember } from "@/lib/admin";
import { createServiceClient } from "@/lib/supabase/admin";
import { issueProgress, listReviewSends, parseIssueId, recoverSends, type RecoverAction } from "@/lib/newsletterSend";

/**
 * POST /api/admin/newsletter/recover { issue_id, send_ids?: number[], action: "skip" | "retry" }
 *
 * Explicit admin recovery for `newsletter_sends` rows stuck in `needs_review`, `unknown`, or stale `sending` (>15m)
 * (T-660). Site admins only (`requireAdminMember`), audited in `admin_actions` by the RPC, in the same transaction.
 * - `skip`: marks targeted recoverable rows `skipped` and transitions `newsletter_issues.status` to `sent` if drained.
 * - `retry`: resets targeted `needs_review` / `unknown` rows (and stale `sending` rows never dispatched) back to
 *   `pending` (clearing lease + dispatch provenance) for the next Send. A stale `sending` row that was dispatched may
 *   still be in flight, so it is never retried; `not_retried` counts the targeted ones left alone.
 *
 * A stale page can't race a live send (T-771): `newsletter_recover_sends` (082) locks the issue row and refuses
 * (55P03 → 409 here) while a run holds its lease (`run_token` set, `run_claimed_at` within 15 minutes). A send takes
 * that lease under the same row lock, so the check and the reset are one step; a check in this route would add nothing.
 */
export async function POST(request: Request) {
  const actor = await requireAdminMember();
  if (!actor) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  const issueId = parseIssueId(body?.issue_id);
  if (!issueId) {
    return NextResponse.json({ error: "issue_id required" }, { status: 400 });
  }
  const action = body?.action;
  if (action !== "skip" && action !== "retry") {
    return NextResponse.json({ error: 'action must be "skip" or "retry"' }, { status: 400 });
  }

  let sendIds: number[] | undefined;
  if (body?.send_ids !== undefined) {
    if (!Array.isArray(body.send_ids) || body.send_ids.length === 0) {
      return NextResponse.json({ error: "send_ids must be a non-empty list of send ids" }, { status: 400 });
    }
    const parsed = body.send_ids.map((v) => Number(v));
    if (parsed.some((n) => !Number.isInteger(n) || n <= 0)) {
      return NextResponse.json({ error: "send_ids must contain positive integers" }, { status: 400 });
    }
    sendIds = [...new Set(parsed)];
  }

  const admin = createServiceClient();
  const { data: issue, error: issueError } = await admin
    .from("newsletter_issues")
    .select("id, issue_key, status")
    .eq("id", issueId)
    .maybeSingle();
  if (issueError) {
    console.error("[newsletter-recover] issue read failed:", issueError.message);
    return NextResponse.json({ error: "Couldn't read newsletter issue." }, { status: 500 });
  }
  if (!issue) return NextResponse.json({ error: "issue not found" }, { status: 404 });

  try {
    const recovered = await recoverSends(admin, issueId, action as RecoverAction, sendIds, actor.member.id);
    if (!recovered.ok) {
      if (recovered.reason === "needs_082") {
        return NextResponse.json(
          { error: "Newsletter recovery needs migration 082. Run it, then try again." },
          { status: 503 },
        );
      }
      if (recovered.reason === "active_run") {
        return NextResponse.json(
          {
            error: action === "retry"
              ? "This issue is currently sending — wait for the active send to finish before retrying."
              : "This issue is currently sending — wait for the active send to finish before skipping rows.",
          },
          { status: 409 },
        );
      }
      if (recovered.reason === "not_started") {
        return NextResponse.json({ error: "This issue hasn't started sending; there is nothing to recover." }, { status: 409 });
      }
      return NextResponse.json({ error: "issue not found" }, { status: 404 });
    }

    const [progress, reviewRows] = await Promise.all([
      issueProgress(admin, issueId),
      listReviewSends(admin, issueId),
    ]);

    const wanted = sendIds ? new Set(sendIds) : null;
    const notRetried = action === "retry"
      ? reviewRows.filter((r) => r.status === "sending" && r.first_attempt_at != null && (!wanted || wanted.has(r.id))).length
      : 0;

    return NextResponse.json({
      ok: true,
      action,
      recovered: recovered.recoveredIds.length,
      not_retried: notRetried,
      recovered_ids: recovered.recoveredIds,
      issue_status: recovered.issueStatus,
      progress,
      review_rows: reviewRows,
    });
  } catch (err) {
    console.error("[newsletter-recover] failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Couldn't update delivery rows. Try again." }, { status: 500 });
  }
}
