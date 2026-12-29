import { NextResponse } from "next/server";
import { LockWriterBusyError } from "@regenhub/shared";
import { requireAdminMember } from "@/lib/admin";
import { createServiceClient } from "@/lib/supabase/admin";
import { WaiveInvoiceError, openCardInvoices, parseWaiveRequest, waiveInvoice } from "@/lib/invoiceWaive";

/**
 * "Waive…" on the member page's Billing card (T-1513, lib/invoiceWaive.ts): forgive one open invoice without ending
 * the membership.
 *
 * GET  → { invoices: OpenCardInvoice[] }: the member's open card invoices, read from Stripe (USDC invoices come with
 *        the page).
 * POST { rail: "stripe" | "onchain", invoice_id, reason } → 200 { outcome: "voided" | "already_void", … }
 *        400 bad input · 404 not this member's invoice · 409 a payment on its way, a cancel running, or not open ·
 *        503 another door-code change is running (nothing changed; try again).
 *
 * A site admin (requireAdminMember). Audited invoice_waived (USDC: by migration 085's function, in its transaction).
 */
async function memberIdOf(ctx: { params: Promise<{ id: string }> }) {
  const id = Number((await ctx.params).id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireAdminMember();
  if (!auth) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const memberId = await memberIdOf(ctx);
  if (memberId == null) return NextResponse.json({ error: "Invalid member id" }, { status: 400 });
  try {
    return NextResponse.json({ invoices: await openCardInvoices(createServiceClient(), memberId) });
  } catch (err) {
    console.error("[WaiveInvoice] open card invoices:", err);
    return NextResponse.json({ error: "Couldn't read open card invoices from Stripe" }, { status: 502 });
  }
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireAdminMember();
  if (!auth) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const memberId = await memberIdOf(ctx);
  if (memberId == null) return NextResponse.json({ error: "Invalid member id" }, { status: 400 });
  const parsed = parseWaiveRequest(await req.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  try {
    const result = await waiveInvoice(createServiceClient(), {
      memberId, rail: parsed.rail, invoiceId: parsed.invoiceId, actor: auth.member.id, reason: parsed.reason,
    });
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof WaiveInvoiceError) return NextResponse.json({ error: err.message }, { status: err.status });
    if (err instanceof LockWriterBusyError) return NextResponse.json({ error: err.message }, { status: 503 });
    console.error("[WaiveInvoice] failed:", err);
    return NextResponse.json({ error: "Could not waive the invoice" }, { status: 500 });
  }
}
