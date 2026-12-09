import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { REFERRAL_COOKIE, REFERRAL_COOKIE_MAX_AGE, normalizeCode, referralCookieRaw, safeReferralTarget } from "@/lib/referrals";
import { readReferralCookie, referralCookieValue } from "@/lib/referralsData";

export const dynamic = "force-dynamic";

/**
 * GET /r/<code>[?to=/membership]: a member's referral link (T-662, migration 079). A code that belongs to a member who
 * isn't disabled is kept in the first-party cookie `rh_ref` (HttpOnly, SameSite=Lax, 30 days; the code and the visit
 * time, signed); the free-day and
 * application routes read it when they save, and record who brought this person (first referrer wins).
 *
 * The redirect is a relative Location to one of four fixed paths (lib/referrals.ts REFERRAL_TARGETS), compared as a
 * whole string, so `to` can't send anyone off the site. An unknown code still lands on the page, with no cookie.
 */
export async function GET(request: Request, ctx: { params: Promise<{ code: string }> }) {
  const url = new URL(request.url);
  const target = safeReferralTarget(url.searchParams.get("to"));
  const response = new NextResponse(null, { status: 307, headers: { Location: target, "Cache-Control": "no-store" } });

  const code = normalizeCode(decodeURIComponentSafe((await ctx.params).code));
  if (!code) return response;
  try {
    const { data, error } = await createServiceClient().from("member_referral_codes")
      .select("code, members(disabled)").eq("code", code).maybeSingle();
    if (error) throw error;
    const row = data as { code: string; members: { disabled: boolean | null } | null } | null;
    if (!row || !row.members || row.members.disabled) return response;
  } catch (err) {
    // A failed read (or migration 079 not run yet) only costs the attribution, never the visit.
    console.error("[referrals] code lookup failed:", err);
    return response;
  }
  // Clicking the same link again keeps the first visit: who we knew is measured from when they first came.
  // The cookie lives as long as that first visit counts (readReferralCookie refuses an older one).
  const earlier = readReferralCookie(referralCookieRaw(request.headers.get("cookie")));
  const left = earlier?.code === code ? REFERRAL_COOKIE_MAX_AGE - Math.floor((Date.now() - earlier.visitedAt.getTime()) / 1000) : 0;
  const visitedAt = left > 0 ? earlier!.visitedAt : new Date();
  const maxAge = left > 0 ? left : REFERRAL_COOKIE_MAX_AGE;
  response.cookies.set(REFERRAL_COOKIE, referralCookieValue(code, visitedAt), {
    httpOnly: true,
    sameSite: "lax",
    secure: url.protocol === "https:" || process.env.NODE_ENV === "production",
    path: "/",
    maxAge,
  });
  return response;
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return "";
  }
}
