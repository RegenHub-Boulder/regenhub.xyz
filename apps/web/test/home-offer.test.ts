/**
 * The home page (T-482, "what we offer now"): its nights come from the collective's Techne calendar, the way
 * /events reads it, never from Luma; the retired claims are gone; every price comes from lib/plans.ts.
 * Techne is outside this repo, so it is faked at the network edge (test/support/fakeTechne.ts).
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { fakeTechne, type FakeTechne } from "./support/fakeTechne";

// Reading Luma anywhere under the home nights fails the import, and so the test.
vi.mock("@/lib/luma", () => {
  throw new Error("the home page read Luma");
});

import HomeNights from "@/components/landing/HomeNights";
import HomeMembership from "@/components/landing/HomeMembership";
import HomeHero, { signedInVisitor, type HomeVisitor } from "@/components/landing/HomeHero";
import HomeWorkHere from "@/components/landing/HomeWorkHere";
import { DAY_PASS_PUBLIC_CENTS, MEMBERSHIP_FROM_CENTS, PLANS, formatCents } from "@/lib/plans";
import { fetchUpcomingRegenosEvents } from "@/lib/regenos/events";

const HUB = "did:plc:regenhubcollective";
const NOW = new Date("2026-11-21T17:00:00Z");
const ev = (rkey: string, name: string, startsAt: string, endsAt?: string) => ({
  uri: `at://${HUB}/community.lexicon.calendar.event/${rkey}`,
  value: { $type: "community.lexicon.calendar.event", name, startsAt, ...(endsAt ? { endsAt } : {}) },
});

// The staging stand-in's nights (scripts/staging/seed.mjs), a past one, a cancelled one and one outside a series.
const STANDIN = [
  ev("3a", "Agents Building Night", "2026-12-01T18:00:00-07:00", "2026-12-01T20:00:00-07:00"),
  ev("3b", "420 Happy Hour", "2026-12-04T16:20:00-07:00", "2026-12-04T18:20:00-07:00"),
  ev("3c", "Agents Building Night", "2026-11-03T18:00:00-07:00", "2026-11-03T20:00:00-07:00"),
  { ...ev("3d", "Civic Tech Night", "2026-12-15T18:00:00-07:00"), value: { ...ev("3d", "Civic Tech Night", "2026-12-15T18:00:00-07:00").value, status: "community.lexicon.calendar.event#cancelled" } },
  ev("3e", "Repair Café", "2026-12-06T10:00:00-07:00", "2026-12-06T13:00:00-07:00"),
];

let techne: FakeTechne;
function serve(records: Parameters<typeof fakeTechne>[0]) {
  techne = fakeTechne(records);
  vi.stubGlobal("fetch", (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (/lu\.?ma/i.test(url)) throw new Error(`the home page fetched Luma: ${url}`);
    return techne.fetch(input as string, init);
  }) as typeof fetch);
}

async function renderNights(): Promise<string> {
  return renderToStaticMarkup(await HomeNights());
}
const lines = (html: string) =>
  [...html.matchAll(/<li[^>]*data-testid="home-night"[^>]*><a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a><\/li>/g)].map((m) => ({
    href: m[1],
    text: m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
  }));

beforeEach(() => {
  process.env.REGENOS_BASE_URL = "https://techne.test";
  process.env.REGENOS_COLLECTIVE_DID = HUB;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete process.env.REGENOS_BASE_URL;
  delete process.env.REGENOS_COLLECTIVE_DID;
});

describe("the home page's nights", () => {
  it("lists the same upcoming nights /events lists, soonest first, with series and date, linked in-site", async () => {
    serve(STANDIN);
    const got = lines(await renderNights());
    expect(got.map((l) => l.text)).toEqual([
      "Tue, Dec 1, 6:00 PM Agents Building Night",
      "Fri, Dec 4, 4:20 PM 420 Happy Hour",
      "Sun, Dec 6, 10:00 AM Repair Café",
    ]);
    // /events' list reads the collective's calendar through fetchUpcomingRegenosEvents: the same nights.
    const onEvents = (await fetchUpcomingRegenosEvents(45)).map((e) => e.url);
    expect(got.map((l) => l.href)).toEqual(onEvents);
    expect(got.every((l) => l.href.startsWith(`/events/${encodeURIComponent(HUB)}/`))).toBe(true);
    expect(techne.calls.length).toBeGreaterThan(0);
  });

  it("orders by the real start time, whatever offset a listed event was written in", async () => {
    // 20:00Z is 1 PM in Denver, before a 6 PM night written as -07:00 (text order would put it second).
    serve([ev("5a", "Agents Building Night", "2026-12-01T18:00:00-07:00"), ev("5b", "Lunch talk", "2026-12-01T20:00:00Z")]);
    expect(lines(await renderNights()).map((l) => l.text)).toEqual([
      "Tue, Dec 1, 1:00 PM Lunch talk",
      "Tue, Dec 1, 6:00 PM Agents Building Night",
    ]);
    // /events reads the same order.
    expect((await fetchUpcomingRegenosEvents(45)).map((e) => e.name)).toEqual(["Lunch talk", "Agents Building Night"]);
  });

  it("shows at most five nights when the calendar is full", async () => {
    serve(Array.from({ length: 12 }, (_, i) => ev(`4${String(i).padStart(2, "0")}`, `Night ${i + 1}`, `2026-11-${22 + i}T18:00:00-07:00`)));
    const got = lines(await renderNights());
    expect(got.map((l) => l.text.replace(/^.*PM /, ""))).toEqual(["Night 1", "Night 2", "Night 3", "Night 4", "Night 5"]);
  });

  it("under posted nights, still names the four Techne Tuesdays, Studio Night the 4th and members only", async () => {
    serve(Array.from({ length: 2 }, (_, i) => ev(`5${i}0`, `Night ${i + 1}`, `2026-12-0${2 + i}T18:00:00-07:00`)));
    const html = await renderNights();
    expect(lines(html)).toHaveLength(2);
    expect(html).toContain("Civic Tech Night on the 3rd, Studio Night on the 4th (members only).");
    expect(html).not.toContain("The dates are on the events page.");
  });

  it("with nothing posted, says the Tuesday rhythm and points to /events, never 'nothing on the calendar'", async () => {
    serve([]);
    const html = await renderNights();
    expect(lines(html)).toEqual([]);
    expect(html).toContain("Techne Tuesdays: Agents Building Night on the 1st");
    expect(html).toContain('href="/events"');
    expect(html.toLowerCase()).not.toContain("nothing");
  });

  it("with Techne down, says the same and points to /events", async () => {
    serve(STANDIN);
    techne.failWith = 503;
    const html = await renderNights();
    expect(lines(html)).toEqual([]);
    expect(html).toContain("The dates are on the events page.");
  });
});

const src = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
/** The source without comments: what can reach the page. */
const code = (file: string) =>
  src(file).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\{\/\*[\s\S]*?\*\/\}/g, "").replace(/^\s*\/\/.*$/gm, "");
const HOME_FILES = [
  "app/page.tsx",
  "components/landing/RegenHubLanding.tsx",
  "components/landing/HomeNights.tsx",
  "components/landing/HomeMembership.tsx",
  "components/landing/HomeHero.tsx",
  "components/landing/HomeWorkHere.tsx",
  "components/landing/CommunityGalleryClient.tsx",
  "components/landing/HeroInterestForm.tsx",
];

describe("the home page's words", () => {
  it("makes none of the retired claims", () => {
    for (const f of HOME_FILES) {
      const text = src(f).toLowerCase();
      for (const word of ["economic democracy", "profit-sharing", "profit sharing", "equity", "scenius", "incubation", "mentorship", "ownership"]) {
        expect(text, `${f} says "${word}"`).not.toContain(word);
      }
    }
  });

  it("reads no Luma helper", () => {
    for (const f of HOME_FILES) expect(src(f), f).not.toMatch(/lib\/luma|lib\/events"|LumaEmbed|fetchUpcomingEvents/);
  });

  it("takes every price on home and /membership from lib/plans.ts: no dollar amount typed into the page", () => {
    // The site's words for search engines and AI assistants (T-663) count as pages too.
    for (const f of [...HOME_FILES, "app/membership/page.tsx", "components/membership/MemberOffer.tsx", "lib/llmsTxt.ts", "components/seo/StructuredData.tsx"]) {
      // Comments may name prices; the rendered copy may not.
      expect(code(f), f).not.toMatch(/\$\d/);
    }
  });
});

describe("the home page's membership", () => {
  const html = renderToStaticMarkup(HomeMembership());
  const text = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const plans = html.match(/<ul[^>]*data-testid="home-member-plans"[^>]*>([\s\S]*?)<\/ul>/)?.[1] ?? "";
  const steps = [...plans.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map((m) => text(m[1]));

  it("is one ladder, cheapest first: 1, 2, 5 days a month, every day, a desk of your own", () => {
    // Aaron, 11-21: the desks are membership, not a separate "come by the day" block.
    const p = (c: number) => `${formatCents(c)} a month`;
    expect(steps[3]).toMatch(/^\S+ a month Hot desk: every day/);
    expect(steps[4]).toMatch(/^\S+ a month Cold desk: a desk of your own/);
    expect(steps).toEqual([
      `${p(PLANS.member_basic.defaultMonthlyCents)} 1 day a month`,
      `${p(PLANS.member_2day.defaultMonthlyCents)} 2 days a month`,
      `${p(PLANS.member_5day.defaultMonthlyCents)} 5 days a month`,
      `${p(PLANS.hot_desk.defaultMonthlyCents)} ${PLANS.hot_desk.ladderLine}`,
      `${p(PLANS.cold_desk.defaultMonthlyCents)} ${PLANS.cold_desk.ladderLine}`,
    ]);
  });

  it("says what every plan includes once, then the free day and day pass in one line, with no desks below", () => {
    expect(html.match(/Every plan includes/g)).toHaveLength(1);
    const notReady = html.match(/<p[^>]*data-testid="home-not-ready"[^>]*>([\s\S]*?)<\/p>/);
    expect(notReady).not.toBeNull();
    expect(notReady![1]).toContain('href="/freeday"');
    expect(text(notReady![1])).toContain(formatCents(DAY_PASS_PUBLIC_CENTS));
    const after = html.slice(html.indexOf("home-not-ready"));
    expect(after.toLowerCase()).not.toContain("desk");
    expect(html).not.toContain("Or come by the day");
    // The rest of the home page sells no desk of its own.
    expect(code("components/landing/RegenHubLanding.tsx")).not.toMatch(/desk(?!top)/i);
  });
});

describe("the home page's first screen (T-538: coworking first, the strongest button leads to joining)", () => {
  const text = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const hero = (visitor: HomeVisitor) => renderToStaticMarkup(HomeHero({ visitor }));
  /** The primary button: its link's href and its words. */
  const primary = (html: string) => {
    const m = html.match(/<a([^>]*data-testid="home-primary-cta"[^>]*)>([\s\S]*?)<\/a>/);
    expect(m, "no primary CTA").not.toBeNull();
    return { href: m![1].match(/href="([^"]+)"/)?.[1], label: text(m![2]) };
  };

  it("says coworking in downtown Boulder in the heading", () => {
    expect(text(hero({ kind: "guest" }).match(/<h1[^>]*>([\s\S]*?)<\/h1>/)![1])).toBe("Coworking in downtown Boulder");
  });

  it("sends a stranger to a free day, with the schedule second", () => {
    const html = hero({ kind: "guest" });
    expect(primary(html)).toEqual({ href: "/freeday", label: "Try a free day" });
    // The schedule is the second button, after the primary one.
    const events = html.indexOf('href="/events"');
    expect(events).toBeGreaterThan(html.indexOf("home-primary-cta"));
    expect(text(html.slice(html.indexOf(">", events) + 1))).toMatch(/^See what&#x27;s on/);
  });

  it("sends someone signed in but not a member to join, and a member to the portal", () => {
    expect(primary(hero({ kind: "signed-in", name: "Ada Lovelace", hasMember: true }))).toEqual({ href: "/membership", label: "Join the hub" });
    expect(primary(hero({ kind: "signed-in", name: null, hasMember: false }))).toEqual({ href: "/membership", label: "Join the hub" });
    expect(primary(hero({ kind: "member", name: "Ada Lovelace" }))).toEqual({ href: "/portal", label: "Open your portal" });
    // No member row: no portal link, since the portal has nothing for them.
    expect(hero({ kind: "signed-in", name: null, hasMember: false })).not.toContain('href="/portal"');
  });

  it("never tells someone with a membership to join: past due, a discount, a co-op owner, a failed read", () => {
    const row = (o: Partial<{ member_type: string; is_coop_member: boolean }> = {}) =>
      ({ name: "Ada", member_type: "day_pass", disabled: false, is_coop_member: false, ...o });
    const kind = (...a: Parameters<typeof signedInVisitor>) => signedInVisitor(...a).kind;
    expect(kind(row(), [{ status: "active", monthly_cents: 3000 }])).toBe("member");
    expect(kind(row(), [{ status: "past_due", monthly_cents: 3000 }])).toBe("member");
    expect(kind(row(), [{ status: "active", monthly_cents: 1500 }])).toBe("member");
    expect(kind(row({ is_coop_member: true }), [])).toBe("member");
    expect(kind(row({ member_type: "hot_desk" }), [])).toBe("member");
    expect(kind(null, [], true)).toBe("member");
    // Joining is for a day-pass buyer with no plan, or someone signed in with no member row.
    expect(signedInVisitor(row(), [])).toEqual({ kind: "signed-in", name: "Ada", hasMember: true });
    expect(signedInVisitor(null, [])).toEqual({ kind: "signed-in", name: null, hasMember: false });
  });

  it("says where, when, what's in the space and the plans in Work here, prices from lib/plans.ts", () => {
    const t = text(renderToStaticMarkup(HomeWorkHere()));
    for (const label of ["Where", "Hours", "In the space", "Plans"]) expect(t).toContain(label);
    expect(t).toContain("1515 Walnut St");
    expect(t).toContain("8 AM to 6 PM");
    expect(t).toContain(`day pass is ${formatCents(DAY_PASS_PUBLIC_CENTS)}`);
    expect(t).toContain(`from ${formatCents(MEMBERSHIP_FROM_CENTS)} to ${formatCents(PLANS.cold_desk.defaultMonthlyCents)} a month`);
  });
});
