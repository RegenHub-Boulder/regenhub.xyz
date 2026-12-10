import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { markerFor } from "@/lib/memberMarksData";
import { ShiftsNotReady, checkIn, commitToShift, ownMemberId, stepDown } from "@/lib/stewardShiftsData";

/**
 * POST /api/portal/steward-shifts (T-664), one of:
 *   { action: "commit", shiftId, note? }        ask to hold a shift (an admin confirms before the credit starts)
 *   { action: "step_down", commitmentId }       end (or withdraw the ask for) one of your own shifts
 *   { action: "checkin", commitmentId, note, month? }   a month's check-in (this month, or last) on your own held shift
 *
 * Asking: a member in standing or a co-op member, not disabled (the same rule as "Who we'd like here", `markerFor`).
 * Stepping down and checking in: any member row not disabled, so someone whose plan lapsed can still let a shift go and
 * report the months they held it. Only for themselves: a commitment that isn't theirs is not found. JSON only, so a cross-site form can't post here.
 */
export async function POST(request: Request) {
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) {
    return NextResponse.json({ error: "Expected JSON" }, { status: 415 });
  }
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Expected a JSON object" }, { status: 400 });
  try {
    const admin = createServiceClient();
    // Asking needs standing; stepping down and checking in only a member row that isn't disabled, so someone whose
    // plan lapsed can let a shift go and report the months they held it (this month's credit needs standing anyway).
    const memberId = body.action === "commit" ? (await markerFor(admin, user.id))?.id : await ownMemberId(admin, user.id);
    if (!memberId) return NextResponse.json({ error: "Steward shifts are for members." }, { status: 403 });
    // A lapsed member reports only last month: this month's check-in would earn nothing.
    const lastMonthOnly = body.action === "checkin" && !(await markerFor(admin, user.id));
    const result =
      body.action === "commit" ? await commitToShift(admin, memberId, body.shiftId, body.note)
      : body.action === "step_down" ? await stepDown(admin, memberId, body.commitmentId)
      : body.action === "checkin" ? await checkIn(admin, memberId, body.commitmentId, body.note, body.month, { lastMonthOnly })
      : { ok: false as const, status: 400, error: "Unknown action" };
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof ShiftsNotReady) return NextResponse.json({ error: err.message }, { status: 503 });
    console.error("[steward shifts] portal write failed:", err);
    return NextResponse.json({ error: "Couldn't save that just now. Try again in a minute." }, { status: 500 });
  }
}
