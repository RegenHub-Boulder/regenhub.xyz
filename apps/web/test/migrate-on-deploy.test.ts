import { PGlite } from "@electric-sql/pglite";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyPendingMigrations, sha256Hex, type PgLike } from "@/lib/migrations";

/**
 * The deploy runner (scripts/migrate.mts → applyPendingMigrations) against a real
 * Postgres (PGlite): the SQL runs, transactions roll back, the ledger is the
 * real table. Only the connection is handed in; everything else is the code
 * Coolify runs after a deploy.
 */

const LEDGER = `create table schema_migrations (filename text primary key, checksum text,
  applied_at timestamptz not null default now(), applied_by text);`;

/** PGlite as a pg.Client: a parameterless query is a multi-statement script, as with pg's simple protocol. */
function asPg(db: PGlite): PgLike {
  return {
    connect: async () => {},
    end: async () => {},
    query: async (sql, values) => {
      if (values) return (await db.query(sql, values)) as { rows: Record<string, unknown>[] };
      const results = await db.exec(sql);
      return { rows: (results.at(-1)?.rows ?? []) as Record<string, unknown>[] };
    },
  };
}

let dir: string;
let db: PGlite;
const logs: string[] = [];

async function files(contents: Record<string, string>) {
  for (const [name, sql] of Object.entries(contents)) await writeFile(path.join(dir, name), sql);
}
const run = () =>
  applyPendingMigrations({ appliedBy: "deploy", log: (l) => logs.push(l), connect: async () => asPg(db) });
const ledger = async () =>
  (await db.query<{ filename: string; checksum: string | null }>("select filename, checksum from schema_migrations order by filename")).rows;
const tables = async () =>
  (await db.query<{ t: string }>("select tablename as t from pg_tables where schemaname = 'public' order by 1")).rows.map((r) => r.t);

beforeAll(async () => {
  db = new PGlite();
  await db.waitReady;
}, 120_000);

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "migrate-"));
  process.env.MIGRATIONS_DIR = dir;
  await db.exec("drop schema public cascade; create schema public;");
  logs.length = 0;
  // The baseline: 001 was applied before this run, as in production.
  await db.exec(LEDGER + " create table a(id int); insert into schema_migrations values ('001_a.sql', null, now(), 'baseline');");
  await files({ "001_a.sql": "create table a(id int);" });
});

afterEach(async () => {
  delete process.env.MIGRATIONS_DIR;
  await rm(dir, { recursive: true, force: true });
});

describe("migrations apply on deploy", () => {
  it("applies every pending file in order, each with its ledger row and checksum", async () => {
    // 003 needs 002's table: out of order, it would fail.
    await files({ "003_c.sql": "insert into b values (1);", "002_b.sql": "create table b(id int);" });
    const res = await run();
    expect(res).toMatchObject({ ok: true, applied: ["002_b.sql", "003_c.sql"], held: null });
    expect(await ledger()).toEqual([
      { filename: "001_a.sql", checksum: null },
      { filename: "002_b.sql", checksum: sha256Hex("create table b(id int);") },
      { filename: "003_c.sql", checksum: sha256Hex("insert into b values (1);") },
    ]);
    expect((await db.query("select * from b")).rows).toEqual([{ id: 1 }]);
  });

  it("is a no-op when current", async () => {
    await files({ "002_b.sql": "create table b(id int);" });
    await run();
    logs.length = 0;
    const again = await run();
    expect(again).toMatchObject({ ok: true, applied: [] });
    expect(logs).toContain("migrate: up to date; nothing to apply.");
    expect((await ledger()).length).toBe(2);
  });

  it("stops at the first failure: that file rolled back with no ledger row, later files untouched", async () => {
    await files({
      "002_b.sql": "create table b(id int);",
      "003_c.sql": "create table c(id int); insert into nope values (1);",
      "004_d.sql": "create table d(id int);",
    });
    const res = await run();
    expect(res.ok).toBe(false);
    expect(res.applied).toEqual(["002_b.sql"]);
    expect(res.error).toMatch(/^003_c\.sql failed and was rolled back/);
    expect(logs.at(-1)).toMatch(/^migrate: FAILED: 003_c\.sql/);
    expect((await ledger()).map((r) => r.filename)).toEqual(["001_a.sql", "002_b.sql"]);
    expect(await tables()).toEqual(["a", "b", "schema_migrations"]); // no c (rolled back), no d
  });

  it("skips a held file and everything after it, and exits ok", async () => {
    await files({
      "002_b.sql": "create table b(id int);",
      "003_c.sql": "-- Migration 003: needs the bot deployed first.\n-- deploy: hold\ncreate table c(id int);",
      "004_d.sql": "create table d(id int);",
    });
    const res = await run();
    expect(res).toMatchObject({ ok: true, applied: ["002_b.sql"], held: "003_c.sql", waiting: ["004_d.sql"] });
    expect(logs.join("\n")).toMatch(/HELD at 003_c\.sql .*Waiting behind it: 004_d\.sql/);
    expect(await tables()).toEqual(["a", "b", "schema_migrations"]);

    // Once someone applies 003 by hand, the next deploy carries on.
    await db.exec("create table c(id int); insert into schema_migrations values ('003_c.sql', null, now(), 'manual');");
    expect(await run()).toMatchObject({ ok: true, applied: ["004_d.sql"], held: null });
  });

  it("reads the marker only in the opening comments, not in a later comment", async () => {
    await files({ "002_b.sql": "create table b(id int);\n-- deploy: hold\n" });
    expect(await run()).toMatchObject({ ok: true, applied: ["002_b.sql"], held: null });
  });

  it("refuses drift: nothing applies when an applied file changed", async () => {
    await db.exec("insert into schema_migrations values ('002_b.sql', 'sha-of-what-ran', now(), 'deploy'); create table b(id int);");
    await files({ "002_b.sql": "create table b(id int, edited text);", "003_c.sql": "create table c(id int);" });
    const res = await run();
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/^Drift: 002_b\.sql/);
    expect(await tables()).not.toContain("c");
  });

  it("refuses to bootstrap a database without the ledger", async () => {
    await db.exec("drop table schema_migrations;");
    const res = await run();
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/ledger doesn't exist/);
    expect(await tables()).toEqual(["a"]);
  });

  it("does nothing and exits ok when SUPABASE_DB_URL is unset", async () => {
    const saved = process.env.SUPABASE_DB_URL;
    delete process.env.SUPABASE_DB_URL;
    try {
      const res = await applyPendingMigrations({ appliedBy: "deploy", log: (l) => logs.push(l) });
      expect(res).toMatchObject({ ok: true, configured: false, applied: [] });
      expect(logs).toEqual(["migrate: not configured (SUPABASE_DB_URL is unset); nothing applied."]);
    } finally {
      if (saved !== undefined) process.env.SUPABASE_DB_URL = saved;
    }
  });
});

describe("the repo's own migrations through the runner", () => {
  it("applies everything after 043 from a database at 043, and no file is held by accident", async () => {
    const real = path.resolve(__dirname, "../../../supabase/migrations");
    process.env.MIGRATIONS_DIR = real;
    await db.exec("drop schema public cascade; create schema public;");
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls; create role supabase_admin;
      create schema auth;
      create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb, created_at timestamptz default now(),
        last_sign_in_at timestamptz, email_confirmed_at timestamptz);
      create function auth.uid() returns uuid language sql as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      create function auth.role() returns text language sql as $$ select current_setting('request.jwt.claim.role', true) $$;
      create function auth.jwt() returns jsonb language sql as $$ select '{}'::jsonb $$;`);
    const names = (await readdir(real)).filter((f) => f.endsWith(".sql")).sort();
    for (const f of names.filter((n) => n < "044")) await db.exec(await readFile(path.join(real, f), "utf8"));
    expect(names.some((n) => n.startsWith("043_"))).toBe(true);

    const res = await run();
    const after = names.filter((n) => n >= "044");
    expect(res).toMatchObject({ ok: true, held: null, applied: after });
    expect((await ledger()).filter((r) => r.checksum !== null).map((r) => r.filename)).toEqual(after);
    logs.length = 0;
    expect(await run()).toMatchObject({ ok: true, applied: [] });
  }, 300_000);
});
