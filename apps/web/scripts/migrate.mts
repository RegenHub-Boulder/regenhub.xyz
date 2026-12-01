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
import { applyPendingMigrations } from "../src/lib/migrations.ts";

const result = await applyPendingMigrations({
  appliedBy: process.env.MIGRATE_APPLIED_BY || "deploy",
  log: (line) => console.log(line),
}).catch((e: unknown) => {
  console.log(`migrate: FAILED: ${e instanceof Error ? e.message : String(e)}`);
  return { ok: false };
});

process.exitCode = result.ok ? 0 : 1;
