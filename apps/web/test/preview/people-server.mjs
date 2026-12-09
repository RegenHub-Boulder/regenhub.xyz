// Local preview backend for "I'd like them here" (T-538): a throwaway Postgres (PGlite) with every migration applied,
// served over the slice of Supabase's HTTP API the app uses (test/pglitePostgrest.ts). Fictional people only.
//
//   node --experimental-strip-types apps/web/test/preview/people-server.mjs   # Supabase on :18795
//   then `next dev` against it (WALKTHROUGH-T538-want-this-person.md), and
//   node scripts/staging/people-shots.mjs http://127.0.0.1:18790 walkthrough/t538
//
// Signed-in people: Ana (hub friend, in the directory; GET /preview/session), Robin (admin;
// /preview/session?as=admin) and Cy (co-op member, not an admin; ?as=coop, T-661 People → Outreach). Ben and Cy have marked people already; Sam Rivera is one mark from the chat.
import { createServer } from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { pglitePostgrest, sessionCookieValue, SESSION_COOKIE } from "../pglitePostgrest.ts";

const PORT = Number(process.env.PREVIEW_SUPABASE_PORT ?? 18795);
const MIGRATIONS = new URL("../../../../supabase/migrations/", import.meta.url);
const ANA = { id: "00000000-0000-4000-8000-00000000000a", email: "ana@example.test" };
const ROBIN = { id: "00000000-0000-4000-8000-000000000001", email: "robin@example.test" };
// T-661: Cy is a co-op member who isn't a site admin (People → Outreach; /preview/session?as=coop).
const CY = { id: "00000000-0000-4000-8000-00000000000c", email: "cy@example.test" };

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
  insert into auth.users (id, email) values ('${ANA.id}', '${ANA.email}'), ('${ROBIN.id}', '${ROBIN.email}'), ('${CY.id}', '${CY.email}');
  insert into members (id, name, email, member_type, is_admin, is_coop_member, supabase_user_id) values
    (1, 'Robin Sample', '${ROBIN.email}', 'cold_desk', true, true, '${ROBIN.id}'),
    (2, 'Ana Sample', '${ANA.email}', 'hub_friend', false, false, '${ANA.id}'),
    (3, 'Ben Sample', 'ben@example.test', 'hot_desk', false, false, null),
    (4, 'Cy Sample', 'cy@example.test', 'day_pass', false, true, '${CY.id}');
  update members set show_in_directory = (id in (1, 2));
  insert into free_day_claims (email, name, status, about, created_at, activated_at) values
    ('sam@example.test', 'Sam Rivera', 'activated', 'Building a seed library app for Front Range gardeners.', ${ago(20)}, ${ago(18)}),
    ('lena@example.test', 'Lena Okafor', 'pending', 'Wildfire-risk maps for mountain towns.', ${ago(3)}, null),
    ('jo@example.test', 'Jo Marsh', 'activated', 'Independent journalist, local water rights.', ${ago(40)}, ${ago(38)});
  insert into applications (email, name, about, status, created_at) values
    ('wes@example.test', 'Wes Park', 'Civic data tools for city council agendas.', 'pending', ${ago(9)});
  insert into interests (email, name, source_path, created_at) values
    ('sam@example.test', 'Sam Rivera', '/interest', ${ago(30)}),
    ('mira@example.test', 'Mira Castellanos-Whitfield', 'luma', ${ago(12)}),
    ('dev@example.test', 'Dev Anand', '/interest', ${ago(5)}),
    ('kai@example.test', 'Kai Lindqvist', 'techne', ${ago(2)});
  insert into night_followup_batches (id, event_uri, event_name, event_start, decision, decided_by_did) values
    (1, 'at://did:plc:hub/community.lexicon.calendar.event/a', 'Agents Building Night', ${ago(26)}, 'send', 'did:plc:steward'),
    (2, 'at://did:plc:hub/community.lexicon.calendar.event/b', 'Civic Tech Night', ${ago(12)}, 'send', 'did:plc:steward');
  insert into night_followups (batch_id, event_uri, email, variant, status) values
    (1, 'at://did:plc:hub/community.lexicon.calendar.event/a', 'sam@example.test', 'guest', 'sent'),
    (2, 'at://did:plc:hub/community.lexicon.calendar.event/b', 'wes@example.test', 'guest', 'sent'),
    (2, 'at://did:plc:hub/community.lexicon.calendar.event/b', 'kai@example.test', 'guest', 'sent');
  insert into techne_people (did, handle, name, email, email_confirmed) values
    ('did:plc:kai', 'kai.techne.town', 'Kai Lindqvist', 'kai@example.test', true);
  insert into member_marks (person_email, member_id, note, created_at) values
    ('jo@example.test', 3, 'Great at interviews; would make a good Civic Tech host', ${ago(10)}),
    ('jo@example.test', 4, null, ${ago(4)}),
    ('sam@example.test', 3, 'Met at Agents night, building a seed library', ${ago(6)}),
    ('wes@example.test', 1, null, ${ago(2)});
  insert into member_mark_alerts (person_email, member_ids) values ('jo@example.test', '{3,4}');
  -- T-661 warm leads: a day-pass buyer with passes left, and Jo's two days in.
  select setval('members_id_seq', 100);
  insert into members (id, name, email, member_type, day_passes_balance, created_at) values
    (20, 'Pia Moreno', 'pia@example.test', 'day_pass', 3, ${ago(25)});
  insert into purchases (member_id, email, kind, amount_cents, passes_granted, created_at)
    values (20, 'pia@example.test', 'five_pack', 12500, 5, ${ago(25)});
  insert into lead_outreach (email, status, location_note) values ('jo@example.test', 'prime_boulder', 'North Boulder');
  insert into lead_outreach_notes (lead_email, author_member_id, note, created_at)
    values ('jo@example.test', 3, 'Covers water rights for the Daily Camera', ${ago(3)});`);

const tokens = new Map([["preview-ana", ANA], ["preview-robin", ROBIN], ["preview-cy", CY]]);
const fetchFromPglite = pglitePostgrest(pg, tokens);
const cookieFor = (as) => (as === "admin"
  ? { name: SESSION_COOKIE, value: sessionCookieValue("preview-robin", ROBIN) }
  : as === "coop"
    ? { name: SESSION_COOKIE, value: sessionCookieValue("preview-cy", CY) }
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
      if (response.status === 501) console.warn(`[people-preview] ${req.method} ${url.pathname}${url.search}: ${await response.clone().text()}`);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      console.error(`[people-preview] ${req.method} ${url.pathname}`, error);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: String(error) }));
    }
  });
}).listen(PORT, "127.0.0.1");
console.log(`[people-preview] Supabase (PGlite) on http://127.0.0.1:${PORT}`);
