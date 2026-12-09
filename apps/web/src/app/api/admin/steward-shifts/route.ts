import { NextResponse } from "next/server";
import { requireAdminMember } from "@/lib/admin";
import { createServiceClient } from "@/lib/supabase/admin";
import { AuditAction, logAction } from "@/lib/auditLog";
import { creditCsv, isPeriodMonth, parseShiftInput, periodMonth, slugify } from "@/lib/stewardShifts";
import {
  ShiftsNotReady, approveCommitment, archiveShift, endCommitment, isMissingTable, readAdminBoard, seedStarterShifts, verifyCheckin,
} from "@/lib/stewardShiftsData";

export const dynamic = "force-dynamic";

/**
 * Steward Shifts for admins (T-664, migration 081). Site admins only (`requireAdminMember`).
 *
 * GET  ?month=YYYY-MM              the board and that month's credit summary (JSON)
 * GET  ?month=YYYY-MM&format=csv   the month's credits as CSV: names, no emails; read-only accounting
 * POST { action, ... }             create | update | archive | restore | seed | approve | end | verify | unverify
 *
 * Every write is audited (`steward_shift_changed`). Nothing here touches Stripe: credits are applied by hand.
 */
export async function GET(request: Request) {
  if (!(await requireAdminMember())) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const url = new URL(request.url);
  const asked = url.searchParams.get("month");
  const month = isPeriodMonth(asked) ? asked : periodMonth();
  try {
    const board = await readAdminBoard(createServiceClient(), month);
    if (url.searchParams.get("format") === "csv") {
      return new Response(creditCsv(month, board.summary), {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="regenhub-shift-credits-${month}.csv"`,
          "cache-control": "no-store",
        },
      });
    }
    return NextResponse.json(board);
  } catch (err) {
    if (err instanceof ShiftsNotReady) return NextResponse.json({ error: err.message }, { status: 503 });
    console.error("[steward shifts] admin read failed:", err);
    return NextResponse.json({ error: "Couldn't read the shifts." }, { status: 500 });
  }
}

const id = (v: unknown) => (Number.isInteger(v) && (v as number) > 0 ? (v as number) : null);

export async function POST(request: Request) {
  const auth = await requireAdminMember();
  if (!auth) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  // JSON only, so a cross-site form can't post here.
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) {
    return NextResponse.json({ error: "Expected JSON" }, { status: 415 });
  }
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Expected a JSON object" }, { status: 400 });
  const admin = createServiceClient();
  const adminId = auth.member.id;
  const audit = (op: string, table: string, target: number | null, payload: Record<string, unknown> = {}) =>
    logAction({ actorMemberId: adminId, action: AuditAction.STEWARD_SHIFT_CHANGED, target: target == null ? undefined : { table, id: target }, payload: { op, ...payload } }, admin);
  const fail = (status: number, error: string) => NextResponse.json({ error }, { status });

  try {
    switch (body.action) {
      case "create": {
        const parsed = parseShiftInput(body);
        if (!parsed.ok) return fail(400, parsed.error);
        const { data, error } = await admin.from("steward_shifts")
          .insert({ ...parsed.value, slug: `${slugify(parsed.value.title)}-${Date.now().toString(36)}`, created_by_member_id: adminId })
          .select("id").single();
        if (isMissingTable(error)) throw new ShiftsNotReady();
        if (error) throw error;
        await audit("create", "steward_shifts", data.id, { title: parsed.value.title, monthly_credit_cents: parsed.value.monthly_credit_cents });
        return NextResponse.json({ ok: true, id: data.id });
      }
      case "update": {
        const shiftId = id(body.shiftId);
        if (!shiftId) return fail(400, "Which shift?");
        const parsed = parseShiftInput(body);
        if (!parsed.ok) return fail(400, parsed.error);
        const { data, error } = await admin.from("steward_shifts").update(parsed.value).eq("id", shiftId).select("id");
        if (isMissingTable(error)) throw new ShiftsNotReady();
        if (error) throw error;
        if (!data?.length) return fail(404, "No such shift.");
        await audit("update", "steward_shifts", shiftId, { ...parsed.value });
        return NextResponse.json({ ok: true });
      }
      case "archive":
      case "restore": {
        const shiftId = id(body.shiftId);
        if (!shiftId) return fail(400, "Which shift?");
        if (body.action === "archive") {
          const done = await archiveShift(admin, shiftId);
          if (!done.ok) return fail(done.status, done.error);
        } else {
          const { data, error } = await admin.from("steward_shifts").update({ active: true }).eq("id", shiftId).select("id");
          if (error) throw error;
          if (!data?.length) return fail(404, "No such shift.");
        }
        await audit(body.action, "steward_shifts", shiftId);
        return NextResponse.json({ ok: true });
      }
      case "seed": {
        const made = await seedStarterShifts(admin, adminId);
        await audit("seed", "steward_shifts", null, { made });
        return NextResponse.json({ ok: true, made });
      }
      case "approve":
      case "end": {
        const commitmentId = id(body.commitmentId);
        if (!commitmentId) return fail(400, "Which commitment?");
        const done = body.action === "approve" ? await approveCommitment(admin, commitmentId, adminId) : await endCommitment(admin, commitmentId);
        if (!done.ok) return fail(done.status, done.error);
        await audit(body.action, "steward_shift_commitments", commitmentId);
        return NextResponse.json({ ok: true });
      }
      case "verify":
      case "unverify": {
        const checkinId = id(body.checkinId);
        if (!checkinId) return fail(400, "Which check-in?");
        const done = await verifyCheckin(admin, checkinId, adminId, body.action === "verify");
        if (!done.ok) return fail(done.status, done.error);
        await audit(body.action, "steward_shift_checkins", checkinId);
        return NextResponse.json({ ok: true });
      }
      default:
        return fail(400, "Unknown action");
    }
  } catch (err) {
    if (err instanceof ShiftsNotReady) return fail(503, err.message);
    console.error("[steward shifts] admin write failed:", err);
    return fail(500, "Couldn't save that just now. Try again in a minute.");
  }
}
