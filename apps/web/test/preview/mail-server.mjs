// Local preview backend for /admin/mail → Analytics (T-651): a throwaway Postgres (PGlite) with every migration
// applied (077 included), served over the slice of Supabase's HTTP API the app uses (test/pglitePostgrest.ts), with a
// fictional month of mail: one-at-a-time sends (email_log), two newsletter issues, the SES events for them, a hard
// bounce and a spam report (so two suppressed addresses). Nothing production.
//
//   node --experimental-strip-types apps/web/test/preview/mail-server.mjs   # Supabase on :18796
//   then `next dev` against it (WALKTHROUGH-T651-email-analytics.md), and
//   PLAYWRIGHT_DIR=… node scripts/staging/mail-analytics-shots.mjs http://127.0.0.1:18791 walkthrough/t651
//
// The admin is Robin (GET /preview/session).
import { createServer } from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { pglitePostgrest, sessionCookieValue, SESSION_COOKIE } from "../pglitePostgrest.ts";

const PORT = Number(process.env.PREVIEW_SUPABASE_PORT ?? 18796);
const MIGRATIONS = new URL("../../../../supabase/migrations/", import.meta.url);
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

await pg.exec(`
  insert into auth.users (id, email) values ('${ROBIN.id}', '${ROBIN.email}');
  insert into members (id, name, email, member_type, is_admin, is_coop_member, supabase_user_id) values
    (1, 'Robin Sample', '${ROBIN.email}', 'cold_desk', true, true, '${ROBIN.id}');
  insert into newsletter_issues (issue_key, subject, status, markdown_body, recipients_count, sent_count, updated_at) values
    ('2026-W46', 'November at the hub', 'sent', 'x', 40, 40, now() - interval '20 days'),
    ('2026-W49', 'December nights and the new desks', 'sent', 'x', 60, 60, now() - interval '3 days');`);

// A fictional month. Each message: who, what kind, and what happened to it.
const rnd = (() => { let s = 7; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();
const events = [];
let n = 0;
function life(id, email, kind, daysAgo, { open = 0.5, click = 0.15, bounce = null, complaint = false } = {}) {
  const at = (h) => `now() - interval '${daysAgo} days' + interval '${h} minutes'`;
  if (bounce) { events.push([id, "bounce", email, kind, at(1), bounce]); return; }
  events.push([id, "delivery", email, kind, at(1), null]);
  if (rnd() < open) {
    events.push([id, "open", email, kind, at(30), null]);
    if (rnd() < 0.4) events.push([id, "open", email, kind, at(300), null]);
    if (rnd() < click / open) events.push([id, "click", email, kind, at(35), null]);
  }
  if (complaint) events.push([id, "complaint", email, kind, at(60), null]);
}
const sends = [];
const issue = async (issueId, count, daysAgo) => {
  for (let i = 0; i < count; i++) {
    const id = `nl-${issueId}-${i}`, email = `reader${i}@example.test`;
    sends.push(`(${issueId}, '${email}', 'sent', '${id}', now() - interval '${daysAgo} days')`);
    life(id, email, "newsletter", daysAgo, {
      open: 0.55, click: 0.18,
      bounce: issueId === 2 && i === 7 ? "Permanent" : null,
      complaint: issueId === 2 && i === 12,
    });
  }
};
await issue(1, 40, 20);
await issue(2, 60, 3);
await pg.exec(`insert into newsletter_sends (issue_id, email, status, resend_id, sent_at) values ${sends.join(", ")}`);

const logs = [];
const one = (kind, count, opts) => {
  for (let i = 0; i < count; i++) {
    const id = `log-${++n}`, email = `${kind.replace(/_/g, "")}${i}@example.test`, d = 1 + Math.floor(rnd() * 27);
    logs.push(`('${email}', '${kind}', 'Subject', 'ses', '${id}', 'sent', now() - interval '${d} days')`);
    life(id, email, kind, d, opts);
  }
};
one("free_day_approved", 9, { open: 0.9, click: 0.6 });
one("free_day_morning", 4, { open: 0.8, click: 0.2 });
one("night_followup", 14, { open: 0.7, click: 0.3 });
one("welcome", 3, { open: 1, click: 0.6 });
one("payment_reminder", 2, { open: 0.5, click: 0.5 });
one("techne_link", 6, { open: 0.9, click: 0.9 });
await pg.exec(`insert into email_log (email, kind, subject, provider, provider_id, status, sent_at) values ${logs.join(", ")}`);

let sns = 0;
for (const [id, type, email, kind, at, bounceType] of events) {
  const summary = type === "bounce" ? `'{"diagnostic":"smtp; 550 5.1.1 user unknown","bounce_subtype":"General"}'`
    : type === "complaint" ? `'{"feedback_type":"abuse"}'` : `'{}'`;
  await pg.exec(`insert into email_events (sns_message_id, provider_id, event_type, recipient_email, kind, occurred_at, bounce_type, raw_summary)
    values ('sns-${++sns}', '${id}', '${type}', '${email}', '${kind}', ${at}, ${bounceType ? `'${bounceType}'` : "null"}, ${summary}::jsonb)`);
}
await pg.exec(`insert into email_suppressions (email, reason, source_provider_id, detail, created_at) values
  ('reader7@example.test', 'bounce', 'nl-2-7', 'smtp; 550 5.1.1 user unknown', now() - interval '3 days'),
  ('reader12@example.test', 'complaint', 'nl-2-12', 'abuse', now() - interval '3 days')`);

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
      if (response.status === 501) console.warn(`[mail-preview] ${req.method} ${url.pathname}${url.search}: ${await response.clone().text()}`);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      console.error(`[mail-preview] ${req.method} ${url.pathname}`, error);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: String(error) }));
    }
  });
}).listen(PORT, "127.0.0.1");
console.log(`[mail-preview] Supabase (PGlite) on http://127.0.0.1:${PORT}`);
