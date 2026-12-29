/**
 * The scoreboard's two goals and "What it takes" (T-538), from the real page, the real MCP tool and the copy text,
 * against a real Postgres (PGlite, every migration applied). Faked: the session and the network edge (Techne off).
 *
 * The long-term goal is one figure, "rent, running costs and a paid steward": no steward pay amount may render. With
 * the real goals the gap between them happens to equal rent, so this test moves the long-term figure to $5,123: the
 * gaps a breakdown would show ($5,123 − $2,750 = $2,373; − rent = $2,873) must appear nowhere. The date is
 * fixed: the page also says where the straight line to $2,750 stands today, which passes $2,373 on 2026-12-29.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToReadableStream } from "react-dom/server";
import { makePgDb, type PgDb } from "./pgDb";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
vi.mock("@/lib/scoreboard", async (orig) => {
  const real = await orig<typeof import("@/lib/scoreboard")>();
  return { ...real, SCOREBOARD_GOALS: { ...real.SCOREBOARD_GOALS, longTermGoalCents: 512_300 } };
});

import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import ScoreboardPage from "@/app/admin/scoreboard/page";
import { scoreboardSummaryHandler } from "@/lib/mcp/scoreboardTools";
import { readScoreboard } from "@/lib/scoreboardData";

const ADMIN = "00000000-0000-4000-8000-00000000000a";
const TODAY = new Date("2026-12-01T19:00:00Z");
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
let db: PgDb;

/** The amounts a breakdown of the long-term goal would show. */
const PAY_FIGURES = ["$2,373", "$2,873", "2373", "2873"];
const PAY_WORDS = /salary|wage|stipend|steward pay|pay(?:s|ing)? (?:a|the) steward \$/i;

beforeEach(async () => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"], now: TODAY });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("REGENOS_BASE_URL", "");
  vi.stubEnv("TECHNE_SIGNIN_ENABLED", "");
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
  db = await makePgDb();
  await db.exec(`
    insert into auth.users (id, email) values ('${ADMIN}', 'robin@example.test');
    insert into members (id, name, email, member_type, is_admin, is_ops_admin, supabase_user_id) values
      (1, 'Robin Sample', 'robin@example.test', 'cold_desk', true, true, '${ADMIN}'),
      (2, 'Ana Sample', 'ana@example.test', 'hot_desk', false, false, null),
      (3, 'Theo Sample', 'theo@example.test', 'day_pass', false, false, null);
    insert into subscriptions (member_id, plan_key, monthly_cents, net_cents, status, stripe_subscription_id, stripe_customer_id, stripe_price_id, created_at) values
      (1, 'cold_desk', 50000, 50000, 'active', 'sub_1', 'cus_1', 'price_x', '${ago(400)}'),
      (2, 'hot_desk', 25000, 25000, 'active', 'sub_2', 'cus_2', 'price_x', '${ago(90)}'),
      (3, 'member_basic', 3000, 3000, 'active', 'sub_3', 'cus_3', 'price_x', '${ago(40)}');`);
  vi.mocked(createServiceClient).mockReturnValue(db as never);
  vi.mocked(createClient).mockResolvedValue({
    from: db.from,
    auth: { getUser: async () => ({ data: { user: { id: ADMIN, email: "robin@example.test" } } }) },
  } as never);
});
afterEach(async () => {
  vi.useRealTimers();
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
/** The page's words, tags dropped (a tag edge may leave a space: " : ", "28 %"). */
const text = (h: string) => h.replace(/<!-- -->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/ ([:%])/g, "$1");

describe("two goals and what it takes", () => {
  it("the page shows both goals against today's revenue, and the model in sentences", async () => {
    const h = await html();
    const t = text(h);
    // $500 + $250 + $30 = $780 net today.
    expect(t).toMatch(/Short term: \$2,750 by Jan 20, 2027 28%/);
    expect(t).toMatch(/rent, a cleaner and snacks/);
    expect(t).toMatch(/Long term: \$5,123 by Nov 19, 2027 15%/);
    expect(t).toMatch(/rent, running costs and a paid steward/);
    expect(h).toContain('data-testid="what-it-takes"');
    expect(t).toMatch(/To reach \$2,750 by Jan 20, 2027 we need about [\d.,]+ new members a month, which at these rates means about [\d.,]+ free days approved a month/);
    expect(t).toMatch(/To hold \$5,123 we need about [\d.,]+ new members a month/);
    // Too little history here: churn and the rates are estimates, and say so.
    expect(t).toMatch(/Estimate: only \d+ member-months/);
  });

  it("no steward pay amount renders: not on the page, the MCP summary or the copy text", async () => {
    const page = text(await html());
    const mcp = (await scoreboardSummaryHandler(db as never, {
      token: "t", clientId: "c", scopes: ["read"], extra: { memberId: 1, email: "robin@example.test", isAdmin: true, isOpsAdmin: true },
    })).content.map((c) => c.text).join("\n");
    const copy = (await readScoreboard(db as never)).text;
    expect(mcp).toMatch(/### Goals and what it takes/);
    expect(mcp).toMatch(/Long term: \$5,123\/mo by Nov 19, 2027 \(rent, running costs and a paid steward\)/);
    expect(copy).toMatch(/Long-term goal: \$5,123\/mo by 2027-11-19 \(rent, running costs and a paid steward\), 15% there/);
    for (const out of [page, mcp, copy]) {
      for (const f of PAY_FIGURES) expect(out).not.toContain(f);
      expect(out).not.toMatch(PAY_WORDS);
    }
  });
});
