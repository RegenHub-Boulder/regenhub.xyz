import { NextResponse } from "next/server";
import { requireAdminMember } from "@/lib/admin";
import { createServiceClient } from "@/lib/supabase/admin";
import { ReferralsNotReady, attributeByHand, ledgerCsv, readLedger } from "@/lib/referralsData";

/**
 * The referrals ledger (T-662, migration 079), site admins only.
 * GET  → the full attribution table as CSV (formula-escaped), with each referral's 20% × 12-month credit. Read-only
 *        accounting: nothing here touches Stripe; an admin applies credits by hand.
 * POST { referrer_member_id, email, name?, notes?, reassign? } → record a referral by hand (someone brought in person).
 *        A person already referred keeps their referrer unless `reassign: true` (audited).
 */
export async function GET() {
  const guard = await requireAdminMember();
  if (!guard) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    const { rows } = await readLedger(createServiceClient());
    const day = new Date().toISOString().slice(0, 10);
    return new NextResponse(ledgerCsv(rows), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="regenhub-referrals-${day}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    if (err instanceof ReferralsNotReady) return NextResponse.json({ error: err.message }, { status: 503 });
    console.error("[admin referrals] CSV failed:", err);
    return NextResponse.json({ error: "Couldn't read referrals." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const guard = await requireAdminMember();
  if (!guard) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) {
    return NextResponse.json({ error: "Expected JSON" }, { status: 415 });
  }
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Expected a JSON object" }, { status: 400 });
  }
  try {
    const result = await attributeByHand(createServiceClient(), guard.member.id, body as Record<string, unknown>);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json({ ok: true, id: result.id, reassigned: result.reassigned });
  } catch (err) {
    if (err instanceof ReferralsNotReady) return NextResponse.json({ error: err.message }, { status: 503 });
    console.error("[admin referrals] attribution failed:", err);
    return NextResponse.json({ error: "Couldn't save that just now." }, { status: 500 });
  }
}
