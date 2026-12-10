import { NextResponse } from "next/server";
import { referralCaller } from "@/app/api/portal/referrals/caller";
import { setDriStep } from "@/lib/referralsData";

/**
 * POST /api/portal/referrals/dri { id, step, done }: tick or untick one DRI onboarding step (Welcomed, Door code set,
 * Profile complete, Joined chat, First event) on one of the caller's own referrals. Someone else's answers 404.
 */
export async function POST(request: Request) {
  const caller = await referralCaller(request);
  if (!caller.ok) return caller.response;
  const { id, step, done } = caller.body;
  try {
    const result = await setDriStep(caller.admin, caller.marker.id, id, step, done);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[referrals] DRI step failed:", err);
    return NextResponse.json({ error: "Couldn't save that just now. Try again in a minute." }, { status: 500 });
  }
}
