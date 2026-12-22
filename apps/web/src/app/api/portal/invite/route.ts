import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { ReferralsNotReady, ensureReferralCode, siteBase } from "@/lib/referralsData";
import crypto from "crypto";

/** Generate a short random invite code (8 uppercase alphanumeric chars) for pre-079 fallback. */
function generateInviteCode(): string {
  return crypto.randomBytes(5).toString("base64url").slice(0, 8).toUpperCase();
}

export async function GET() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const admin = createServiceClient();

  const { data: member } = await admin
    .from("members")
    .select("id, name, is_coop_member, disabled, invite_code")
    .eq("supabase_user_id", user.id)
    .single();

  if (!member) {
    return NextResponse.json({ error: "Member not found" }, { status: 404 });
  }

  if (!member.is_coop_member || member.disabled) {
    return NextResponse.json(
      { error: "Only cooperative members can create invite links" },
      { status: 403 }
    );
  }

  const base = siteBase();

  // Hand out the canonical `/r/<code>` referral link so Portal InviteCard and /portal/referrals stay unified.
  try {
    const referralCode = await ensureReferralCode(admin, { id: member.id, name: member.name });
    return NextResponse.json({
      referral_code: referralCode,
      invite_code: member.invite_code ?? null,
      invite_url: `${base}/r/${referralCode}`,
    });
  } catch (err) {
    if (!(err instanceof ReferralsNotReady)) {
      console.error("[Invite] Referral code lookup failed, falling back to legacy invite code:", err);
    }
  }

  let inviteCode = member.invite_code;

  // Fallback for environments where migration 079 hasn't run yet.
  if (!inviteCode) {
    for (let attempt = 0; attempt < 5; attempt++) {
      inviteCode = generateInviteCode();
      const { error } = await admin
        .from("members")
        .update({ invite_code: inviteCode })
        .eq("id", member.id);

      if (!error) break;

      if (error.code === "23505") {
        inviteCode = null;
        continue;
      }

      console.error("[Invite] Failed to save invite code:", error);
      return NextResponse.json(
        { error: "Failed to generate invite code" },
        { status: 500 }
      );
    }

    if (!inviteCode) {
      return NextResponse.json(
        { error: "Failed to generate a unique invite code" },
        { status: 500 }
      );
    }
  }

  return NextResponse.json({
    invite_code: inviteCode,
    invite_url: `${base}/freeday?ref=${inviteCode}`,
  });
}
