import { NextResponse } from "next/server";
import { requireAdminMember } from "@/lib/admin";
import { createServiceClient } from "@/lib/supabase/admin";

/**
 * DELETE /api/admin/mail/suppressions { email }: mail this address again (T-651). For when someone fixed their
 * mailbox or a complaint was a mistake. Audited `email_suppression_removed` with the old reason. Admins only.
 * SES keeps its own account-level suppression list; an address still on it is dropped by SES until removed there.
 */
export async function DELETE(request: Request) {
  const admin = await requireAdminMember();
  if (!admin) return NextResponse.json({ error: "Not authorized" }, { status: 403 });
  const body = await request.json().catch(() => null) as { email?: unknown } | null;
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!email || email.length > 320) return NextResponse.json({ error: "Which address?" }, { status: 400 });

  const db = createServiceClient();
  const { data, error } = await db.from("email_suppressions").delete().eq("email", email).select("email, reason, detail");
  if (error) {
    console.error("[suppressions] delete failed:", error.message);
    return NextResponse.json({ error: "Couldn't remove it. Try again." }, { status: 500 });
  }
  const removed = (data ?? [])[0] as { reason: string; detail: string | null } | undefined;
  if (!removed) return NextResponse.json({ error: "That address isn't suppressed." }, { status: 404 });
  const { error: auditError } = await db.from("admin_actions").insert({
    actor_member_id: admin.member.id, action: "email_suppression_removed", target_table: "email_suppressions",
    target_id: email, payload: { reason: removed.reason, detail: removed.detail },
  });
  if (auditError) console.error("[suppressions] audit write failed:", auditError.message);
  return NextResponse.json({ ok: true });
}
