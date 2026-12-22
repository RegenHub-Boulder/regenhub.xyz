import { execFileSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "./pgDb";

/**
 * Migration 083 (T-1416): the subsidized rail on the one subscriptions ledger, against every migration applied.
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let db: PgDb;
beforeEach(async () => {
  db = await makePgDb();
  await db.exec(`insert into members (id, name, member_type) values (1, 'Ada Admin', 'day_pass'), (7, 'Lou Example', 'day_pass'), (8, 'Off Example', 'day_pass');
    update members set disabled = true where id = 8;`);
});
afterEach(() => db.close());

const one = async (text: string) => (await db.sql(text))[0];
const fails = async (text: string) => {
  try { await db.exec(text); } catch (e) { return (e as { message: string }).message; }
  return null;
};

describe("migration 083", () => {
  it("adds a third rail whose rows are $0, providerless and carry a reason", async () => {
    expect(await fails(`insert into subscriptions (member_id, payment_rail, plan_key, monthly_cents, status, subsidy_reason)
      values (7, 'subsidized', 'cold_desk', 0, 'active', 'Facilities manager')`)).toBeNull();
    // A price, a missing reason, a provider id, a billing status or a bogus rail are all refused by the database.
    expect(await fails(`insert into subscriptions (member_id, payment_rail, plan_key, monthly_cents, status, subsidy_reason)
      values (1, 'subsidized', 'cold_desk', 15000, 'active', 'x')`)).toMatch(/payment_rail_shape/);
    expect(await fails(`insert into subscriptions (member_id, payment_rail, plan_key, monthly_cents, status, subsidy_reason)
      values (1, 'subsidized', 'cold_desk', 0, 'active', '   ')`)).toMatch(/payment_rail_shape/);
    expect(await fails(`insert into subscriptions (member_id, payment_rail, plan_key, monthly_cents, status, subsidy_reason, stripe_subscription_id)
      values (1, 'subsidized', 'cold_desk', 0, 'active', 'x', 'sub_1')`)).toMatch(/payment_rail_shape/);
    expect(await fails(`insert into subscriptions (member_id, payment_rail, plan_key, monthly_cents, status, subsidy_reason)
      values (1, 'subsidized', 'cold_desk', 0, 'past_due', 'x')`)).toMatch(/payment_rail_shape/);
    expect(await fails(`insert into subscriptions (member_id, payment_rail, plan_key, monthly_cents, status)
      values (1, 'comped', 'cold_desk', 0, 'active')`)).toMatch(/payment_rail_check/);
    // A card row can't carry a subsidy reason.
    expect(await fails(`insert into subscriptions (member_id, payment_rail, plan_key, monthly_cents, status, stripe_subscription_id, stripe_customer_id, stripe_price_id, subsidy_reason)
      values (1, 'stripe', 'cold_desk', 25000, 'active', 'sub_2', 'cus_2', 'price_2', 'x')`)).toMatch(/payment_rail_shape/);
  });

  it("allows one live subsidy per member (the unique index), and any number of ended ones", async () => {
    const insert = `insert into subscriptions (member_id, payment_rail, plan_key, monthly_cents, status, subsidy_reason)
      values (7, 'subsidized', 'cold_desk', 0, 'active', 'Facilities manager')`;
    await db.exec(insert);
    expect(await fails(insert)).toMatch(/subscriptions_one_live_subsidized_per_member/);
    await db.exec("update subscriptions set status = 'canceled', canceled_at = now()");
    expect(await fails(insert)).toBeNull();
  });

  it("set_subsidized_membership starts, then changes, one row; approves; writes one audit row each time", async () => {
    const started = await db.rpc("set_subsidized_membership", {
      p_member_id: 7, p_plan_key: "cold_desk", p_reason: "  Facilities manager ", p_review_on: "2027-06-01", p_actor: 1, p_desk: true,
    });
    expect(started.error).toBeNull();
    expect(started.data).toMatchObject({ outcome: "started", from_plan_key: null });
    expect(await one("select payment_rail, plan_key, monthly_cents, net_cents, status, subsidy_reason, subsidy_review_on from subscriptions")).toEqual({
      payment_rail: "subsidized", plan_key: "cold_desk", monthly_cents: 0, net_cents: 0, status: "active",
      subsidy_reason: "Facilities manager", subsidy_review_on: "2027-06-01",
    });
    expect(await one("select member_approved, member_approved_by, desk_access, desk_access_by from members where id = 7"))
      .toEqual({ member_approved: true, member_approved_by: 1, desk_access: true, desk_access_by: 1 });

    const changed = await db.rpc("set_subsidized_membership", {
      p_member_id: 7, p_plan_key: "hot_desk", p_reason: "Steward", p_review_on: null, p_actor: 1, p_desk: true,
    });
    expect(changed.data).toMatchObject({ outcome: "changed", from_plan_key: "cold_desk" });
    expect(await db.sql("select plan_key, subsidy_reason, subsidy_review_on from subscriptions"))
      .toEqual([{ plan_key: "hot_desk", subsidy_reason: "Steward", subsidy_review_on: null }]);
    expect(await db.sql("select actor_member_id, action, target_id, payload->>'outcome' outcome from admin_actions order by id")).toEqual([
      { actor_member_id: 1, action: "subsidized_membership_set", target_id: "7", outcome: "started" },
      { actor_member_id: 1, action: "subsidized_membership_set", target_id: "7", outcome: "changed" },
    ]);
  });

  it("refuses a blank reason or a disabled member, and changes nothing", async () => {
    const blank = await db.rpc("set_subsidized_membership", { p_member_id: 7, p_plan_key: "cold_desk", p_reason: " ", p_review_on: null, p_actor: 1, p_desk: true });
    expect(blank.error?.message).toMatch(/needs a reason/);
    const disabled = await db.rpc("set_subsidized_membership", { p_member_id: 8, p_plan_key: "cold_desk", p_reason: "x", p_review_on: null, p_actor: 1, p_desk: true });
    expect(disabled.error?.message).toMatch(/disabled/);
    expect(await db.sql("select id from subscriptions")).toEqual([]);
    expect(await db.sql("select id from admin_actions")).toEqual([]);
  });

  it("end_subsidized_membership ends it once and audits; undo removes a just-started one", async () => {
    const { data } = await db.rpc("set_subsidized_membership", { p_member_id: 7, p_plan_key: "cold_desk", p_reason: "x", p_review_on: null, p_actor: 1, p_desk: true });
    const id = (data as { subscription_id: number }).subscription_id;
    expect((await db.rpc("end_subsidized_membership", { p_subscription_id: id, p_actor: 1, p_reason: "Left the role" })).data).toMatchObject({ outcome: "ended" });
    expect((await db.rpc("end_subsidized_membership", { p_subscription_id: id, p_actor: 1, p_reason: null })).data).toMatchObject({ outcome: "already_ended" });
    expect(await one("select status, canceled_at is not null ended from subscriptions")).toEqual({ status: "canceled", ended: true });

    const again = await db.rpc("set_subsidized_membership", { p_member_id: 7, p_plan_key: "cold_desk", p_reason: "y", p_review_on: null, p_actor: 1, p_desk: true });
    const second = (again.data as { subscription_id: number }).subscription_id;
    expect((await db.rpc("undo_subsidized_membership", { p_subscription_id: second, p_actor: 1, p_why: "Stripe refused" })).data).toBe(true);
    expect(await db.sql("select id from subscriptions")).toEqual([{ id }]);
    expect(await db.sql("select action from admin_actions order by id")).toEqual([
      { action: "subsidized_membership_set" }, { action: "subsidized_membership_ended" },
      { action: "subsidized_membership_set" }, { action: "subsidized_membership_undone" },
    ]);
  });

  it("a subsidy never converts a referral (079's stamp and refresh skip the subsidized rail)", async () => {
    await db.exec(`update members set email = 'lou@example.test' where id = 7;
      insert into referrals (id, referrer_member_id, referred_email, referred_member_id, source) values (20, 1, 'lou@example.test', 7, 'manual');`);
    await db.rpc("set_subsidized_membership", { p_member_id: 7, p_plan_key: "cold_desk", p_reason: "Facilities", p_review_on: null, p_actor: 1, p_desk: true });
    await db.rpc("refresh_referrals", {});
    expect(await one("select status, converted_at from referrals where id = 20")).toEqual({ status: "invited", converted_at: null });
    // A paid membership still converts it.
    await db.exec(`insert into subscriptions (member_id, payment_rail, stripe_subscription_id, stripe_customer_id, stripe_price_id, plan_key, monthly_cents, status) values (7, 'stripe', 'sub_lou', 'cus_lou', 'price_lou', 'cold_desk', 15000, 'active')`);
    expect(await one("select converted_at is not null converted from referrals where id = 20")).toEqual({ converted: true });
  });

  it("undo puts approval and desk access back as set_subsidized_membership found them", async () => {
    const { data } = await db.rpc("set_subsidized_membership", { p_member_id: 7, p_plan_key: "hot_desk", p_reason: "x", p_review_on: null, p_actor: 1, p_desk: true });
    const set = data as { subscription_id: number; previous: Record<string, unknown> };
    expect(set.previous).toMatchObject({ member_approved: false, desk_access: false });
    expect(await one("select member_approved, desk_access from members where id = 7")).toEqual({ member_approved: true, desk_access: true });
    await db.rpc("undo_subsidized_membership", { p_subscription_id: set.subscription_id, p_actor: 1, p_why: "Stripe refused", p_previous: set.previous });
    expect(await one("select member_approved, member_approved_at, desk_access, desk_access_at from members where id = 7"))
      .toEqual({ member_approved: false, member_approved_at: null, desk_access: false, desk_access_at: null });
  });

  it("is a new file: no earlier migration changed on this branch", async () => {
    // Later migrations (084 on) may follow it; only the ones before 083 must be untouched (T-1514, A-38).
    const files = (await readdir(new URL("../../../supabase/migrations/", import.meta.url))).filter((f) => f.endsWith(".sql")).sort();
    expect(files).toContain("083_subsidized_memberships.sql");
    const before083 = (f: string) => {
      const n = /(?:^|\/)(\d{3})_[^/]*\.sql$/.exec(f)?.[1];
      return n !== undefined && n < "083";
    };
    let changed: string[] = [];
    try {
      changed = execFileSync("git", ["diff", "--name-only", "main", "--", "supabase/migrations"], { cwd: new URL("../../../", import.meta.url), encoding: "utf8" })
        .split("\n").filter(Boolean);
    } catch { return; } // no git (a packaged build): nothing to compare
    expect(changed.filter(before083)).toEqual([]);
  });
});
