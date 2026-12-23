// Local preview backend for "Waive open invoice" (T-1513): a throwaway Postgres (PGlite) with every migration applied
// (085 included), served over the slice of Supabase's HTTP API the app uses (test/pglitePostgrest.ts). Fictional
// people only; no Stripe (so no card invoices show), no locks.
//
//   node --experimental-strip-types apps/web/test/preview/waive-server.mjs   # Supabase on :18898 (PREVIEW_SUPABASE_PORT)
//   then `next dev` against it (WALKTHROUGH-T1513-waive-invoice.md), and
//   PLAYWRIGHT_DIR=… CHROMIUM_PATH=… node scripts/staging/waive-shots.mjs http://127.0.0.1:18893 walkthrough/t1513
//
// Signed in as Robin (site admin). Pat Example (#7) holds a USDC Cold Desk, past due 10 days on renewal #42365
// ($150, the period that starts where the paid one ended); the period before is paid (#42364).
import { createServer } from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { pglitePostgrest, sessionCookieValue, SESSION_COOKIE } from "../pglitePostgrest.ts";

const PORT = Number(process.env.PREVIEW_SUPABASE_PORT ?? 18898);
const MIGRATIONS = new URL("../../../../supabase/migrations/", import.meta.url);
const ROBIN = { id: "00000000-0000-4000-8000-000000000001", email: "robin@example.test" };
const WRITER = "00000000-0000-4000-8000-000005eed000";

const pg = new PGlite();
await pg.exec(`create role anon; create role authenticated; create role service_role bypassrls; create role supabase_admin;
  create schema auth;
  create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb, created_at timestamptz default now(),
    last_sign_in_at timestamptz, email_confirmed_at timestamptz);
  create function auth.uid() returns uuid language sql as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create function auth.role() returns text language sql as $$ select current_setting('request.jwt.claim.role', true) $$;
  create function auth.jwt() returns jsonb language sql as $$ select '{}'::jsonb $$;`);
for (const file of (await readdir(MIGRATIONS)).filter((f) => f.endsWith(".sql")).sort()) {
  await pg.exec(await readFile(new URL(file, MIGRATIONS), "utf8"));
}
await pg.exec(`
  insert into auth.users (id, email) values ('${ROBIN.id}', '${ROBIN.email}');
  select acquire_lock_writer('${WRITER}');
  select set_config('request.headers', '{"x-lock-writer-token":"${WRITER}"}', false);
  insert into members (id, name, email, member_type, is_admin, is_coop_member, supabase_user_id, pin_code_slot, pin_code, member_approved, desk_access) values
    (1, 'Robin Sample', '${ROBIN.email}', 'cold_desk', true, true, '${ROBIN.id}', 1, '111111', true, true),
    (7, 'Pat Example', 'pat@example.test', 'cold_desk', false, false, null, 12, '482913', true, true);
  select set_config('request.headers', '{}', false);
  select release_lock_writer('${WRITER}');
  select setval(pg_get_serial_sequence('members', 'id'), (select max(id) from members));
  insert into member_wallets (id, member_id, address, verification_method) values (3, 7, '0x1111111111111111111111111111111111111111', 'signature');
  insert into subscriptions (id, member_id, payment_rail, wallet_id, plan_key, monthly_cents, net_cents, status, current_period_end, past_due_since)
    values (50, 7, 'onchain', 3, 'cold_desk', 15000, 15000, 'past_due', now() - interval '10 days', now() - interval '10 days');
  insert into onchain_invoices (id, subscription_id, member_id, plan_key, period_start, period_end, due_at, base_amount_cents, amount_cents, amount_usdc_micros, status, paid_at) values
    (42364, 50, 7, 'cold_desk', now() - interval '40 days', now() - interval '10 days', now() - interval '40 days', 15000, 15000, 150000000, 'paid', now() - interval '40 days'),
    (42365, 50, 7, 'cold_desk', now() - interval '10 days', now() + interval '20 days', now() - interval '10 days', 15000, 15000, 150000000, 'open', null);`);

const tokens = new Map([["preview-robin", ROBIN]]);
const fetchFromPglite = pglitePostgrest(pg, tokens);

createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", async () => {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    if (url.pathname === "/preview/session") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ name: SESSION_COOKIE, value: sessionCookieValue("preview-robin", ROBIN) }));
      return;
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    try {
      const response = await fetchFromPglite(url, { method: req.method, headers, body: body || null });
      if (response.status === 501) console.warn(`[waive-preview] ${req.method} ${url.pathname}${url.search}: ${await response.clone().text()}`);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      console.error(`[waive-preview] ${req.method} ${url.pathname}`, error);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: String(error) }));
    }
  });
}).listen(PORT, "127.0.0.1");
console.log(`[waive-preview] Supabase (PGlite) on http://127.0.0.1:${PORT}`);
