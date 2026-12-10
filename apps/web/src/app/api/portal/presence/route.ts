import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { requirePortalMember } from "@/lib/onchain/portalMember";
import {
  checkIn,
  checkOut,
  hubMemberById,
  normalizeWorkingOn,
  readPresenceStrip,
  setShowOnWall,
  type PresenceWrite,
} from "@/lib/presence";

/**
 * /api/portal/presence — "In the hub today" (T-663, migration 080). A hub member only (lib/presence.ts `isHubMember`).
 *   GET    → `{ me, people }`: their own state and who's in (names, photos, page links, lines; never contact details).
 *   POST   `{ working_on? }` → check in for today with an optional line (≤160 characters).
 *          `{ show_on_hub_wall: boolean }` alone → only the wall setting; with `working_on` too, both.
 *   DELETE → check out for today.
 */

const BEFORE_080 = "Checking in starts once migration 080 runs.";

/** The signed-in hub member, or the response refusing them. */
async function hubMember(): Promise<NextResponse | { db: ReturnType<typeof createServiceClient>; memberId: number }> {
  const session = await requirePortalMember();
  if (!session) return NextResponse.json({ error: "Sign in first" }, { status: 401 });
  const db = createServiceClient();
  const member = await hubMemberById(db, session.member.id).catch((e) => {
    console.error("[presence]", e);
    return undefined;
  });
  if (member === undefined) return NextResponse.json({ error: "Couldn't check that. Try again." }, { status: 500 });
  if (!member) return NextResponse.json({ error: "Checking in is for members." }, { status: 403 });
  return { db, memberId: member.id };
}

function failed(result: Exclude<PresenceWrite, { ok: true }>) {
  return result.reason === "migration"
    ? NextResponse.json({ error: BEFORE_080 }, { status: 503 })
    : NextResponse.json({ error: "Couldn't save that. Try again." }, { status: 500 });
}

async function answer(db: ReturnType<typeof createServiceClient>, memberId: number) {
  const strip = await readPresenceStrip(db, memberId);
  return strip ? NextResponse.json(strip) : NextResponse.json({ error: BEFORE_080 }, { status: 503 });
}

export async function GET() {
  const who = await hubMember();
  if (who instanceof NextResponse) return who;
  return answer(who.db, who.memberId);
}

export async function POST(request: Request) {
  const who = await hubMember();
  if (who instanceof NextResponse) return who;
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (body !== null && (typeof body !== "object" || Array.isArray(body))) {
    return NextResponse.json({ error: "Send a JSON object." }, { status: 400 });
  }
  const fields = body ?? {};
  const wall = fields.show_on_hub_wall;
  if (wall !== undefined && typeof wall !== "boolean") {
    return NextResponse.json({ error: "show_on_hub_wall must be true or false." }, { status: 400 });
  }
  const onlyWall = wall !== undefined && !("working_on" in fields);
  const line = normalizeWorkingOn(fields.working_on);
  if (!line.ok) return NextResponse.json({ error: line.error }, { status: 400 });

  if (wall !== undefined) {
    const r = await setShowOnWall(who.db, who.memberId, wall);
    if (!r.ok) return failed(r);
  }
  if (!onlyWall) {
    const r = await checkIn(who.db, who.memberId, line.value);
    if (!r.ok) return failed(r);
  }
  return answer(who.db, who.memberId);
}

export async function DELETE() {
  const who = await hubMember();
  if (who instanceof NextResponse) return who;
  const r = await checkOut(who.db, who.memberId);
  if (!r.ok) return failed(r);
  return answer(who.db, who.memberId);
}
