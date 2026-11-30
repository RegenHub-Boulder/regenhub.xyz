/**
 * The person's Techne session for a server route: this browser's sign-in (webSession) and the OAuth session the
 * server holds for that DID. When the OAuth session can't be used any more (revoked, refresh refused), the
 * browser's sign-in ends too, so the page shows "Sign in with Techne" again instead of failing every call. When
 * the account's identity can't back the session (oauth/client.ts `IdentityRefused`), the browser's sign-in ends and
 * it throws TechneSignInAgain, so the person is told to sign in again rather than to wait. When Techne just can't be
 * reached, it throws TechneUnreachable and the sign-in stays.
 */

import { NextResponse } from "next/server";
import type { createServiceClient } from "@/lib/supabase/admin";
import type { Session } from "./call";
import { IdentityRefused, techneOAuth } from "./oauth/client";
import { currentTechne, endWebSession, type TechneVisitor } from "./webSession";

export class TechneUnreachable extends Error {}
export class TechneSignInAgain extends Error {}

/** What a person is told when TechneSignInAgain: the RSVP panel shows it under its sign-in button. */
export const SIGN_IN_AGAIN = "Your Techne sign-in needs renewing. Sign in with Techne again.";

/** The one answer for TechneUnreachable. */
export function unreachableResponse(): NextResponse {
  return NextResponse.json(
    { ok: false, error: "Couldn't reach Techne just now. Try again in a moment." },
    { status: 503, headers: { "cache-control": "no-store" } },
  );
}

/** The answer for either of techneSession's throws (null for anything else, which the route rethrows). */
export function techneTroubleResponse(err: unknown): NextResponse | null {
  if (err instanceof TechneUnreachable) return unreachableResponse();
  if (err instanceof TechneSignInAgain) {
    return NextResponse.json(
      { ok: false, signedIn: false, signInAgain: true, error: SIGN_IN_AGAIN },
      { status: 401, headers: { "cache-control": "no-store" } },
    );
  }
  return null;
}

type Admin = ReturnType<typeof createServiceClient>;

export async function techneSession(admin: Admin): Promise<{ who: TechneVisitor; session: Session } | null> {
  const oauth = techneOAuth();
  if (!oauth) return null;
  const who = await currentTechne(admin);
  if (!who) return null;
  const session = await (await oauth).restore(who.did).catch(async (err: unknown) => {
    // Usually Techne not answering; the original is logged so a local fault (the session store) shows as one.
    const e = err as { name?: string; message?: string; cause?: { message?: string } } | null;
    console.error(
      `[techne] restoring the session failed: ${e?.name ?? typeof err}: ${e?.message ?? String(err)}${e?.cause?.message ? ` (cause: ${e.cause.message})` : ""}`,
    );
    if (err instanceof IdentityRefused) {
      // This browser's sign-in ends, so the page offers sign-in again. The grant stays on purpose: revoking needs
      // the same identity read that just failed, and a new sign-in replaces it (or the daily prune drops it).
      await endWebSession(admin).catch(() => null);
      throw new TechneSignInAgain(err.message);
    }
    throw new TechneUnreachable(err instanceof Error ? err.message : "Techne didn't answer");
  });
  if (!session) {
    await endWebSession(admin).catch(() => null);
    return null;
  }
  return { who, session };
}

/**
 * The PDS stopped taking this session's token: end this browser's Techne sign-in and forget the grant unless another
 * browser still uses it. The portal session stays (it isn't a sign-out, and the next Techne sign-in renews both).
 */
export async function endLapsedSession(admin: Admin, did: string): Promise<void> {
  const ended = await endWebSession(admin).catch(() => null);
  if (!ended || ended.did !== did || ended.othersLeft) return;
  const oauth = techneOAuth();
  if (oauth) await (await oauth).revoke(did).catch(() => {});
}
