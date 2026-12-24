/** The key behind the referral cookie: its own secret, with the service-role key still accepted. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readReferralCookie, referralCookieValue } from "./referralsData";

const env = (own: string, service: string) => { vi.stubEnv("REFERRAL_COOKIE_SECRET", own); vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", service); };
beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it("signs with REFERRAL_COOKIE_SECRET, so a new service-role key doesn't void cookies", () => {
  env("own-secret", "service-1");
  const cookie = referralCookieValue("ana");
  env("own-secret", "service-2");
  expect(readReferralCookie(cookie)?.code).toBe("ana");
  env("other-secret", "service-1");
  expect(readReferralCookie(cookie)).toBeNull();
});

it("a cookie signed before the secret was set still counts", () => {
  env("", "service-1");
  const cookie = referralCookieValue("ana");
  env("own-secret", "service-1");
  expect(readReferralCookie(cookie)?.code).toBe("ana");
});

it("with neither set it still works in this process, but not with a key anyone could guess", () => {
  env("own-secret", "service-1");
  const real = referralCookieValue("ana");
  env("", "");
  expect(readReferralCookie(referralCookieValue("ana"))?.code).toBe("ana");
  expect(readReferralCookie(real)).toBeNull();
  const now = new Date();
  const mine = referralCookieValue("ana", now);
  for (const guess of ["", "undefined", "dev"]) { env(guess || " ", ""); expect(referralCookieValue("ana", now)).not.toBe(mine); }
});
