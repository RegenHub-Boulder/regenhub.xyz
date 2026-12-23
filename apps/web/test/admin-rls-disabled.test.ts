import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "./pgDb";

/**
 * Migration 084 (T-1512), against every migration applied: a disabled admin is no admin to RLS, every admin policy
 * goes through is_admin_user, and anon can't call it. Queries run as the real `authenticated` / `anon` roles with
 * auth.uid() set, the way PostgREST runs them. The control runs the same read on the database before 084.
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const ADMIN = "00000000-0000-4000-8000-0000000000a1";
const OFF = "00000000-0000-4000-8000-0000000000a2";
let db: PgDb | null = null;
afterEach(async () => { await db?.close(); db = null; });

async function world(before?: string) {
  db = await makePgDb(before ? { before } : {});
  // Supabase grants table privileges to anon and authenticated by default; RLS is what limits them.
  await db.exec(`grant usage on schema public to anon, authenticated;
    grant select on members, subscriptions, admin_actions to anon, authenticated;
    insert into auth.users (id, email) values ('${ADMIN}', 'ada@example.test'), ('${OFF}', 'off@example.test');
    insert into members (id, name, member_type, is_admin, disabled, supabase_user_id) values
      (1, 'Ada Admin', 'hot_desk', true, false, '${ADMIN}'),
      (2, 'Revoked Admin', 'hot_desk', true, true, '${OFF}'),
      (7, 'Pat Example', 'day_pass', false, false, null);
    insert into subscriptions (member_id, payment_rail, stripe_subscription_id, stripe_customer_id, stripe_price_id, plan_key, monthly_cents, status)
      values (7, 'stripe', 'sub_1', 'cus_1', 'price_1', 'day_30', 3000, 'active');`);
  return db;
}

/** One request as `role`, signed in as `uid` (or nobody). */
async function as<T>(role: "authenticated" | "anon", uid: string | null, sql: string): Promise<T[]> {
  return db!.pg.transaction(async (tx) => {
    await tx.query(`set local role ${role}`);
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [uid ?? ""]);
    return (await tx.query<T>(sql)).rows;
  });
}
const subsSeenBy = async (uid: string) => (await as<{ n: number }>("authenticated", uid, "select count(*)::int n from subscriptions"))[0].n;

describe("migration 084", () => {
  it("control: before 084 a disabled admin still reads every member's subscriptions", async () => {
    await world("084");
    expect(await subsSeenBy(OFF)).toBe(1);
  });

  it("a disabled admin reads nothing an admin policy guards; an enabled admin still does", async () => {
    await world();
    expect(await subsSeenBy(ADMIN)).toBe(1);
    expect(await subsSeenBy(OFF)).toBe(0);
    // members: the disabled admin sees only their own row (003's self-read), not everyone.
    expect((await as<{ id: number }>("authenticated", OFF, "select id from members order by id")).map((r) => r.id)).toEqual([2]);
    expect((await as<{ id: number }>("authenticated", ADMIN, "select id from members order by id")).map((r) => r.id)).toEqual([1, 2, 7]);
  });

  it("every admin policy uses is_admin_user and applies to authenticated only; no inline is_admin check is left", async () => {
    await world();
    const inline = await db!.sql(`select tablename, policyname from pg_policies
      where coalesce(qual, '') ~ 'is_admin = true' or coalesce(with_check, '') ~ 'is_admin = true'`);
    expect(inline).toEqual([]);
    const admin = await db!.sql<{ roles: string }>(`select roles::text from pg_policies where qual ~ 'is_admin_user'`);
    expect(admin.length).toBe(22);
    expect(new Set(admin.map((p) => p.roles))).toEqual(new Set(["{authenticated}"]));
  });

  it("anon can't call is_admin_user, and an anon read of a guarded table still answers (no policy calls it for anon)", async () => {
    await world();
    await expect(as("anon", null, `select is_admin_user('${ADMIN}')`)).rejects.toThrow(/permission denied/);
    expect(await as("anon", null, "select id from members")).toEqual([]);
    expect(await as("anon", null, "select id from subscriptions")).toEqual([]);
    expect((await as<{ ok: boolean }>("authenticated", ADMIN, `select is_admin_user('${ADMIN}') ok`))[0].ok).toBe(true);
    expect((await as<{ ok: boolean }>("authenticated", ADMIN, `select is_admin_user('${OFF}') ok`))[0].ok).toBe(false);
  });

  it("runs twice without error (idempotent)", async () => {
    await world();
    const sql = await readFile(new URL("../../../supabase/migrations/084_revoke_disabled_admin_and_anon_execute.sql", import.meta.url), "utf8");
    await db!.exec(`begin; ${sql} commit;`);
    expect((await db!.sql("select count(*)::int n from pg_policies where qual ~ 'is_admin_user'"))[0].n).toBe(22);
    expect(await subsSeenBy(OFF)).toBe(0);
  });
});
