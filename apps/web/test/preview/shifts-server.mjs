// Local preview backend for Steward Shifts (T-664): a throwaway Postgres (PGlite) with every migration applied, served
// over the slice of Supabase's HTTP API the app uses (test/pglitePostgrest.ts). Fictional people only.
//
//   node --experimental-strip-types apps/web/test/preview/shifts-server.mjs   # Supabase on :18797
//   then `next dev` against it (WALKTHROUGH-T664-steward-shifts.md), and
//   node scripts/staging/shifts-shots.mjs http://127.0.0.1:18792 walkthrough/t664
//
// Signed-in people: Ana (hub friend; GET /preview/session) and Robin (admin; /preview/session?as=admin). The starter
// shifts are on the board with credits set; Ben holds Supplies and checked in, Cy asked for the greeter shift.
import { createServer } from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { pglitePostgrest, sessionCookieValue, SESSION_COOKIE } from "../pglitePostgrest.ts";

const PORT = Number(process.env.PREVIEW_SUPABASE_PORT ?? 18797);
const MIGRATIONS = new URL("../../../../supabase/migrations/", import.meta.url);
const ANA = { id: "00000000-0000-4000-8000-00000000000a", email: "ana@example.test" };
const ROBIN = { id: "00000000-0000-4000-8000-000000000001", email: "robin@example.test" };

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
const ago = (d) => `now() - interval '${d} days'`;
await pg.exec(`
  insert into auth.users (id, email) values ('${ANA.id}', '${ANA.email}'), ('${ROBIN.id}', '${ROBIN.email}');
  insert into members (id, name, email, member_type, is_admin, is_coop_member, supabase_user_id) values
    (1, 'Robin Sample', '${ROBIN.email}', 'cold_desk', true, true, '${ROBIN.id}'),
    (2, 'Ana Sample', '${ANA.email}', 'hub_friend', false, false, '${ANA.id}'),
    (3, 'Ben Sample', 'ben@example.test', 'hot_desk', false, false, null),
    (4, 'Cy Sample', 'cy@example.test', 'cold_desk', false, false, null);
  update members set show_in_directory = (id in (1, 2));
  insert into steward_shifts (slug, title, description, cadence, monthly_credit_cents, max_holders, sort_order, created_by_member_id) values
    ('supplies-and-snacks', 'Supplies and snacks restock', 'Keep coffee, snacks, toilet paper and cleaning supplies stocked: check what''s low and order it.', 'weekly', 2500, 1, 10, 1),
    ('kitchen-and-fridge', 'Weekly kitchen and fridge reset', 'Clear old food from the fridge, wipe the counters and run the dishes, once a week.', 'weekly', 2000, 1, 20, 1),
    ('greeter-and-leads', 'Walk-in greeter and lead follow-up', 'Say hi to people trying the space, and follow up with new leads and people who''ve left.', 'weekly', 1500, 2, 30, 1),
    ('space-and-plants', 'Space and plants upkeep', 'Water the plants, tidy the common areas and note anything that needs fixing.', 'weekly', 1000, 1, 40, 1);
  insert into steward_shift_commitments (shift_id, member_id, status, started_at, approved_by_member_id, note, created_at) values
    ((select id from steward_shifts where slug = 'supplies-and-snacks'), 3, 'active', ${ago(45)}, 1, null, ${ago(46)}),
    ((select id from steward_shifts where slug = 'greeter-and-leads'), 4, 'pending_approval', null, null, 'Tuesdays and Fridays', ${ago(1)});
  select setval(pg_get_serial_sequence('members', 'id'), (select max(id) from members));
  insert into steward_shift_checkins (commitment_id, period_month, note)
    select id, to_char(now() at time zone 'America/Denver', 'YYYY-MM'), 'Ordered coffee and snacks; restocked toilet paper on the 4th'
    from steward_shift_commitments where member_id = 3;`);

const tokens = new Map([["preview-ana", ANA], ["preview-robin", ROBIN]]);
const fetchFromPglite = pglitePostgrest(pg, tokens);
const cookieFor = (as) => (as === "admin"
  ? { name: SESSION_COOKIE, value: sessionCookieValue("preview-robin", ROBIN) }
  : { name: SESSION_COOKIE, value: sessionCookieValue("preview-ana", ANA) });

createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", async () => {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    if (url.pathname === "/preview/session") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(cookieFor(url.searchParams.get("as"))));
      return;
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    try {
      const response = await fetchFromPglite(url, { method: req.method, headers, body: body || null });
      if (response.status === 501) console.warn(`[shifts-preview] ${req.method} ${url.pathname}${url.search}: ${await response.clone().text()}`);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      console.error(`[shifts-preview] ${req.method} ${url.pathname}`, error);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: String(error) }));
    }
  });
}).listen(PORT, "127.0.0.1");
console.log(`[shifts-preview] Supabase (PGlite) on http://127.0.0.1:${PORT}`);
