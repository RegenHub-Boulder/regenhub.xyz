// Local preview backend for "Adjust membership" and subsidized desks (T-1416): a throwaway Postgres (PGlite) with every
// migration applied (083 included), served over the slice of Supabase's HTTP API the app uses
// (test/pglitePostgrest.ts). Fictional people only; no Stripe, no locks.
//
//   node --experimental-strip-types apps/web/test/preview/membership-server.mjs   # Supabase on :18798
//   then `next dev` against it (WALKTHROUGH-T1416-subsidized-memberships.md), and
//   PLAYWRIGHT_DIR=… node scripts/staging/membership-shots.mjs http://127.0.0.1:18793 walkthrough/t1416
//
// Signed in as Robin (site admin and co-op member). Pat Example (#7) holds a Cold Desk with no billing, the state a
// hand-added desk member is in today; Dana Example (#8) is already subsidized; Sam Example (#9) pays $150/mo by card
// (the form's confirmation only: submitting would call Stripe, which this preview doesn't have).
import { createServer } from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { pglitePostgrest, sessionCookieValue, SESSION_COOKIE } from "../pglitePostgrest.ts";

const PORT = Number(process.env.PREVIEW_SUPABASE_PORT ?? 18798);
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
    (7, 'Pat Example', 'pat@example.test', 'cold_desk', false, false, null, 12, '482913', true, true),
    (8, 'Dana Example', 'dana@example.test', 'hot_desk', false, false, null, 13, '593024', true, true),
    (9, 'Sam Example', 'sam@example.test', 'cold_desk', false, false, null, 14, '604135', true, true);
  select set_config('request.headers', '{}', false);
  select release_lock_writer('${WRITER}');
  select setval(pg_get_serial_sequence('members', 'id'), (select max(id) from members));
  insert into subscriptions (member_id, payment_rail, stripe_subscription_id, stripe_customer_id, stripe_price_id, plan_key, monthly_cents, net_cents, status, current_period_end, discount_note)
    values (9, 'stripe', 'sub_preview_9', 'cus_preview_9', 'price_preview_9', 'cold_desk', 15000, 15000, 'active', now() + interval '18 days', 'Discounted desk');
  select set_subsidized_membership(8, 'hot_desk', 'Co-op steward subsidy', (current_date + 120), 1, true);`);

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
      if (response.status === 501) console.warn(`[membership-preview] ${req.method} ${url.pathname}${url.search}: ${await response.clone().text()}`);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      console.error(`[membership-preview] ${req.method} ${url.pathname}`, error);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: String(error) }));
    }
  });
}).listen(PORT, "127.0.0.1");
console.log(`[membership-preview] Supabase (PGlite) on http://127.0.0.1:${PORT}`);
