import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { cleanNote } from "@/lib/memberMarks";
import { markPerson, markerFor, unmarkPerson } from "@/lib/memberMarksData";

/**
 * POST   /api/portal/people/marks { ref, note? }  "I'd like them here" (or change the note)
 * DELETE /api/portal/people/marks { ref }         take it back
 *
 * Only a member in standing or a co-op member (lib/memberMarksData.ts `markerFor`), only for themselves. `ref` is the
 * page's name for a person (never their email); the server finds the person again and refuses anyone no longer on the
 * list. JSON only, so a cross-site form can't post here.
 */
async function handle(request: Request, take: "mark" | "unmark") {
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) {
    return NextResponse.json({ error: "Expected JSON" }, { status: 415 });
  }
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  const body = (await request.json().catch(() => null)) as { ref?: unknown; note?: unknown } | null;
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Expected a JSON object" }, { status: 400 });
  try {
    const admin = createServiceClient();
    const marker = await markerFor(admin, user.id);
    if (!marker) return NextResponse.json({ error: "Only members can mark people." }, { status: 403 });
    const result = take === "mark"
      ? await markPerson(admin, marker, body.ref, cleanNote(body.note))
      : await unmarkPerson(admin, marker, body.ref);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json({ ok: true, posted: result.posted });
  } catch (err) {
    console.error(`[member marks] ${take} failed:`, err);
    return NextResponse.json({ error: "Couldn't save that just now. Try again in a minute." }, { status: 500 });
  }
}

export const POST = (request: Request) => handle(request, "mark");
export const DELETE = (request: Request) => handle(request, "unmark");
