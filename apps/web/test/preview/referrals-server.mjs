// Local preview backend for referrals (T-662): a throwaway Postgres (PGlite) with every migration applied, served over
// the slice of Supabase's HTTP API the app uses (test/pglitePostgrest.ts). Fictional people only.
//
//   node --experimental-strip-types apps/web/test/preview/referrals-server.mjs   # Supabase on :18795
//   then `next dev` against it (WALKTHROUGH-T662-referrals.md), and
//   node scripts/staging/referrals-shots.mjs http://127.0.0.1:18790 walkthrough/t662
//
// Signed-in people: Ana (hub friend; GET /preview/session) and Robin (admin; /preview/session?as=admin). Ana brought
// Sam (a member for two months), Lena (came in) and Wes (invited); Ben and Cy have referrals of their own.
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
const ago = (d) => `now() - interval '${d} days'`;
await pg.exec(`
  insert into auth.users (id, email) values ('${ANA.id}', '${ANA.email}'), ('${ROBIN.id}', '${ROBIN.email}');
  insert into members (id, name, email, member_type, is_admin, is_coop_member, supabase_user_id) values
    (101, 'Robin Sample', '${ROBIN.email}', 'cold_desk', true, true, '${ROBIN.id}'),
    (102, 'Ana Sample', '${ANA.email}', 'hub_friend', false, false, '${ANA.id}'),
    (103, 'Ben Sample', 'ben@example.test', 'hot_desk', false, false, null),
    (104, 'Cy Sample', 'cy@example.test', 'day_pass', false, true, null),
    (105, 'Sam Rivera', 'sam@example.test', 'day_pass', false, false, null),
    (106, 'Jo Marsh', 'jo@example.test', 'hot_desk', false, false, null);
  update members set show_in_directory = (id in (101, 102));
  insert into subscriptions (member_id, plan_key, monthly_cents, net_cents, status, stripe_subscription_id, stripe_customer_id, stripe_price_id, created_at) values
    (105, 'member_5day', 10000, 10000, 'active', 'sub_sam', 'cus_sam', 'price_x', ${ago(45)}),
    (106, 'hot_desk', 25000, 25000, 'active', 'sub_jo', 'cus_jo', 'price_x', ${ago(20)});
  insert into free_day_claims (email, name, status, about, created_at, activated_at) values
    ('lena@example.test', 'Lena Okafor', 'activated', 'Wildfire-risk maps for mountain towns.', ${ago(6)}, ${ago(4)}),
    ('wes@example.test', 'Wes Park', 'reserved', 'Civic data tools.', ${ago(2)}, null);
  insert into member_referral_codes (member_id, code) values (102, 'ana'), (103, 'ben'), (104, 'cy');
  insert into referrals (referrer_member_id, referred_email, referred_name, source, attributed_at, dri_welcomed_at, dri_door_code_at, dri_profile_at) values
    (102, 'sam@example.test', 'Sam Rivera', 'free_day', ${ago(50)}, ${ago(49)}, ${ago(44)}, ${ago(40)}),
    (102, 'lena@example.test', 'Lena Okafor', 'free_day', ${ago(6)}, ${ago(5)}, null, null),
    (102, 'wes@example.test', 'Wes Park', 'free_day', ${ago(2)}, null, null, null),
    (103, 'jo@example.test', 'Jo Marsh', 'manual', ${ago(25)}, ${ago(25)}, ${ago(20)}, ${ago(20)}),
    (104, 'kai@example.test', 'Kai Lindqvist', 'application', ${ago(3)}, null, null, null);
  insert into referral_warm_invites (member_id, invitee_name, invitee_contact, status, invited_at) values
    (102, 'Priya Natarajan', 'Signal', 'invited', ${ago(3)}),
    (102, 'Tom Becker', null, 'visited', ${ago(5)}),
    (102, 'Maya Lund', 'met at Civic Tech', 'to_reach_out', null);`);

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
      if (response.status === 501) console.warn(`[referrals-preview] ${req.method} ${url.pathname}${url.search}: ${await response.clone().text()}`);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      console.error(`[referrals-preview] ${req.method} ${url.pathname}`, error);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: String(error) }));
    }
  });
}).listen(PORT, "127.0.0.1");
console.log(`[referrals-preview] Supabase (PGlite) on http://127.0.0.1:${PORT}`);
