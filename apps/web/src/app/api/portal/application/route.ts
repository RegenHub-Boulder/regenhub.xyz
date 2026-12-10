import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { postApplicationCard } from "@regenhub/shared";
import { sendEmail, applicationReceivedEmail } from "@/lib/email";
import { missingColumn } from "@/lib/approval";
import { namedVoucher } from "@/lib/vouchers";
import { isSyntheticEmail } from "@/lib/regenos/syntheticEmail";
import { clearReferralCookie, recordReferralFromRequest } from "@/lib/referralsData";

export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { data } = await supabase
    .from("applications")
    .select("*")
    .eq("supabase_user_id", user.id)
    .single();

  return NextResponse.json({ application: data ?? null });
}

export async function POST(req: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await req.json().catch(() => null);
  if (!body) return NextResponse.json({ error: "Invalid request" }, { status: 400 });

  // The short form (T-482 round 5): name, email, what they work on, how they found us, and who here knows them.
  // No level: once approved they pick any day plan themselves; desks are an upgrade for members.
  const { name, about, how_found, known_by_member_id, telegram, email: bodyEmail } = body as {
    name?: string;
    telegram?: string;
    about?: string;
    how_found?: string;
    known_by_member_id?: number | null;
    email?: string;
  };

  if (!name?.trim()) {
    return NextResponse.json({ error: "Name is required" }, { status: 400 });
  }

  let email = user.email ?? "";
  if (isSyntheticEmail(email)) {
    email = (bodyEmail ?? "").trim().toLowerCase();
    if (!email || !email.includes("@") || isSyntheticEmail(email)) {
      return NextResponse.json({ error: "A real email is required to apply." }, { status: 400 });
    }
  }
  if (!email) {
    return NextResponse.json({ error: "Email is required" }, { status: 400 });
  }

  // "Who here knows you?": a member who may vouch (lib/vouchers.ts, the type-ahead's own set), never themselves.
  let knownBy: { id: number; name: string } | null = null;
  if (known_by_member_id != null) {
    knownBy = await namedVoucher(createServiceClient(), Number(known_by_member_id), user.id);
    if (!knownBy) return NextResponse.json({ error: "Pick a member from the list, or \"Nobody yet\"." }, { status: 400 });
  }
  const telegramHandle = telegram?.trim().replace(/^@+/, "") || null;
  if (telegramHandle && !/^[a-zA-Z0-9_]{5,32}$/.test(telegramHandle)) {
    return NextResponse.json({ error: "That Telegram handle doesn't look right: 5 to 32 letters, digits or _." }, { status: 400 });
  }

  // Application workflow fields (approval, plan, rate) are deliberately not
  // client-writable. Perform the validated write with the service client and
  // target only the caller's existing row. Never use an email upsert that
  // could overwrite another account's application.
  const admin = createServiceClient();
  const { data: existing, error: lookupError } = await admin
    .from("applications")
    .select("id, email, status")
    .eq("supabase_user_id", user.id)
    .maybeSingle();
  if (lookupError) {
    console.error("[PortalApplication] Lookup error:", lookupError);
    return NextResponse.json({ error: "Failed to save application" }, { status: 500 });
  }

  if (!existing || existing.email !== email) {
    const { data: emailOwner, error: emailLookupError } = await admin
      .from("applications")
      .select("id, supabase_user_id")
      .eq("email", email)
      .maybeSingle();
    if (emailLookupError) {
      console.error("[PortalApplication] Email lookup error:", emailLookupError);
      return NextResponse.json({ error: "Failed to save application" }, { status: 500 });
    }
    if (emailOwner && emailOwner.supabase_user_id !== user.id) {
      return NextResponse.json({ error: "That email is already attached to another application." }, { status: 409 });
    }
  }

  // Approved already: editing the form must not put them back in the queue.
  if (existing?.status === "approved") {
    return NextResponse.json({ error: "You're already approved: pick a plan from your portal." }, { status: 409 });
  }

  const now = new Date().toISOString();
  const values: Record<string, unknown> = {
    supabase_user_id: user.id,
    email,
    name: name.trim(),
    about: about?.trim() || null,
    telegram: telegramHandle,
    how_found: how_found?.trim() || null,
    known_by_member_id: knownBy?.id ?? null,
    status: "pending" as const,
    updated_at: now,
  };
  // Applying again after a rejection (or a close) is a new application: a new vouch, a new card, a new clock.
  if (existing && existing.status !== "pending") {
    Object.assign(values, { created_at: now, vouched_by: null, vouched_at: null, chat_message_id: null, chat_reposted_at: null,
      // Migration 074: a vouch or approval by an unlinked member of the chat.
      vouched_by_telegram_id: null, vouched_by_telegram: null, approved_by_telegram_id: null, approved_by_telegram: null });
  }
  const save = (row: Record<string, unknown>) => existing
    ? admin.from("applications").update(row).eq("id", existing.id).select().single()
    : admin.from("applications").insert(row).select().single();
  let { data, error } = await save(values);
  const NEW_074 = ["vouched_by_telegram_id", "vouched_by_telegram", "approved_by_telegram_id", "approved_by_telegram"];
  if (missingColumn(error) && NEW_074.some((k) => k in values)) {
    // Before migration 074: the same row without its four columns.
    ({ data, error } = await save(Object.fromEntries(Object.entries(values).filter(([k]) => !NEW_074.includes(k)))));
  }
  if (missingColumn(error)) {
    // Before migration 072: keep the two new answers in why_join so nothing they typed is lost.
    const NEW_072 = ["how_found", "known_by_member_id", "vouched_by", "vouched_at", "chat_message_id", "chat_reposted_at"];
    const rest = Object.fromEntries(Object.entries(values).filter(([k]) => !NEW_072.includes(k) && !NEW_074.includes(k)));
    const found = values.how_found as string | null;
    const note = [found && `Found us: ${found}`, `Knows: ${knownBy?.name ?? "nobody yet"}`].filter(Boolean).join(". ");
    ({ data, error } = await save({ ...rest, why_join: note }));
  }

  if (error || !data) {
    console.error("[PortalApplication] DB error:", error);
    return NextResponse.json({ error: "Failed to save application" }, { status: 500 });
  }

  // Came through a member's referral link (rh_ref cookie, /r/<code>): record who brought them. Never fails the
  // application, and a person already referred keeps their first referrer.
  const usedRef = await recordReferralFromRequest(admin, req, { email, name: name.trim(), source: "application" });

  // The members' chat card (@regenhub/shared joining.ts): the named member taps "I know them", then anyone
  // in the chat approves on the same card. Fire-and-forget: a chat outage never fails the application.
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "https://regenhub.xyz";
  // An edit of an application still waiting changes the answers, not the card or the email: one of each.
  if (existing?.status === "pending") return clearReferralCookie(NextResponse.json({ application: data }), usedRef);
  void postApplicationCard(admin, data.id, siteUrl).catch((err) => console.error("[PortalApplication] chat card failed:", err));

  // Acknowledge receipt: what happens next, and that we reply within a day. Fire-and-forget like the card.
  const ackTpl = applicationReceivedEmail({ name: name.trim(), namedMember: knownBy?.name ?? null, siteUrl });
  sendEmail({ kind: "application_received", to: email, subject: ackTpl.subject, html: ackTpl.html, text: ackTpl.text })
    .catch((err) => console.error("[PortalApplication] Ack email failed:", err));

  return clearReferralCookie(NextResponse.json({ application: data }), usedRef);
}
