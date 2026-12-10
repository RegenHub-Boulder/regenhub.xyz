import { NextResponse } from "next/server";
import { requireApprovalsViewer } from "@/lib/admin";
import { createServiceClient } from "@/lib/supabase/admin";
import { parseActionMark } from "@/lib/scoreboardActions";
import { recordActionMark } from "@/lib/scoreboardData";

/**
 * POST /api/admin/scoreboard/actions { id, fingerprint, state: "done" | "not_now" | "not_relevant" | "open", reason? }
 *
 * Marks a recommended action on /admin (Today). A site admin or a co-op member (T-687), not disabled. One
 * admin_actions row per mark; the latest per action wins. The fingerprint is the facts the marker saw: when the facts
 * change the action comes back on its own. Not relevant needs a reason (3–400 characters), kept in the row's payload;
 * Done and Not now may carry one. The MCP's mark_recommended_action runs the same check and write.
 */
export async function POST(req: Request) {
  const caller = await requireApprovalsViewer();
  if (!caller) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const parsed = parseActionMark(await req.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  const result = await recordActionMark(createServiceClient(), caller.member.id, parsed.mark);
  if (!result.ok) return NextResponse.json({ error: "Couldn't save that; try again." }, { status: 500 });
  return NextResponse.json({ ok: true });
}
