import { withWebLockWriter } from "@/lib/lockWriter";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireAdminMember } from "@/lib/admin";
import { createServiceClient } from "@/lib/supabase/admin";
import type { Member } from "@/lib/supabase/types";
import { isIsoDate, isSubsidyPlan, MembershipAdjustError, REASON_MAX, subsidizeMembership } from "@/lib/membershipAdjust";
import {
  allocateSlotWithRetry,
  setUserCode,
  generateRandomCode,
  MEMBER_SLOT_MIN,
  MEMBER_SLOT_MAX,
} from "@regenhub/shared";

/**
 * POST /api/admin/members — add a member. A desk member (cold/hot) gets a permanent slot and door code.
 *
 * `subsidy: { reason, review_on? }` (T-1416) starts them as a fully subsidized ($0) member of that desk in the same
 * request: approved, desk access on, a 'subsidized' subscription (migration 083, lib/membershipAdjust.ts), audited.
 * A co-op member only, as desk access. If the subsidy can't be written, the new member row is removed and nothing
 * reaches the lock (the code is pushed last).
 */
export async function POST(request: Request) {
  const auth = await requireAdminMember();
  if (!auth) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const supabase = await createClient();
  const body = await request.json();
  const { name, email, member_type, is_coop_member, is_admin, telegram_username, pin_code, supabase_user_id, initial_day_passes } = body;

  if (!name || !member_type) {
    return NextResponse.json({ error: "name and member_type are required" }, { status: 400 });
  }

  let subsidy: { reason: string; reviewOn: string | null } | null = null;
  if (body.subsidy != null && body.subsidy !== false) {
    const reason = typeof body.subsidy?.reason === "string" ? body.subsidy.reason.trim() : "";
    const review = typeof body.subsidy?.review_on === "string" ? body.subsidy.review_on.trim() : "";
    if (!isSubsidyPlan(member_type)) {
      return NextResponse.json({ error: "Only a Cold Desk or Hot Desk member starts subsidized." }, { status: 400 });
    }
    if (reason.length < 3 || reason.length > REASON_MAX) {
      return NextResponse.json({ error: "Say why the hub pays for their desk (a few words)." }, { status: 400 });
    }
    if (review && !isIsoDate(review)) {
      return NextResponse.json({ error: "The review date should be a date (YYYY-MM-DD)." }, { status: 400 });
    }
    if (!auth.member.canApprove) {
      return NextResponse.json({ error: "Co-op members set a desk's membership." }, { status: 403 });
    }
    subsidy = { reason, reviewOn: review || null };
  }

  return withWebLockWriter(async () => {
    const isDayPass = member_type === "day_pass";
    const assignedPin = isDayPass ? null : (pin_code || generateRandomCode());

    const baseInsert = {
      name,
      email: email || null,
      member_type,
      is_coop_member: is_coop_member ?? false,
      is_admin: is_admin ?? false,
      day_passes_balance: Math.max(0, parseInt(initial_day_passes) || 0),
      // Canonical form is bare (no "@") — see migration 044; display adds it back.
      telegram_username: String(telegram_username ?? "").trim().replace(/^@+/, "") || null,
      pin_code: assignedPin,
      supabase_user_id: supabase_user_id || null,
      disabled: false,
    };

    // Day-pass members don't get a PIN slot — simple INSERT.
    if (isDayPass) {
      const { data, error } = await supabase
        .from("members")
        .insert({ ...baseInsert, pin_code_slot: null })
        .select()
        .single();

      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      return NextResponse.json({ member: data }, { status: 201 });
    }

    // Permanent members: atomic slot claim with retry on collision.
    const allocation = await allocateSlotWithRetry<Member>({
      min: MEMBER_SLOT_MIN,
      max: MEMBER_SLOT_MAX,
      getUsedSlots: async () => {
        const { data } = await supabase
          .from("members")
          .select("pin_code_slot")
          .not("pin_code_slot", "is", null);
        return new Set((data ?? []).map((r) => r.pin_code_slot as number));
      },
      tryInsert: (slot) =>
        supabase
          .from("members")
          .insert({ ...baseInsert, pin_code_slot: slot })
          .select()
          .single(),
    });

    if (!allocation.ok) {
      if (allocation.exhausted) {
        return NextResponse.json(
          { error: "No free PIN slots available (all 100 member slots in use)" },
          { status: 409 }
        );
      }
      return NextResponse.json({ error: allocation.error }, { status: 500 });
    }

    let member = allocation.data;

    if (subsidy) {
      const admin = createServiceClient();
      try {
        await subsidizeMembership(admin, {
          memberId: member.id, planKey: member_type, reason: subsidy.reason, reviewOn: subsidy.reviewOn, actorMemberId: auth.member.id,
        });
      } catch (err) {
        console.error(`[AddMember] Subsidy for new member ${member.id} failed; removing the row:`, err);
        // Nothing has reached the lock yet; the row (and anything the failed subsidy wrote with it) goes.
        const { error: undoError } = await admin.from("members").delete().eq("id", member.id);
        if (undoError) console.error(`[AddMember] Removing member ${member.id} failed:`, undoError);
        const message = err instanceof MembershipAdjustError ? err.message : "Could not set the subsidy";
        return NextResponse.json({
          error: undoError ? `${message} The member row #${member.id} was kept: remove or fix it on their page.` : `${message} The member wasn't added.`,
        }, { status: err instanceof MembershipAdjustError ? err.status : 500 });
      }
      const { data: fresh } = await admin.from("members").select("*").eq("id", member.id).single();
      if (fresh) member = fresh as Member;
    }

    // Sync PIN to lock immediately. Non-fatal: admin can run Lock Sync to retry.
    if (member.pin_code_slot && member.pin_code) {
      try {
        await setUserCode(member.pin_code_slot, member.pin_code);
      } catch (err) {
        console.error(`[LockSync] Failed to set code for new member ${member.name}:`, err);
      }
    }

    return NextResponse.json({ member }, { status: 201 });
  });
}
