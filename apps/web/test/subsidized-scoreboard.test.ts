import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "./pgDb";

/**
 * The scoreboard and a subsidy (T-1416, migration 083): a $0 membership the hub pays for is no join and no paying
 * member, and someone moved from a paid desk onto one hasn't "left". Real Postgres, every migration; no network.
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));

import { readScoreboard } from "@/lib/scoreboardData";

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
let db: PgDb;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("REGENOS_BASE_URL", "");
  vi.stubEnv("TECHNE_SIGNIN_ENABLED", "");
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
  db = await makePgDb();
  // Pat (#7) paid $150 for a Cold Desk for 200 days, then moved onto a subsidy 3 days ago. Lou (#8) started subsidized.
  await db.exec(`
    insert into members (id, name, email, member_type) values
      (1, 'Ada Admin', 'ada@example.test', 'hot_desk'),
      (7, 'Pat Example', 'pat@example.test', 'cold_desk'),
      (8, 'Lou Example', 'lou@example.test', 'cold_desk');
    insert into subscriptions (member_id, payment_rail, plan_key, monthly_cents, net_cents, status, stripe_subscription_id, stripe_customer_id, stripe_price_id, created_at, canceled_at) values
      (7, 'stripe', 'cold_desk', 15000, 15000, 'canceled', 'sub_7', 'cus_7', 'price_x', '${ago(200)}', '${ago(3)}');
    insert into subscriptions (member_id, payment_rail, plan_key, monthly_cents, net_cents, status, subsidy_reason, created_at) values
      (7, 'subsidized', 'cold_desk', 0, 0, 'active', 'Facilities', '${ago(3)}'),
      (8, 'subsidized', 'cold_desk', 0, 0, 'active', 'Facilities manager', '${ago(2)}');`);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await db.close();
});

describe("the scoreboard and subsidies", () => {
  it("a subsidy is no new member and no paying one; a move onto one isn't a leaver", async () => {
    const board = await readScoreboard(db as never);
    expect(board.goal.revenue).toMatchObject({ members: 0, netCents: 0 });
    const thisMonth = board.flow.at(-1)!;
    expect(thisMonth.started).toBe(0);
    expect(board.canceled.map((c) => c.memberId)).not.toContain(7);
    expect(board.canceled.map((c) => c.memberId)).not.toContain(8);
    const named = JSON.stringify(board.actions);
    expect(named).not.toMatch(/Lou Example/);
    expect(named).not.toMatch(/Pat Example.*(left|cancel)/i);
  });
});
