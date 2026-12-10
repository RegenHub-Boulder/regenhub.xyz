#!/usr/bin/env node
// The co-op workspace (T-687), driven in a browser as Mira (a co-op member, not a site admin), the steward (a site
// admin) and Sam (neither). Needs only the Supabase stand-in on the real schema and this worktree's build against it:
//   node scripts/staging/supabase-standin.mjs --port 18714 --state <dir with people.json> --audit
//   NEXT_PUBLIC_SITE_URL=http://127.0.0.1:18710 NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:18714 SUPABASE_SERVICE_ROLE_KEY=staging pnpm --filter web build
//   (same env) apps/web/node_modules/.bin/next start -H 127.0.0.1 -p 18710
// people.json: [{"name":"Robin Steward","did":"did:plc:a"},{"name":"Ana Sample","did":"did:plc:b"},{"name":"Jo Sample","did":"did:plc:c"},{"name":"Sam Sample","did":"did:plc:d"}]
// Sessions are minted from the stand-in's GoTrue (generate_link + verify) and set as the app's `sb-regenhub` cookie.
// Exits non-zero on any mismatch; prints VERIFY PASS. Usage: PLAYWRIGHT_DIR=<dir holding node_modules/playwright> node scripts/staging/coop-workspace-shots.mjs [outdir]
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import assert from "node:assert/strict";
const { chromium } = createRequire(process.env.PLAYWRIGHT_DIR + "/")("playwright");
const BASE = "http://127.0.0.1:18710", SUPA = "http://127.0.0.1:18714";
const OUT = process.argv[2] ?? "walkthrough/t687"; mkdirSync(OUT, { recursive: true });
let n = 0;
const shot = async (p, name, opts = {}) => { const f = `${OUT}/${String(++n).padStart(2, "0")}-${name}.png`; await p.screenshot({ path: f, ...opts }); console.log("shot", f); };
const post = (path, body) => fetch(SUPA + path, { method: "POST", headers: { "content-type": "application/json", apikey: "x", authorization: "Bearer staging" }, body: JSON.stringify(body) }).then((r) => r.json());
async function sessionFor(email) {
  const link = await post("/auth/v1/admin/generate_link", { type: "magiclink", email });
  const s = await post("/auth/v1/verify", { type: link.verification_type, token_hash: link.hashed_token });
  return "base64-" + Buffer.from(JSON.stringify(s)).toString("base64url");
}
const browser = await chromium.launch();
async function as(email) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  await ctx.addCookies([{ name: "sb-regenhub", value: await sessionFor(email), url: BASE }]);
  return { ctx, page: await ctx.newPage() };
}
const log = (m) => console.log("ok:", m);

// ── Mira: a co-op member, not a site admin ──
{
  const { ctx, page } = await as("mira@example.test");
  await page.goto(BASE + "/portal", { waitUntil: "networkidle" });
  const coop = page.locator("header a:has-text('Co-op')").first();
  assert.equal(await coop.getAttribute("href"), "/admin"); log("portal nav has Co-op → /admin");
  assert.equal(await page.locator("header a:has-text('Approvals')").count(), 0);
  await shot(page, "coop-portal-nav", { clip: { x: 0, y: 0, width: 1280, height: 90 } });
  await coop.click(); await page.waitForURL(BASE + "/admin");
  await page.waitForSelector("[data-testid=admin-next]");
  const nav = await page.locator("header .hidden.sm\\:flex a").allInnerTexts();
  assert.deepEqual(nav, ["Today", "Scoreboard", "People"]); log("admin nav: " + nav.join(" · "));
  assert.equal((await page.locator("header.sticky").innerText()).includes("Co-op"), true);
  const waiting = await page.locator("[data-testid=admin-waiting]").innerText();
  assert.ok(!/lock|past due|desk|door/i.test(waiting), "no staff queues: " + waiting); log("waiting: " + waiting.replace(/\n/g, " | "));
  const hrefs = await page.locator("main a").evaluateAll((as) => as.map((a) => a.getAttribute("href")));
  const staff = hrefs.filter((h) => /^\/admin\/(members|billing|access|mail|view-as|referrals|steward-shifts)/.test(h));
  assert.deepEqual(staff, []); log(`no staff links among ${hrefs.length} links`);
  assert.equal(await page.locator("button:has-text('Send reminder')").count(), 0); log("no one-click reminders");
  await shot(page, "coop-today", { fullPage: true });

  // Not relevant: Save stays off until there's a reason; Cancel closes; then save one.
  const first = page.locator("[data-testid=admin-next] [data-testid=next-action]").first();
  const id = await first.getAttribute("data-action-id"); const who = (await first.locator("p").first().innerText()).split("\n")[0];
  await first.locator("button:has-text('Not relevant')").click();
  const form = first.locator("[data-testid=not-relevant-form]");
  assert.equal(await form.locator("button[type=submit]").isDisabled(), true);
  await form.locator("input").fill("  ");
  assert.equal(await form.locator("button[type=submit]").isDisabled(), true); log("Save disabled with a blank reason");
  await form.locator("button:has-text('Cancel')").click();
  assert.equal(await form.count(), 0); log("Cancel closes the form");
  await first.locator("button:has-text('Not relevant')").click();
  await form.locator("input").fill("Already talked  with them at the meeting");
  await shot(page, "coop-not-relevant-form", { clip: await page.locator("[data-testid=admin-next]").boundingBox() });
  await form.locator("button[type=submit]").click();
  await page.waitForFunction((x) => !document.querySelector(`[data-testid=admin-next] ul:not([data-testid=dismissed-actions]) [data-action-id='${x}']`), id);
  // Before any reload: once the refresh lands, the dismissed row names who and when.
  await page.getByRole("button", { name: /^\d+ dismissed$/ }).click();
  await page.waitForSelector(`[data-testid=dismissed-actions] [data-action-id='${id}'] :text("by Mira Okafor")`, { timeout: 15000 });
  log("who and when show after the refresh, without a reload");
  await page.reload({ waitUntil: "networkidle" });
  const open = await page.locator("[data-testid=admin-next] > div > ul:not([data-testid=dismissed-actions]) [data-testid=next-action]").evaluateAll((e) => e.map((x) => x.getAttribute("data-action-id")));
  assert.ok(!open.includes(id), "gone after reload"); log(`${id} (${who}) dismissed, gone after reload`);
  await page.getByRole("button", { name: /^\d+ dismissed$/ }).click();
  const row = page.locator(`[data-testid=dismissed-actions] [data-action-id='${id}']`);
  const rowText = await row.innerText();
  assert.match(rowText, /Not relevant/); assert.match(rowText, /“Already talked with them at the meeting”/); assert.match(rowText, /by Mira Okafor \(sample\), \w{3} \d+, \d{4}/);
  log("dismissed row: " + rowText.replace(/\n/g, " | "));
  await shot(page, "coop-dismissed", { clip: await page.locator("[data-testid=admin-next]").boundingBox() });

  // API: blank reason → 400 from her session.
  const r = await page.evaluate(async (x) => { const res = await fetch("/api/admin/scoreboard/actions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: x, fingerprint: "f", state: "not_relevant", reason: " " }) }); return [res.status, await res.json()]; }, id);
  assert.equal(r[0], 400); log("blank reason over the API: 400 " + r[1].error);

  // Scoreboard + CSVs.
  await page.goto(BASE + "/admin/scoreboard", { waitUntil: "networkidle" });
  assert.equal(page.url(), BASE + "/admin/scoreboard");
  const sb = await page.locator("main").innerText();
  assert.ok(!/@example\.test/.test(sb), "no emails on her scoreboard"); log("scoreboard opens, no emails");
  const sbStaff = (await page.locator("main a").evaluateAll((as) => as.map((a) => a.getAttribute("href")))).filter((h) => /^\/admin\/(members|mail)/.test(h));
  assert.deepEqual(sbStaff, []);
  await shot(page, "coop-scoreboard", { fullPage: false });
  for (const csv of ["months", "leaks"]) {
    const res = await page.request.get(BASE + `/api/admin/scoreboard/${csv}`);
    assert.equal(res.status(), 200); const body = await res.text();
    assert.ok(!/@/.test(body)); log(`${csv} CSV 200, ${body.split("\n").length} lines, no @`);
  }
  // Staff pages send her to Today.
  for (const p of ["/admin/billing", "/admin/access", "/admin/mail", "/admin/members", "/admin/referrals", "/admin/steward-shifts"]) {
    await page.goto(BASE + p, { waitUntil: "domcontentloaded" });
    assert.equal(page.url(), BASE + "/admin", p);
  }
  log("billing/access/mail/members/referrals/steward-shifts → /admin");
  await page.goto(BASE + "/admin/people", { waitUntil: "networkidle" });
  assert.equal(page.url(), BASE + "/admin/people"); log("People opens");
  await ctx.close();
}

// ── The steward: a site admin sees Mira's dismissal with her name, and the full Today ──
{
  const { ctx, page } = await as("steward@regenhub.test");
  await page.goto(BASE + "/admin", { waitUntil: "networkidle" });
  const nav = await page.locator("header .hidden.sm\\:flex a").allInnerTexts();
  assert.deepEqual(nav, ["Today", "Scoreboard", "People", "Billing", "Door", "Mail", "Referrals", "Shifts"]); log("admin nav: " + nav.join(" · "));
  assert.ok(await page.locator("a[href='/admin/members/new']").count() === 1); log("admin shortcuts kept");
  await page.getByRole("button", { name: /^\d+ dismissed$/ }).click();
  const t = await page.locator("[data-testid=dismissed-actions]").innerText();
  assert.match(t, /by Mira Okafor \(sample\)/); log("admin sees Mira's reason and name");
  await shot(page, "admin-dismissed", { clip: await page.locator("[data-testid=admin-next]").boundingBox() });
  // Bring back.
  await page.locator("[data-testid=dismissed-actions] button:has-text('Bring back')").first().click();
  await page.waitForTimeout(1500); await page.reload({ waitUntil: "networkidle" });
  assert.equal(await page.locator("button:has-text('dismissed')").count(), 0); log("Bring back reopens it");
  await ctx.close();
}

// ── Sam (day pass, not co-op) is sent to the portal and can't mark ──
{
  const { ctx, page } = await as("sam-sample@example.test");
  await page.goto(BASE + "/admin", { waitUntil: "networkidle" });
  assert.ok(page.url().startsWith(BASE + "/portal"), page.url()); log("a plain member is sent to " + page.url());
  const r = await page.request.post(BASE + "/api/admin/scoreboard/actions", { data: { id: "goal_pace_members", fingerprint: "1", state: "done" } });
  assert.equal(r.status(), 403); log("a plain member's mark: 403");
  await ctx.close();
}
await browser.close();
console.log("VERIFY PASS");
