import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "../../../../../test/pgDb";

/**
 * Adding a member who starts fully subsidized (T-1416: a new facilities manager on a hub-paid Cold Desk) in one
 * request, against a real Postgres with every migration. The locks are a fake.
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
vi.mock("@regenhub/shared", async (importOriginal) => ({
  ...await importOriginal<typeof import("@regenhub/shared")>(),
  setUserCode: vi.fn(),
}));

import { POST } from "./route";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { setUserCode } from "@regenhub/shared";

const ACTOR = "00000000-0000-4000-8000-0000000000a1";
let db: PgDb;

async function world(actor: { is_admin: boolean; is_coop_member: boolean }, service: unknown = null) {
  await db.exec(`insert into auth.users (id, email) values ('${ACTOR}', 'ada@example.test');`);
  await db.sql("insert into members (id, name, member_type, is_admin, is_coop_member, supabase_user_id) values (1, 'Ada Admin', 'day_pass', $1, $2, $3)",
    [actor.is_admin, actor.is_coop_member, ACTOR]);
  const session = { from: db.from, auth: { getUser: async () => ({ data: { user: { id: ACTOR, email: "ada@example.test" } } }) } };
  vi.mocked(createClient).mockResolvedValue(session as never);
  vi.mocked(createServiceClient).mockReturnValue((service ?? db) as never);
}

const lou = { name: "Lou Sample", email: "lou@example.test", member_type: "cold_desk", subsidy: { reason: "Facilities manager", review_on: "2027-12-01" } };
const add = (body: unknown) => POST(new Request("http://localhost/api/admin/members", { method: "POST", body: JSON.stringify(body) }));
const lous = () => db.sql("select id, member_type, pin_code_slot, pin_code, member_approved, desk_access from members where name = 'Lou Sample'");

beforeEach(async () => {
  vi.clearAllMocks();
  db = await makePgDb();
  vi.mocked(setUserCode).mockResolvedValue([{ entity: "lock.front_door_lock", ok: true }] as never);
});
afterEach(() => db.close());

describe("POST /api/admin/members with a subsidy", () => {
  it("makes Lou a subsidized Cold Desk member with his own door code, approved, audited, in one submission", async () => {
    await world({ is_admin: true, is_coop_member: true });
    const res = await add(lou);
    expect(res.status).toBe(201);
    const { member } = await res.json();
    const [row] = await lous();
    expect(row).toMatchObject({ member_type: "cold_desk", member_approved: true, desk_access: true });
    expect(row.pin_code_slot).toEqual(expect.any(Number));
    expect(String(row.pin_code)).toMatch(/^\d{4,8}$/);
    expect(member).toMatchObject({ id: row.id, member_approved: true, desk_access: true });
    expect(setUserCode).toHaveBeenCalledTimes(1);
    expect(setUserCode).toHaveBeenCalledWith(row.pin_code_slot, row.pin_code);
    expect(await db.sql("select payment_rail, plan_key, monthly_cents, status, subsidy_reason, subsidy_review_on from subscriptions where member_id = $1", [row.id]))
      .toEqual([{ payment_rail: "subsidized", plan_key: "cold_desk", monthly_cents: 0, status: "active", subsidy_reason: "Facilities manager", subsidy_review_on: "2027-12-01" }]);
    expect(await db.sql("select action, actor_member_id, target_id from admin_actions")).toEqual([
      { action: "subsidized_membership_set", actor_member_id: 1, target_id: String(row.id) },
    ]);
  });

  it.each([
    ["no reason", { ...lou, subsidy: { reason: "" } }, 400],
    ["a hub friend (already free)", { ...lou, member_type: "hub_friend" }, 400],
    ["a bad review date", { ...lou, subsidy: { reason: "Facilities manager", review_on: "soon" } }, 400],
  ])("refuses %s before writing anything", async (_label, body, status) => {
    await world({ is_admin: true, is_coop_member: true });
    expect((await add(body)).status).toBe(status);
    expect(await lous()).toEqual([]);
    expect(setUserCode).not.toHaveBeenCalled();
  });

  it("a site admin who isn't a co-op member can't start a subsidized desk (403)", async () => {
    await world({ is_admin: true, is_coop_member: false });
    expect((await add(lou)).status).toBe(403);
    expect(await lous()).toEqual([]);
  });

  it("if the subsidy can't be written, the new member is removed and no code reaches the lock", async () => {
    const failing = new Proxy({} as PgDb, {
      get: (_t, key) => key === "rpc"
        ? (name: string, args: Record<string, unknown>) => name === "set_subsidized_membership"
          ? Promise.resolve({ data: null, error: { code: "XX000", message: "connection reset" } })
          : db.rpc(name, args)
        : db[key as keyof PgDb],
    });
    await world({ is_admin: true, is_coop_member: true }, failing);
    const res = await add(lou);
    expect(res.status).toBe(500);
    expect((await res.json()).error).toMatch(/wasn't added/);
    expect(await lous()).toEqual([]);
    expect(await db.sql("select id from subscriptions")).toEqual([]);
    expect(setUserCode).not.toHaveBeenCalled();
  });

  it("without a subsidy it adds a desk member as before (no subscription row)", async () => {
    await world({ is_admin: true, is_coop_member: false });
    const res = await add({ name: "Lou Sample", member_type: "cold_desk" });
    expect(res.status).toBe(201);
    expect(await db.sql("select id from subscriptions")).toEqual([]);
    expect(setUserCode).toHaveBeenCalledTimes(1);
  });
});
