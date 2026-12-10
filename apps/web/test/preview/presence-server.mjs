// Local preview backend for "Who's in the hub" (T-663): a throwaway Postgres (PGlite) with every migration applied (080
// included), served over the slice of Supabase's HTTP API the app uses (test/pglitePostgrest.ts). Fictional people only.
//
//   node apps/web/test/preview/presence-server.mjs   # Supabase on :18795
//   then `next dev` against it (WALKTHROUGH-T663-hub-wall.md), and
//   node scripts/staging/presence-shots.mjs http://127.0.0.1:18790 walkthrough/t663
//
// Signed in: Ana (hub friend, in the directory, no bio yet; GET /preview/session). Already in today: Robin (checked
// in), Ben (opted in to the wall, unlocked the door this morning) and Mira (checked in, listed, with a photo-less page).
import { createServer } from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { pglitePostgrest, sessionCookieValue, SESSION_COOKIE } from "../pglitePostgrest.ts";

const PORT = Number(process.env.PREVIEW_SUPABASE_PORT ?? 18795);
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
const minsAgo = (m) => `now() - interval '${m} minutes'`;
// Today in Boulder: entries a few hours back at most, so they fall on the same Boulder day as the preview's "now".
await pg.exec(`
  insert into auth.users (id, email) values ('${ANA.id}', '${ANA.email}'), ('${ROBIN.id}', '${ROBIN.email}');
  insert into members (id, name, email, member_type, is_admin, is_coop_member, supabase_user_id, pin_code, bio, working_on, show_in_directory, show_on_hub_wall) values
    (1, 'Robin Sample', '${ROBIN.email}', 'cold_desk', true, true, '${ROBIN.id}', '111111', 'Runs the books.', 'Co-op bookkeeping', true, false),
    (2, 'Ana Sample', '${ANA.email}', 'hub_friend', false, false, '${ANA.id}', '222222', null, null, true, false),
    (3, 'Ben Sample', 'ben@example.test', 'hot_desk', false, false, null, '333333', null, null, false, true),
    (4, 'Mira Castellanos', 'mira@example.test', 'hot_desk', false, false, null, '444444', 'Maps.', 'Wildfire-risk maps for mountain towns', true, false),
    (5, 'Cy Sample', 'cy@example.test', 'hot_desk', false, false, null, '555555', null, null, false, false);
  update members set created_at = now() - interval '90 days';
  insert into hub_checkins (member_id, checked_in_date, working_on, checked_in_at, source) values
    (1, (now() at time zone 'America/Denver')::date, 'Closing the month: invoices and the rent', ${minsAgo(95)}, 'manual'),
    (4, (now() at time zone 'America/Denver')::date, null, ${minsAgo(40)}, 'manual');
  insert into access_logs (member_id, method, slot, result, created_at) values
    (3, 'pin', 3, 'granted', ${minsAgo(70)}),
    (5, 'pin', 5, 'granted', ${minsAgo(60)});`);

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
      if (response.status === 501) console.warn(`[presence-preview] ${req.method} ${url.pathname}${url.search}: ${await response.clone().text()}`);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      console.error(`[presence-preview] ${req.method} ${url.pathname}`, error);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: String(error) }));
    }
  });
}).listen(PORT, "127.0.0.1");
console.log(`[presence-preview] Supabase (PGlite) on http://127.0.0.1:${PORT}`);
