/**
 * The guest Wi-Fi (T-538). This repo is public, so the network and password come only from the env
 * (GUEST_WIFI_NAME, GUEST_WIFI_PASSWORD) and are shared only with people approved or already here (Aaron, 11-30):
 * the free-day approval and morning emails (test/first-visit.test.ts drives those routes), the welcome and day-pass
 * emails, and an approved member's portal home (test/portal-admin-homes.test.ts). Here: the public pages, rendered
 * signed out with the env set, never carry them; the templates do; and nothing else in the app reads the env.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { renderToReadableStream } from "react-dom/server";

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: async () => ({ data: { user: null }, error: null }) },
    from: () => { throw new Error("a signed-out public page read the database"); },
  })),
}));
/** A database with nothing in it: every query answers no rows. */
const empty = (): unknown => new Proxy(() => {}, {
  get: (_t, k) => (k === "then" ? (ok: (v: unknown) => void) => ok({ data: null, error: null, count: 0 }) : empty()),
  apply: () => empty(),
});
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn(() => empty()) }));
// Next's image needs the build's asset sizes; a plain <img> is the same markup for this check.
vi.mock("next/image", async () => {
  const { createElement } = await import("react");
  return { default: (p: { alt?: string }) => createElement("img", { alt: p.alt }) };
});
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, getAll: () => [] }), headers: async () => new Headers() }));
vi.mock("next/navigation", async (orig) => ({
  ...(await orig<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh() {}, replace() {}, push() {} }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
}));

import HomePage from "@/app/page";
import MembershipPage from "@/app/membership/page";
import EventsPage from "@/app/events/page";
import FreeDayPage from "@/app/freeday/page";
import { mayShowGuestWifi } from "@/lib/portalHome";
import { dayPassReceiptEmail, freeDayApprovedEmail, freeDayMorningEmail, welcomeNewMemberEmail } from "@/lib/email";

const SECRET = /test-net|test-pass/;

const html = async (el: unknown) => {
  const stream = await renderToReadableStream(el as never);
  await stream.allReady;
  return new Response(stream).text();
};

beforeEach(() => {
  vi.stubEnv("GUEST_WIFI_NAME", "test-net");
  vi.stubEnv("GUEST_WIFI_PASSWORD", "test-pass");
  vi.stubEnv("REGENOS_BASE_URL", "");
  vi.stubEnv("TECHNE_SIGNIN_ENABLED", "");
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("public pages, signed out, with the Wi-Fi set", () => {
  it.each([
    ["/", () => HomePage()],
    ["/membership", () => MembershipPage({ searchParams: Promise.resolve({}) } as never)],
    ["/events", () => EventsPage()],
    ["/freeday", () => FreeDayPage({ searchParams: Promise.resolve({}) } as never)],
  ])("%s never shows it", async (path, page) => {
    const h = await html(await page());
    expect(h.length, `${path} rendered`).toBeGreaterThan(1000);
    expect(h).not.toMatch(SECRET);
  });
});

describe("the emails for people approved or here", () => {
  it("the free-day approval and morning emails carry it in both parts", () => {
    for (const t of [
      freeDayApprovedEmail({ name: "Sam Visitor", siteUrl: "https://x.test" }),
      freeDayMorningEmail({ name: "Sam Visitor", siteUrl: "https://x.test" }),
    ]) {
      expect(t.html).toContain("<strong>Wi-Fi:</strong> test-net, password <strong>test-pass</strong>");
      expect(t.text).toContain("Wi-Fi: test-net, password test-pass");
    }
  });

  it("the membership welcome and the day-pass receipt carry it", () => {
    const welcome = welcomeNewMemberEmail({ name: "Ana", planLabel: "Hot Desk", monthlyDollars: 250, isDeskTier: true, siteUrl: "https://x.test" });
    const receipt = dayPassReceiptEmail({ name: "Ana", quantity: 1, amountDollars: 30, newBalance: 1, siteUrl: "https://x.test" });
    for (const t of [welcome, receipt]) {
      expect(t.html).toMatch(/Wi-Fi:<\/strong> test-net, password <strong>test-pass|Wi-Fi: test-net, password <strong>test-pass/);
      expect(t.text).toContain("Wi-Fi: test-net, password test-pass");
    }
  });

  it("a value with markup is escaped in the HTML", () => {
    vi.stubEnv("GUEST_WIFI_NAME", "<b>net</b>");
    expect(freeDayApprovedEmail({ name: "Sam", siteUrl: "https://x.test" }).html).toContain("&lt;b&gt;net&lt;/b&gt;");
  });

  it("with either value unset, every email leaves it out", () => {
    vi.stubEnv("GUEST_WIFI_PASSWORD", "");
    const all = [
      freeDayApprovedEmail({ name: "Sam", siteUrl: "https://x.test" }),
      freeDayMorningEmail({ name: "Sam", siteUrl: "https://x.test" }),
      welcomeNewMemberEmail({ name: "Ana", planLabel: "Hot Desk", monthlyDollars: 250, isDeskTier: true, siteUrl: "https://x.test" }),
      dayPassReceiptEmail({ name: "Ana", quantity: 1, amountDollars: 30, newBalance: 1, siteUrl: "https://x.test" }),
    ];
    for (const t of all) expect(`${t.html}${t.text}`).not.toMatch(/Wi-Fi|test-net/);
  });
});

describe("who the portal shows it to", () => {
  const dayPass = { approved: false, member_type: "day_pass", disabled: false };
  const code = { code: "000000", expires_at: "2099-01-01T00:00:00Z" } as never;
  it("an approved free day not yet used, or a live code; a free day used months ago doesn't count", () => {
    expect(mayShowGuestWifi(dayPass, { status: "reserved" }, null)).toBe(true);
    expect(mayShowGuestWifi(dayPass, { status: "activated" }, null)).toBe(false);
    expect(mayShowGuestWifi(dayPass, { status: "activated" }, code)).toBe(true);
    expect(mayShowGuestWifi(dayPass, null, null)).toBe(false);
    expect(mayShowGuestWifi({ ...dayPass, approved: true }, null, null)).toBe(true);
    expect(mayShowGuestWifi({ ...dayPass, member_type: "hot_desk", disabled: true }, null, code)).toBe(false);
    expect(mayShowGuestWifi(null, { status: "reserved" }, code)).toBe(false);
  });
});

describe("who reads the env", () => {
  it("only the emails and the portal home's loader: no page, route or client component, in the app, bot or shared code", () => {
    const repo = join(__dirname, "..", "..", "..");
    const files: string[] = [];
    const walk = (d: string) => readdirSync(d).forEach((f) => {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(f) && !/\.test\./.test(f)) files.push(p);
    });
    for (const d of ["apps/web/src", "apps/bot/src", "packages/shared/src"]) walk(join(repo, d));
    const readers = files.filter((p) => /guestWifi\(|wifiLines\(|arrivalSection\(|GUEST_WIFI_/.test(readFileSync(p, "utf8")))
      .map((p) => relative(repo, p)).sort();
    // firstVisitWords.ts defines them; freeDayEmails.ts uses arrivalSection only in the approval and morning emails.
    expect(readers).toEqual([
      "apps/web/src/lib/email.ts",
      "apps/web/src/lib/portalHome.ts",
      "packages/shared/src/firstVisitWords.ts",
      "packages/shared/src/freeDayEmails.ts",
    ]);
    const emails = readFileSync(join(repo, "packages/shared/src/freeDayEmails.ts"), "utf8");
    expect(emails.match(/arrivalSection\(/g)).toHaveLength(2);
  });
});
