/**
 * Site visits on the scoreboard (T-497). The parse and the counts (pure), then the real page, the real MCP tool and
 * the month-table CSV against a real Postgres (PGlite), with only Cloudflare's GraphQL endpoint faked: a response in
 * the shape Cloudflare answers with (no token here to record a live one).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToReadableStream } from "react-dom/server";
import { makePgDb, type PgDb } from "./pgDb";
import {
  SiteVisitsError, chunkRange, monthVisits, oldestKept, parseDays, parseReach, visitFunnelLine, wantedRange, weeklyVisits, type SiteDay,
} from "@/lib/siteVisits";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));

import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import ScoreboardPage from "@/app/admin/(staff)/scoreboard/page";
import { scoreboardSummaryHandler } from "@/lib/mcp/scoreboardTools";
import { readMonthTable } from "@/lib/scoreboardData";
import { monthCsv } from "@/lib/scoreboardMonths";
import { clearSiteVisitsCache } from "@/lib/siteVisitsData";

/** Cloudflare's answer to the days query, as its GraphQL API shapes it. */
const RECORDED = {
  data: {
    viewer: {
      zones: [{
        httpRequests1dGroups: [
          { dimensions: { date: "2026-11-30" }, sum: { requests: 5120, pageViews: 301 }, uniq: { uniques: 88 } },
          { dimensions: { date: "2026-11-29" }, sum: { requests: 4100, pageViews: 250 }, uniq: { uniques: 70 } },
          { dimensions: { date: "2026-12-01" }, sum: { requests: 900, pageViews: 40 }, uniq: { uniques: 12 } },
        ],
      }],
    },
  },
  errors: null,
};

describe("the parse", () => {
  it("reads Cloudflare's days, oldest first", () => {
    expect(parseDays(RECORDED)).toEqual([
      { date: "2026-11-29", visits: 70, pageViews: 250 },
      { date: "2026-11-30", visits: 88, pageViews: 301 },
      { date: "2026-12-01", visits: 12, pageViews: 40 },
    ]);
  });

  it("throws on Cloudflare's errors, an unknown zone and a day missing its numbers", () => {
    expect(() => parseDays({ data: null, errors: [{ message: "zone '123' does not have access to the path" }] }))
      .toThrow(/does not have access to the path/);
    expect(() => parseDays({ data: { viewer: { zones: [] } }, errors: null })).toThrow(/no zone/);
    expect(() => parseDays({ data: { viewer: { zones: [{ httpRequests1dGroups: [{ dimensions: { date: "2026-11-30" }, sum: {} }] }] } } }))
      .toThrow(SiteVisitsError);
    expect(() => parseDays("nope")).toThrow(SiteVisitsError);
  });

  it("reads how far back the plan keeps days", () => {
    const zone = (s: unknown) => ({ data: { viewer: { zones: [{ settings: { httpRequests1dGroups: s } }] } } });
    expect(parseReach(zone({ enabled: true, notOlderThan: 31_536_000, maxDuration: 2_678_400 })))
      .toEqual({ enabled: true, notOlderThan: 31_536_000, maxDuration: 2_678_400 });
    expect(parseReach(zone({ enabled: false, notOlderThan: 0 }))).toEqual({ enabled: false, notOlderThan: null, maxDuration: null });
    expect(chunkRange("2026-10-12", "2026-12-01", 31)).toEqual([
      { since: "2026-10-12", until: "2026-11-11" }, { since: "2026-11-12", until: "2026-12-01" },
    ]);
    expect(oldestKept(new Date("2026-12-01T15:00:00Z"), 30 * 86_400)).toBe("2026-11-02");
  });
});

describe("the counts", () => {
  const today = "2026-12-01"; // a Tuesday
  const days: SiteDay[] = [];
  for (let d = Date.parse("2026-10-01T00:00:00Z"); d <= Date.parse(`${today}T00:00:00Z`); d += 86_400_000) {
    days.push({ date: new Date(d).toISOString().slice(0, 10), visits: 10, pageViews: 30 });
  }

  it("asks for 8 weeks or last month, whichever reaches further back", () => {
    expect(wantedRange(today)).toEqual({ since: "2026-10-12", until: today });
    expect(wantedRange("2026-12-31")).toEqual({ since: "2026-11-01", until: "2026-12-31" });
  });

  it("adds days up into Monday weeks, this one so far, and marks weeks before what Cloudflare keeps", () => {
    const weeks = weeklyVisits(days, today, null);
    expect(weeks.map((w) => w.key)).toEqual([
      "2026-10-12", "2026-10-19", "2026-10-26", "2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23", "2026-11-30",
    ]);
    expect(weeks[0]).toEqual({ key: "2026-10-12", visits: 70, pageViews: 210, soFar: false });
    expect(weeks[7]).toEqual({ key: "2026-11-30", visits: 20, pageViews: 60, soFar: true });
    const kept = weeklyVisits(days, today, "2026-10-25");
    expect(kept.slice(0, 3).map((w) => w.visits)).toEqual([null, null, 70]);
  });

  it("this month so far against last month whole", () => {
    expect(monthVisits(days, today, null)).toEqual({
      thisMonth: { key: "2026-12", visits: 10, pageViews: 30, soFar: true },
      lastMonth: { key: "2026-11", visits: 300, pageViews: 900, soFar: false },
    });
    expect(monthVisits(days, today, "2026-11-05").lastMonth.visits).toBeNull();
  });

  it("keys the months by the scoreboard's Denver month, still November early on Dec 1 UTC", () => {
    const m = monthVisits(days, today, null, "2026-11");
    expect(m.thisMonth).toMatchObject({ key: "2026-11", soFar: true });
    expect(m.lastMonth).toMatchObject({ key: "2026-10", visits: 310, soFar: false });
    expect(wantedRange(today, "2026-11").since).toBe("2026-10-01");
  });

  it("the funnel line: visits → free days → members, leaving out what isn't known", () => {
    expect(visitFunnelLine({ month: "2026-11", soFar: false, visits: 1240, freeDays: 12, members: 1 }))
      .toBe("November: 1,240 site visits → 12 free days approved → 1 new member.");
    expect(visitFunnelLine({ month: "2026-12", soFar: true, visits: null, freeDays: 1, members: 0 }))
      .toBe("December so far: 1 free day approved → 0 new members.");
    expect(visitFunnelLine({ month: "2026-12", soFar: true, visits: null, freeDays: null, members: null })).toBeNull();
  });
});

// ── The page, the MCP and the CSV ────────────────────────────────────────────

const ADMIN = "00000000-0000-4000-8000-00000000000a";
const TOKEN = "cf-test-token-not-real";
let db: PgDb;
let cloudflare: (body: { query: string; variables: Record<string, string> }) => Response;
let calls: { auth: string | null; body: { query: string; variables: Record<string, string> } }[];

/** A day's answer per date asked: 10 visits and 30 page views a day. */
const everyDay = (body: { query: string; variables: Record<string, string> }) => {
  if (body.query.includes("settings")) {
    return Response.json({ data: { viewer: { zones: [{ settings: { httpRequests1dGroups: { enabled: true, notOlderThan: 31_536_000, maxDuration: 31 * 86_400 } } }] } }, errors: null });
  }
  const rows = [];
  for (let d = Date.parse(`${body.variables.since}T00:00:00Z`); d <= Date.parse(`${body.variables.until}T00:00:00Z`); d += 86_400_000) {
    rows.push({ dimensions: { date: new Date(d).toISOString().slice(0, 10) }, sum: { requests: 100, pageViews: 30 }, uniq: { uniques: 10 } });
  }
  return Response.json({ data: { viewer: { zones: [{ httpRequests1dGroups: rows }] } }, errors: null });
};

beforeEach(async () => {
  vi.clearAllMocks();
  clearSiteVisitsCache();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("REGENOS_BASE_URL", "");
  vi.stubEnv("TECHNE_SIGNIN_ENABLED", "");
  vi.stubEnv("CF_ANALYTICS_TOKEN", TOKEN);
  vi.stubEnv("CF_ZONE_ID", "zone-test");
  calls = [];
  cloudflare = everyDay;
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
    if (String(url) !== "https://api.cloudflare.com/client/v4/graphql") return new Response("{}", { status: 404 });
    const body = JSON.parse(String(init?.body));
    calls.push({ auth: new Headers(init?.headers).get("authorization"), body });
    return cloudflare(body);
  }));
  db = await makePgDb();
  await db.exec(`
    insert into auth.users (id, email) values ('${ADMIN}', 'robin@example.test');
    insert into members (id, name, email, member_type, is_admin, is_ops_admin, supabase_user_id) values
      (1, 'Robin Sample', 'robin@example.test', 'cold_desk', true, true, '${ADMIN}');`);
  vi.mocked(createServiceClient).mockReturnValue(db as never);
  vi.mocked(createClient).mockResolvedValue({
    from: db.from,
    auth: { getUser: async () => ({ data: { user: { id: ADMIN, email: "robin@example.test" } } }) },
  } as never);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await db.close();
});

const html = async () => {
  const stream = await renderToReadableStream((await ScoreboardPage()) as never);
  await stream.allReady;
  return new Response(stream).text();
};
const text = (h: string) => h.replace(/<!-- -->/g, "").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
const mcp = async () => (await scoreboardSummaryHandler(db as never, {
  token: "t", clientId: "c", scopes: ["read"], extra: { memberId: 1, email: "robin@example.test", isAdmin: true, isOpsAdmin: true },
})).content.map((c) => c.text).join("\n");

describe("site visits on the scoreboard", () => {
  it("shows 8 weeks and this month vs last, beside the funnel, and reads Cloudflare once an hour", async () => {
    const t = text(await html());
    expect(t).toContain("Site visits");
    expect(t).toMatch(/Week of .*This week Visits 70 70 70 70 70 70 70 \d+ Page views 210 210/);
    const lastMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 0));
    const lastName = lastMonth.toLocaleDateString("en-US", { month: "long", timeZone: "UTC" });
    expect(t).toContain(`${lastName}: ${(lastMonth.getUTCDate() * 10).toLocaleString("en-US")} visits · ${(lastMonth.getUTCDate() * 30).toLocaleString("en-US")} page views`);
    // Beside the free-day funnel in "What it takes".
    expect(t).toMatch(new RegExp(`${lastName}: [\\d,]+ site visits → \\d+ free days? approved → \\d+ new members?\\.`));
    expect(t).not.toContain("not tracked yet");
    // Server-side with the token; never on the page.
    // The settings, then the ~7 weeks of days in two queries of at most 31 days (the plan's maxDuration).
    expect(calls.length).toBe(3);
    expect(calls.every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(calls[1].body.variables.zoneTag).toBe("zone-test");
    const plus31 = new Date(Date.parse(`${calls[1].body.variables.since}T00:00:00Z`) + 31 * 86_400_000).toISOString().slice(0, 10);
    expect(calls[2].body.variables.since).toBe(plus31);
    expect(t).not.toContain(TOKEN);

    const summary = await mcp();
    expect(summary).toMatch(/### Site visits/);
    expect(summary).toMatch(/\| week of \| visits \| page views \|/);
    expect(summary).toMatch(new RegExp(`${lastName}: [\\d,]+ site visits → `));
    expect(summary).not.toContain(TOKEN);
    const csv = monthCsv(await readMonthTable(db as never));
    expect(csv).toMatch(/Site visits \(Cloudflare/);
    expect(calls.length).toBe(3); // cached: the MCP and the CSV didn't ask again
  });

  it("reads again when Denver's month turns, mid UTC day", async () => {
    const { readSiteVisits } = await import("@/lib/siteVisitsData");
    const before = await readSiteVisits(new Date("2026-12-01T06:40:00Z")); // Nov 30 in Denver
    expect(before !== "failed" && before?.thisMonth.key).toBe("2026-11");
    expect(await readSiteVisits(new Date("2026-12-01T06:50:00Z"))).toBe(before); // same day and month: cached
    const after = await readSiteVisits(new Date("2026-12-01T07:10:00Z")); // Dec 1 in Denver
    expect(after !== "failed" && after?.thisMonth.key).toBe("2026-12");
  });

  it("the admin home (no leaks) never waits on Cloudflare", async () => {
    const { readScoreboard } = await import("@/lib/scoreboardData");
    const s = await readScoreboard(db as never);
    expect(s.siteVisits).toBeNull();
    expect(calls).toEqual([]);
  });

  it("says it couldn't read visits when Cloudflare fails, and the rest of the page stands", async () => {
    cloudflare = () => Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 403 });
    const t = text(await html());
    expect(t).toContain("Couldn't read visits from Cloudflare.");
    expect(t).toContain("What it takes");
    expect(t).toContain("Month by month");
    expect(await mcp()).toContain("Couldn't read visits from Cloudflare.");
  });

  it("GraphQL errors count as a failure too", async () => {
    cloudflare = (b) => (b.query.includes("settings") ? everyDay(b) : Response.json({ data: null, errors: [{ message: "zone does not have access to the path" }] }));
    expect(text(await html())).toContain("Couldn't read visits from Cloudflare.");
  });

  it("leaves the section out when Cloudflare isn't set up", async () => {
    vi.stubEnv("CF_ANALYTICS_TOKEN", "");
    const h = await html();
    expect(h).not.toContain('data-testid="site-visits');
    expect(text(h)).not.toContain("Couldn't read visits");
    expect(text(h)).not.toMatch(/site visits? →/);
    expect(calls).toEqual([]);
    expect(await mcp()).not.toContain("### Site visits");
  });
});
