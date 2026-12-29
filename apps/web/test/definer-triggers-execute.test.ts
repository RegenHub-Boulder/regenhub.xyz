import { afterEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "./pgDb";

/**
 * Migration 086 (T-1602), against every migration applied: the six SECURITY DEFINER trigger functions have EXECUTE
 * revoked from public, anon, and authenticated so an unprivileged login cannot attach them to its own temp table and
 * run them with owner rights, while every trigger still fires as before for callers with no EXECUTE privilege.
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const TRIGGER_FNS = [
  "public.link_member_on_auth()",
  "public.link_application_on_auth()",
  "public.link_free_day_on_auth()",
  "public.link_member_to_auth()",
  "public.create_day_pass_member_on_approval()",
  "public.referrals_stamp_conversion()",
] as const;

const ALICE_UID = "00000000-0000-4000-8000-0000000000b1";
const BOB_UID = "00000000-0000-4000-8000-0000000000b2";

let db: PgDb | null = null;
afterEach(async () => { await db?.close(); db = null; });

async function world(before?: string) {
  db = await makePgDb(before ? { before } : {});
  await db.exec(`
    grant usage on schema public to anon, authenticated;
    create role books_ro;
    grant usage on schema public to books_ro;
    -- Writes rows, as supabase_auth_admin and service_role do in production, but may not execute the six functions.
    create role row_writer bypassrls;
    grant usage on schema public, auth to row_writer;
  `);
  return db;
}

async function asRole<T>(role: "anon" | "authenticated" | "books_ro" | "row_writer", sql: string): Promise<T[]> {
  return db!.pg.transaction(async (tx) => {
    await tx.query(`set local role ${role}`);
    return (await tx.query<T>(sql)).rows;
  });
}

async function attachTriggerAs(role: "anon" | "authenticated" | "books_ro", fn: string) {
  await db!.pg.transaction(async (tx) => {
    await tx.query(`set local role ${role}`);
    await tx.query("create temp table probe (id uuid, email text) on commit drop");
    await tx.query(`create trigger probe_trg after insert on probe for each row execute function ${fn}`);
  });
}

describe("migration 086", () => {
  it("control: before 086, public/anon/authenticated and a read-only login can attach and run a definer trigger on a temp table", async () => {
    await world("086");
    await db!.exec(`
      insert into auth.users (id, email) values ('${ALICE_UID}', 'real-alice@example.test');
      insert into members (id, name, email, member_type, supabase_user_id)
        values (10, 'Alice', 'target@example.test', 'day_pass', null);
    `);

    for (const fn of TRIGGER_FNS) {
      const [priv] = await db!.sql<{ pub: boolean; anon: boolean; auth: boolean; books: boolean }>(
        `select has_function_privilege('public', $1::regprocedure, 'EXECUTE') pub,
                has_function_privilege('anon', $1::regprocedure, 'EXECUTE') anon,
                has_function_privilege('authenticated', $1::regprocedure, 'EXECUTE') auth,
                has_function_privilege('books_ro', $1::regprocedure, 'EXECUTE') books`,
        [fn],
      );
      expect(priv, fn).toEqual({ pub: true, anon: true, auth: true, books: true });
      for (const role of ["anon", "authenticated", "books_ro"] as const) await attachTriggerAs(role, fn);
    }

    // A role with zero table privileges attaches link_member_on_auth() to its own temp table and mutates members.
    await db!.pg.transaction(async (tx) => {
      await tx.query("set local role books_ro");
      await tx.query("create temp table spoof (id uuid, email text) on commit drop");
      await tx.query("create trigger spoof_link after insert on spoof for each row execute function public.link_member_on_auth()");
      await tx.query(`insert into spoof (id, email) values ('${ALICE_UID}', 'target@example.test')`);
    });
    const [member] = await db!.sql<{ supabase_user_id: string | null }>("select supabase_user_id from members where id = 10");
    expect(member.supabase_user_id).toBe(ALICE_UID);
  });

  it("revokes EXECUTE on all six trigger functions from public, anon, authenticated, and any unprivileged role", async () => {
    await world();

    for (const fn of TRIGGER_FNS) {
      const [priv] = await db!.sql<{ pub: boolean; anon: boolean; auth: boolean; books: boolean }>(
        `select has_function_privilege('public', $1::regprocedure, 'EXECUTE') pub,
                has_function_privilege('anon', $1::regprocedure, 'EXECUTE') anon,
                has_function_privilege('authenticated', $1::regprocedure, 'EXECUTE') auth,
                has_function_privilege('books_ro', $1::regprocedure, 'EXECUTE') books`,
        [fn],
      );
      expect(priv, fn).toEqual({ pub: false, anon: false, auth: false, books: false });

      for (const role of ["anon", "authenticated", "books_ro"] as const) {
        await expect(asRole(role, `select ${fn}`), `${role} direct call ${fn}`).rejects.toThrow(/permission denied/);
        await expect(attachTriggerAs(role, fn), `${role} attach trigger ${fn}`).rejects.toThrow(/permission denied/);
      }
    }
  });

  it("all six triggers still fire as before for a role with no EXECUTE on the functions", async () => {
    await world();
    await db!.exec(`
      grant select, insert, update on auth.users to row_writer;
      grant select, insert, update on public.members, public.free_day_claims, public.subscriptions to row_writer;
      grant usage, select on all sequences in schema public to row_writer;

      -- Seed rows for auth.users insert triggers (1, 2, 3):
      insert into members (id, name, email, member_type, supabase_user_id)
        values (1, 'Alice', 'alice@example.test', 'day_pass', null),
               (2, 'Bob', null, 'day_pass', null),
               (3, 'Referrer', 'ref@example.test', 'hot_desk', null),
               (4, 'Carol', 'carol@example.test', 'day_pass', null);
      select setval(pg_get_serial_sequence('members', 'id'), 10);
      insert into interests (email, name, member_id)
        values ('alice@example.test', 'Alice', null);
      insert into applications (email, name, supabase_user_id)
        values ('alice@example.test', 'Alice', null);
      insert into free_day_claims (email, name, claimed_date, status, supabase_user_id)
        values ('alice@example.test', 'Alice', '2026-12-30', 'cancelled', null);

      -- Seed an existing auth user for reverse-link trigger (4):
      insert into auth.users (id, email) values ('${BOB_UID}', 'bob@example.test');

      -- Seed an unconverted referral for subscription trigger (6):
      insert into referrals (id, referrer_member_id, referred_email, referred_member_id, source)
        values (50, 3, 'carol@example.test', null, 'manual');
    `);

    // Confirm row_writer has no EXECUTE privilege on any of the six trigger functions before firing them.
    for (const fn of TRIGGER_FNS) {
      const [{ can_exec }] = await db!.sql<{ can_exec: boolean }>(
        "select has_function_privilege('row_writer', $1::regprocedure, 'EXECUTE') can_exec",
        [fn],
      );
      expect(can_exec, fn).toBe(false);
    }

    // 1, 2, 3: link_member_on_auth (members + interests), link_application_on_auth, link_free_day_on_auth
    await asRole("row_writer", `insert into auth.users (id, email) values ('${ALICE_UID}', 'alice@example.test')`);
    expect(await db!.sql("select supabase_user_id from members where id = 1")).toEqual([{ supabase_user_id: ALICE_UID }]);
    expect(await db!.sql("select member_id from interests where email = 'alice@example.test'")).toEqual([{ member_id: 1 }]);
    expect(await db!.sql("select supabase_user_id from applications where email = 'alice@example.test'")).toEqual([{ supabase_user_id: ALICE_UID }]);
    expect(await db!.sql("select supabase_user_id from free_day_claims where email = 'alice@example.test'")).toEqual([{ supabase_user_id: ALICE_UID }]);

    // 4: link_member_to_auth (reverse link when member email is set to match auth.users)
    await asRole("row_writer", "update members set email = 'bob@example.test' where id = 2");
    expect(await db!.sql("select supabase_user_id from members where id = 2")).toEqual([{ supabase_user_id: BOB_UID }]);

    // 5: create_day_pass_member_on_approval (reserved claim creates day_pass member with balance 1 + telegram)
    await asRole(
      "row_writer",
      `insert into free_day_claims (email, name, claimed_date, status, telegram)
       values ('dave@example.test', 'Dave', '2026-12-31', 'reserved', '@dave_tg')`,
    );
    expect(
      await db!.sql("select name, member_type, day_passes_balance, telegram_username from members where email = 'dave@example.test'"),
    ).toEqual([{ name: "Dave", member_type: "day_pass", day_passes_balance: 1, telegram_username: "dave_tg" }]);

    // 6: referrals_stamp_conversion (active paid subscription stamps referred_member_id and converted_at)
    await asRole(
      "row_writer",
      `insert into subscriptions (member_id, payment_rail, stripe_subscription_id, stripe_customer_id, stripe_price_id, plan_key, monthly_cents, status)
       values (4, 'stripe', 'sub_carol', 'cus_carol', 'price_carol', 'cold_desk', 15000, 'active')`,
    );
    expect(
      await db!.sql("select referred_member_id, converted_at is not null as converted from referrals where id = 50"),
    ).toEqual([{ referred_member_id: 4, converted: true }]);
  });

  // A new SECURITY DEFINER function left open fails here: revoke it from public, anon and authenticated in its migration.
  // is_admin_user stays open to authenticated because the admin RLS policies (084) call it as the signed-in user.
  it("leaves no SECURITY DEFINER function executable by public or anon; only is_admin_user remains executable by authenticated", async () => {
    await world();
    const exposed = await db!.sql<{ sig: string; pub: boolean; anon: boolean; auth: boolean }>(`
      select p.oid::regprocedure::text as sig,
             has_function_privilege('public', p.oid, 'EXECUTE') pub,
             has_function_privilege('anon', p.oid, 'EXECUTE') anon,
             has_function_privilege('authenticated', p.oid, 'EXECUTE') auth
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where p.prosecdef = true
        and n.nspname not in ('pg_catalog', 'information_schema')
        and (has_function_privilege('public', p.oid, 'EXECUTE')
             or has_function_privilege('anon', p.oid, 'EXECUTE')
             or has_function_privilege('authenticated', p.oid, 'EXECUTE'))
      order by 1
    `);
    expect(exposed).toEqual([{ sig: "is_admin_user(uuid)", pub: false, anon: false, auth: true }]);
  });
});
