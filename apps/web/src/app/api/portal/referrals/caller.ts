import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { markerFor } from "@/lib/memberMarksData";
import type { Marker } from "@/lib/memberMarks";

type Caller =
  | { ok: true; admin: ReturnType<typeof createServiceClient>; marker: Marker; body: Record<string, unknown> }
  | { ok: false; response: NextResponse };

/**
 * Who may use the referral routes: a member in standing or a co-op member, not disabled (the same people who mark on
 * "Who we'd like here", lib/memberMarksData.ts markerFor), for their own rows only. JSON only, so a cross-site form
 * can't post here.
 */
export async function referralCaller(request: Request): Promise<Caller> {
  const fail = (error: string, status: number): Caller => ({ ok: false, response: NextResponse.json({ error }, { status }) });
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) return fail("Expected JSON", 415);
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return fail("Sign in first.", 401);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail("Expected a JSON object", 400);
  try {
    const admin = createServiceClient();
    const marker = await markerFor(admin, user.id);
    if (!marker) return fail("Referrals are for members.", 403);
    return { ok: true, admin, marker, body: body as Record<string, unknown> };
  } catch (err) {
    console.error("[referrals] member read failed:", err);
    return fail("Couldn't read your membership just now. Try again in a minute.", 500);
  }
}
