import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "./pgDb";

/**
 * Migration 087 (T-1602 follow-up to PR #181): pin `search_path = public, pg_temp`
 * (pg_temp last) on every SECURITY DEFINER function and every search_path-pinned
 * helper/trigger in `public`, schema-qualify `public.members` in
 * `public.is_admin_user(uuid)`, and stop `supabase/seed.sql` from re-granting
 * all functions to `anon` and `authenticated`.
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const ADMIN = "00000000-0000-4000-8000-0000000000a1";
const OFF = "00000000-0000-4000-8000-0000000000a2";
const MALLORY = "00000000-0000-4000-8000-0000000000a3";

const MIGRATION_087 = new URL(
  "../../../supabase/migrations/087_pin_definer_search_path.sql",
  import.meta.url,
);
const SEED_SQL = new URL("../../../supabase/seed.sql", import.meta.url);

let db: PgDb | null = null;
afterEach(async () => {
  await db?.close();
  db = null;
});

async function world(before?: string) {
  db = await makePgDb(before ? { before } : {});
  await db.exec(`
    grant usage on schema public to anon, authenticated;
    grant select on members, subscriptions to anon, authenticated;
    insert into auth.users (id, email) values
      ('${ADMIN}', 'ada@example.test'),
      ('${OFF}', 'off@example.test'),
      ('${MALLORY}', 'mallory@example.test');
    insert into members (id, name, email, member_type, is_admin, is_coop_member, disabled, supabase_user_id, day_passes_balance) values
      (1, 'Ada Admin', 'ada@example.test', 'hot_desk', true, true, false, '${ADMIN}', 2),
      (2, 'Revoked Admin', 'off@example.test', 'hot_desk', true, false, true, '${OFF}', 0),
      (3, 'Mallory', 'mallory@example.test', 'day_pass', false, false, false, '${MALLORY}', 0),
      (7, 'Pat Example', 'pat@example.test', 'day_pass', false, false, false, null, 1);
    select setval(pg_get_serial_sequence('members', 'id'), 20);
    insert into subscriptions (member_id, payment_rail, stripe_subscription_id, stripe_customer_id, stripe_price_id, plan_key, monthly_cents, status)
      values (7, 'stripe', 'sub_1', 'cus_1', 'price_1', 'day_30', 3000, 'active');
    insert into free_day_claims (id, email, name, claimed_date, status)
      values (100, 'guest@example.test', 'Guest', '2026-12-31', 'pending');
  `);
  return db;
}

async function as<T>(
  role: "authenticated" | "anon" | "service_role",
  uid: string | null,
  sql: string,
): Promise<T[]> {
  return db!.pg.transaction(async (tx) => {
    await tx.query(`set local role ${role}`);
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [uid ?? ""]);
    return (await tx.query<T>(sql)).rows;
  });
}

async function withShadowMembers<T>(
  uid: string,
  shadowRow: { isAdmin: boolean; disabled: boolean },
  sql: string,
  extraSetup?: string,
): Promise<T[]> {
  return db!.pg.transaction(async (tx) => {
    await tx.query("set local role authenticated");
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [uid]);
    if (extraSetup) await tx.query(extraSetup);
    await tx.query("create temp table members (supabase_user_id uuid, is_admin boolean, disabled boolean) on commit drop");
    await tx.query("insert into members values ($1, $2, $3)", [uid, shadowRow.isAdmin, shadowRow.disabled]);
    return (await tx.query<T>(sql)).rows;
  });
}

type FnPriv = { sig: string; pub: boolean; anon: boolean; auth: boolean; svc: boolean };

async function listPublicFunctions(): Promise<FnPriv[]> {
  return db!.sql<FnPriv>(`
    select p.oid::regprocedure::text as sig,
           has_function_privilege('public', p.oid, 'EXECUTE') pub,
           has_function_privilege('anon', p.oid, 'EXECUTE') anon,
           has_function_privilege('authenticated', p.oid, 'EXECUTE') auth,
           has_function_privilege('service_role', p.oid, 'EXECUTE') svc
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f'
    order by 1
  `);
}

describe("migration 087 and seed.sql", () => {
  it("control: before 087 a temp table named members shadows public.members in is_admin_user", async () => {
    await world("087");
    const rows = await withShadowMembers<{ ok: boolean; subs: number }>(
      MALLORY,
      { isAdmin: true, disabled: false },
      `select public.is_admin_user('${MALLORY}') as ok, (select count(*)::int from subscriptions) as subs`,
    );
    expect(rows).toEqual([{ ok: true, subs: 1 }]);
  });

  it("blocks a temp table named members from shadowing public.members in is_admin_user", async () => {
    await world();
    // Non-admin forging an admin row in pg_temp.members stays non-admin, even when caller puts pg_temp first.
    const mallory = await withShadowMembers<{ ok: boolean; subs: number; self_ids: number[] }>(
      MALLORY,
      { isAdmin: true, disabled: false },
      `select public.is_admin_user('${MALLORY}') as ok,
              (select count(*)::int from subscriptions) as subs,
              array(select id from public.members order by id) as self_ids`,
      "set local search_path = pg_temp, public",
    );
    expect(mallory).toEqual([{ ok: false, subs: 0, self_ids: [3] }]);

    // Disabled admin forging disabled=false in pg_temp.members stays denied.
    const revoked = await withShadowMembers<{ ok: boolean; subs: number }>(
      OFF,
      { isAdmin: true, disabled: false },
      `select public.is_admin_user('${OFF}') as ok, (select count(*)::int from subscriptions) as subs`,
    );
    expect(revoked).toEqual([{ ok: false, subs: 0 }]);

    // Real enabled admin with a poisoning temp table claiming is_admin=false stays admin.
    const admin = await withShadowMembers<{ ok: boolean; subs: number }>(
      ADMIN,
      { isAdmin: false, disabled: true },
      `select public.is_admin_user('${ADMIN}') as ok, (select count(*)::int from subscriptions) as subs`,
    );
    expect(admin).toEqual([{ ok: true, subs: 1 }]);
  });

  it("blocks transitive temp-table shadowing through SECURITY INVOKER helpers called by SECURITY DEFINER functions", async () => {
    await world();
    // approve_free_day (SECURITY DEFINER) calls member_can_approve (SECURITY INVOKER).
    // If member_can_approve still pins search_path = public (without pg_temp last),
    // it resets search_path and reads pg_temp.members, letting non-coop Mallory (id 3) approve a claim.
    await expect(
      db!.pg.transaction(async (tx) => {
        await tx.query("set local role service_role");
        await tx.query("create temp table members (id int, is_coop_member boolean, disabled boolean) on commit drop");
        await tx.query("insert into members values (3, true, false)");
        await tx.query("select public.approve_free_day(100, 3)");
      }),
    ).rejects.toThrow(/not_allowed/);

    const [claim] = await db!.sql<{ status: string }>("select status from free_day_claims where id = 100");
    expect(claim.status).toBe("pending");

    // A real co-op member (Ada, id 1) still approves normally even if a poisoning temp table exists.
    const approved = await db!.pg.transaction(async (tx) => {
      await tx.query("set local role service_role");
      await tx.query("create temp table members (id int, is_coop_member boolean, disabled boolean) on commit drop");
      await tx.query("insert into members values (1, false, true)");
      return (await tx.query<{ res: { status: string } }>("select public.approve_free_day(100, 1) as res")).rows;
    });
    expect(approved[0].res.status).toBe("reserved");
  });

  it("keeps is_admin_user behavior and grants unchanged", async () => {
    await world();
    const check = async (uid: string) =>
      (await as<{ ok: boolean }>("authenticated", ADMIN, `select public.is_admin_user('${uid}') as ok`))[0].ok;
    expect(await check(ADMIN)).toBe(true);
    expect(await check(OFF)).toBe(false);
    expect(await check(MALLORY)).toBe(false);
    expect(await check("00000000-0000-4000-8000-0000000000ff")).toBe(false);

    expect((await as<{ n: number }>("authenticated", ADMIN, "select count(*)::int n from subscriptions"))[0].n).toBe(1);
    expect((await as<{ n: number }>("authenticated", OFF, "select count(*)::int n from subscriptions"))[0].n).toBe(0);
    expect((await as<{ n: number }>("authenticated", MALLORY, "select count(*)::int n from subscriptions"))[0].n).toBe(0);
    expect((await as<{ id: number }>("authenticated", ADMIN, "select id from members order by id")).map((r) => r.id)).toEqual([1, 2, 3, 7]);
    expect((await as<{ id: number }>("authenticated", OFF, "select id from members order by id")).map((r) => r.id)).toEqual([2]);
    expect((await as<{ id: number }>("authenticated", MALLORY, "select id from members order by id")).map((r) => r.id)).toEqual([3]);

    await expect(as("anon", null, `select public.is_admin_user('${ADMIN}')`)).rejects.toThrow(/permission denied/);
    expect((await as<{ ok: boolean }>("service_role", null, `select public.is_admin_user('${ADMIN}') as ok`))[0].ok).toBe(true);
  });

  it("pins search_path = public, pg_temp on every SECURITY DEFINER and search_path-pinned public function, and qualifies is_admin_user's table", async () => {
    await world();
    // An empty path (`set search_path = ''`, every name qualified) is safe too.
    const missingDefiner = await db!.sql<{ sig: string; proconfig: string[] | null }>(`
      select p.oid::regprocedure::text as sig, p.proconfig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where p.prosecdef = true
        and n.nspname not in ('pg_catalog', 'information_schema')
        and not exists (
          select 1
          from unnest(coalesce(p.proconfig, '{}'::text[])) c
          where c ~ '^search_path=(public,\\s*pg_temp|"")$'
        )
      order by 1
    `);
    expect(missingDefiner).toEqual([]);

    // No public helper/trigger may keep `search_path=public` (without pg_temp last),
    // which would reset search_path back to pg_temp-first when called from a SECURITY DEFINER function.
    const missingInvoker = await db!.sql<{ sig: string; proconfig: string[] | null }>(`
      select p.oid::regprocedure::text as sig, p.proconfig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and exists (
          select 1
          from unnest(coalesce(p.proconfig, '{}'::text[])) c
          where c ~ '^search_path=' and c !~ '^search_path=(public,\\s*pg_temp|"")$'
        )
      order by 1
    `);
    expect(missingInvoker).toEqual([]);

    const [def] = await db!.sql<{ src: string }>(
      "select pg_get_functiondef('public.is_admin_user(uuid)'::regprocedure) as src",
    );
    expect(def.src).toMatch(/\bfrom\s+public\.members\b/i);
  });

  it("runs twice without error (idempotent)", async () => {
    await world();
    const sql = await readFile(MIGRATION_087, "utf8");
    await db!.exec(`begin; ${sql} commit;`);
    expect(
      (await withShadowMembers<{ ok: boolean }>(MALLORY, { isAdmin: true, disabled: false }, `select public.is_admin_user('${MALLORY}') as ok`))[0].ok,
    ).toBe(false);
    expect((await as<{ ok: boolean }>("authenticated", ADMIN, `select public.is_admin_user('${ADMIN}') as ok`))[0].ok).toBe(true);
    const [priv] = await db!.sql<FnPriv>(`
      select 'is_admin_user(uuid)' as sig,
             has_function_privilege('public', 'public.is_admin_user(uuid)'::regprocedure, 'EXECUTE') pub,
             has_function_privilege('anon', 'public.is_admin_user(uuid)'::regprocedure, 'EXECUTE') anon,
             has_function_privilege('authenticated', 'public.is_admin_user(uuid)'::regprocedure, 'EXECUTE') auth,
             has_function_privilege('service_role', 'public.is_admin_user(uuid)'::regprocedure, 'EXECUTE') svc
    `);
    expect(priv).toEqual({ sig: "is_admin_user(uuid)", pub: false, anon: false, auth: true, svc: true });
  });

  it("seed.sql preserves function revokes while keeping all admin RLS policies and service_role RPCs working", async () => {
    await world();
    const before = await listPublicFunctions();
    const seed = await readFile(SEED_SQL, "utf8");
    await db!.exec(seed);
    const after = await listPublicFunctions();

    const beforeBySig = new Map(before.map((r) => [r.sig, r]));
    const widened = after.filter((row) => {
      const prev = beforeBySig.get(row.sig);
      if (!prev) return true;
      return (!prev.pub && row.pub) || (!prev.anon && row.anon) || (!prev.auth && row.auth);
    });
    expect(widened).toEqual([]);

    const isAdmin = after.find((r) => r.sig === "is_admin_user(uuid)");
    expect(isAdmin).toEqual({ sig: "is_admin_user(uuid)", pub: false, anon: false, auth: true, svc: true });
    expect(after.filter((r) => !r.svc)).toEqual([]);

    // Revoked RPCs stay denied to anon and authenticated after seed.sql.
    await expect(as("anon", null, "select public.increment_day_pass_balance(1, 1)")).rejects.toThrow(/permission denied/);
    await expect(as("authenticated", ADMIN, "select public.increment_day_pass_balance(1, 1)")).rejects.toThrow(/permission denied/);
    await expect(as("authenticated", ADMIN, "select public.approve_free_day(100, 1)")).rejects.toThrow(/permission denied/);

    // App .rpc() calls keep working as service_role after seed.sql.
    expect((await as<{ bal: number }>("service_role", null, "select public.increment_day_pass_balance(1, 1) as bal"))[0].bal).toBe(3);
    expect((await as<{ bal: number }>("service_role", null, "select public.decrement_day_pass_balance(1, 1) as bal"))[0].bal).toBe(2);
    expect((await as<{ uid: string | null }>("service_role", null, "select public.current_auth_user_for_email('ada@example.test') as uid"))[0].uid).toBe(ADMIN);
    expect(await as("service_role", null, "select * from public.find_stale_member_links()")).toEqual([]);
    expect((await as<{ res: { status: string } }>("service_role", null, "select public.approve_free_day(100, 1) as res"))[0].res.status).toBe("reserved");

    // Every admin RLS policy (22 tables) still evaluates cleanly after seed.sql for authenticated and anon.
    const guarded = await db!.sql<{ tablename: string }>(`
      select distinct tablename
      from pg_policies
      where schemaname = 'public' and qual ~ 'is_admin_user'
      order by 1
    `);
    expect(guarded.length).toBeGreaterThanOrEqual(22);
    for (const { tablename } of guarded) {
      await expect(as("authenticated", ADMIN, `select count(*)::int n from public.${tablename}`), `admin ${tablename}`).resolves.toHaveLength(1);
      await expect(as("authenticated", OFF, `select count(*)::int n from public.${tablename}`), `disabled ${tablename}`).resolves.toHaveLength(1);
      await expect(as("authenticated", MALLORY, `select count(*)::int n from public.${tablename}`), `member ${tablename}`).resolves.toHaveLength(1);
      await expect(as("anon", null, `select count(*)::int n from public.${tablename}`), `anon ${tablename}`).resolves.toHaveLength(1);
    }

    expect((await as<{ n: number }>("authenticated", ADMIN, "select count(*)::int n from subscriptions"))[0].n).toBe(1);
    expect((await as<{ n: number }>("authenticated", OFF, "select count(*)::int n from subscriptions"))[0].n).toBe(0);
    expect((await as<{ n: number }>("authenticated", MALLORY, "select count(*)::int n from subscriptions"))[0].n).toBe(0);
    expect(await as("anon", null, "select id from members")).toEqual([]);
  });
});
