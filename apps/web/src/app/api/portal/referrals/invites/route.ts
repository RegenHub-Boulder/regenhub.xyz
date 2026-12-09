import { NextResponse } from "next/server";
import { referralCaller } from "@/app/api/portal/referrals/caller";
import { addInvite, removeInvite, updateInvite } from "@/lib/referralsData";

/**
 * The caller's private warm-invite list (T-662): only its owner reads or changes it.
 * POST   { name, contact?, note? }  add a friend
 * PATCH  { id, status }             to_reach_out | invited | visited | joined | passed
 * DELETE { id }                     remove
 */
function handle(take: typeof addInvite) {
  return async (request: Request) => {
    const caller = await referralCaller(request);
    if (!caller.ok) return caller.response;
    try {
      const result = await take(caller.admin, caller.marker.id, caller.body);
      if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
      return NextResponse.json({ ok: true });
    } catch (err) {
      console.error("[referrals] warm invite failed:", err);
      return NextResponse.json({ error: "Couldn't save that just now. Try again in a minute." }, { status: 500 });
    }
  };
}

export const POST = handle(addInvite);
export const PATCH = handle(updateInvite);
export const DELETE = handle(removeInvite);
