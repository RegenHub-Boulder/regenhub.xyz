import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { createClient } from "@/lib/supabase/server";
import { safeNextPath } from "@/lib/safeNext";
import { endWebSession } from "@/lib/techne/webSession";
import { techneOAuth } from "@/lib/techne/oauth/client";
import { sameSiteForm } from "@/lib/techne/guard";
import { VIEW_AS_COOKIE } from "@/lib/viewAs";

/**
 * Sign-out ends every session this origin can hold: the portal (Supabase) session, and the Techne sign-in this
 * server holds for the browser (lib/techne/webSession.ts). Every "Sign out" button is a plain form posting here
 * (no script needed). The browser's Techne cookie and its row go first, whatever the PDS does, so nothing can sign
 * back in; then the OAuth session is revoked at the PDS (at most 3 s) and forgotten, unless another browser is
 * still signed in as that account. Back to `next` (the RSVP panel's page) or /auth/login.
 */
export async function POST(request: Request) {
  if (sameSiteForm(request)) redirect("/auth/login");
  const form = await request.formData().catch(() => null);
  const next = safeNextPath(typeof form?.get("next") === "string" ? (form.get("next") as string) : null);

  const ended = await endWebSession().catch((err) => {
    console.warn("[techne] ending the web session failed:", err);
    return null;
  });
  const oauth = techneOAuth();
  if (ended && !ended.othersLeft && oauth) {
    await oauth.then((o) => o.revoke(ended.did)).catch((err) => console.warn("[techne] revoke on sign-out failed:", err));
  }

  const supabase = await createClient();
  await supabase.auth.signOut();

  const cookieStore = await cookies();
  // An admin's portal preview (lib/viewAs.ts) ends with the session, so the next person here isn't left read-only.
  cookieStore.delete({ name: VIEW_AS_COOKIE, path: "/" });

  redirect(next ?? "/auth/login");
}
