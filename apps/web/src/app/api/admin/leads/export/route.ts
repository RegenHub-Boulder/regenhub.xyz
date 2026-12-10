import { NextResponse } from "next/server";
import { requireApprovalsViewer } from "@/lib/admin";
import { createServiceClient } from "@/lib/supabase/admin";
import { filterFromParams, filterLeads, leadsCsv, readLeads } from "@/lib/leadOutreach";

export const dynamic = "force-dynamic";

/**
 * GET /api/admin/leads/export — People → Outreach as CSV (the page's filters), for co-op members and site admins.
 * Holds names and emails: staff and co-op only (requireApprovalsViewer). Formula-like cells are escaped (leadsCsv).
 */
export async function GET(req: Request) {
  if (!(await requireApprovalsViewer())) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const read = await readLeads(createServiceClient());
  const leads = filterLeads(read.leads, filterFromParams(new URL(req.url).searchParams));
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/Denver" });
  return new Response(leadsCsv(leads), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="regenhub-warm-leads-${day}.csv"`,
      "cache-control": "no-store",
    },
  });
}
