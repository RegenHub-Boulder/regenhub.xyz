/**
 * Apply every pending migration in supabase/migrations/, in order: the deploy step.
 *
 * Coolify runs it after each web deploy, inside the new container:
 *   node --experimental-strip-types --disable-warning=ExperimentalWarning /app/apps/web/scripts/migrate.mts
 * Locally (SUPABASE_DB_URL set, from apps/web): the same with scripts/migrate.mts.
 *
 * The rules are lib/migrations.ts's, the ones run_migration uses (one implementation;
 * Node strips the types). Exit 0: applied, already current, held, or SUPABASE_DB_URL unset.
 * Exit 1: a migration failed (rolled back, no ledger row), drift, or no ledger.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { applyPendingMigrations } from "../src/lib/migrations.ts";

// In the image the files sit beside this script (/app/apps/web/supabase/migrations), so find them
// from here rather than from wherever the command was started. A checkout falls back to cwd.
const besideScript = path.resolve(import.meta.dirname, "../supabase/migrations");
if (!process.env.MIGRATIONS_DIR && existsSync(besideScript)) process.env.MIGRATIONS_DIR = besideScript;

const result = await applyPendingMigrations({
  appliedBy: process.env.MIGRATE_APPLIED_BY || "deploy",
  log: (line) => console.log(line),
}).catch((e: unknown) => {
  console.log(`migrate: FAILED: ${e instanceof Error ? e.message : String(e)}`);
  return { ok: false };
});

process.exitCode = result.ok ? 0 : 1;
