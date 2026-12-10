import { NextResponse } from "next/server";
import { requireApprovalsViewer } from "@/lib/admin";
import { createServiceClient } from "@/lib/supabase/admin";
import { annotateLead, claimLead, filterFromParams, filterLeads, readLeads, type LeadActor } from "@/lib/leadOutreach";

export const dynamic = "force-dynamic";

/**
 * People → Outreach (T-661): co-op members and site admins (requireApprovalsViewer), not disabled.
 * GET: the warm leads, filtered by the page's query (status, source, unclaimed, visited, q).
 * POST { email, action: "annotate", status?, location_note?, next_followup_at?, note? } or
 *      { email, action: "claim" | "unclaim" | "contacted" }: one change, signed by the caller. A site admin may let go
 *      of someone else's claim. Everything goes through lib/leadOutreach.ts, the same code as the MCP's lead tools.
 */
export async function GET(req: Request) {
  const viewer = await requireApprovalsViewer();
  if (!viewer) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const read = await readLeads(createServiceClient());
  const leads = filterLeads(read.leads, filterFromParams(new URL(req.url).searchParams));
  return NextResponse.json({ leads, ready: read.ready }, { headers: { "cache-control": "no-store" } });
}

export async function POST(req: Request) {
  const viewer = await requireApprovalsViewer();
  if (!viewer) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Send JSON." }, { status: 400 });
  const actor: LeadActor = { id: viewer.member.id, isAdmin: viewer.member.isAdmin };
  const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : undefined);
  const admin = createServiceClient();
  const r = body.action === "annotate"
    ? await annotateLead(admin, actor, body.email, {
      status: str("status"), locationNote: str("location_note"), nextFollowupAt: str("next_followup_at"), note: str("note"),
    })
    : await claimLead(admin, actor, body.email, body.action);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json({ lead: r.lead, message: r.message });
}
