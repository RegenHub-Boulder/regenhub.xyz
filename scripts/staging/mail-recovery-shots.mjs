#!/usr/bin/env node
// Screens for T-660 against the local preview (apps/web/test/preview/mail-server.mjs + next dev): named bounces on
// /admin/mail → Analytics, and the newsletter studio's "Delivery needs review" panel (Retry confirm, Skip one row).
// Fictional mail only. Usage: PLAYWRIGHT_DIR=<dir with node_modules/playwright> node mail-recovery-shots.mjs <base> <outdir>
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const { chromium } = createRequire(process.env.PLAYWRIGHT_DIR + "/")("playwright");

const base = process.argv[2] ?? "http://127.0.0.1:18791";
const out = process.argv[3] ?? "walkthrough/t660";
const supa = process.env.PREVIEW_SUPABASE ?? "http://127.0.0.1:18796";
mkdirSync(out, { recursive: true });
const c = await (await fetch(`${supa}/preview/session`)).json();
const browser = await chromium.launch();
const fail = (m) => { console.error("FAIL", m); process.exitCode = 1; };

async function page(width, height) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  await ctx.addCookies([{ name: c.name, value: c.value, url: base }]);
  const p = await ctx.newPage();
  p.on("load", () => p.addStyleTag({ content: "nextjs-portal { display: none !important; }" }).catch(() => {}));
  return p;
}

// 1. Analytics: named bounces and suppressions.
for (const [w, h, tag] of [[1280, 800, "desktop"], [390, 844, "phone"]]) {
  const p = await page(w, h);
  await p.goto(`${base}/admin/mail?tab=analytics`, { waitUntil: "networkidle" });
  const problems = p.locator('[data-testid="analytics-problems"]');
  await problems.waitFor();
  await problems.scrollIntoViewIfNeeded();
  await p.screenshot({ path: `${out}/01-named-bounces-${tag}.png`, fullPage: true });
  if (tag === "desktop") {
    const text = await p.locator('[data-testid="email-analytics"]').innerText();
    for (const want of ["Maya Reyes", "Sam Ortiz", "Fran Lee", "Permanent"]) if (!text.includes(want)) fail(`analytics lacks ${want}`);
    const href = await p.locator('a[href="/admin/members/42"]').first().getAttribute("href").catch(() => null);
    if (href !== "/admin/members/42") fail("no member link to /admin/members/42");
    console.log("analytics text:\n" + text.split("\n").filter((l) => /Maya|Sam|Fran|gone@|Unknown|Member|Stay|Free day|Permanent/.test(l)).join("\n"));
  }
  await p.close();
}

// 2. Newsletter studio: the recovery panel on the stuck issue.
const p = await page(1280, 900);
const recoverCalls = [];
p.on("request", (r) => { if (r.url().includes("/api/admin/newsletter/recover")) recoverCalls.push(r.postData()); });
await p.goto(`${base}/admin/mail?tab=newsletter`, { waitUntil: "networkidle" });
await p.getByText("Winter hours and Studio Night").first().click();
const panel = p.locator('[data-testid="newsletter-recovery-panel"]');
await panel.waitFor();
await panel.scrollIntoViewIfNeeded();
await p.screenshot({ path: `${out}/02-needs-review-panel.png`, fullPage: true });
const items = panel.locator('[data-testid="newsletter-recovery-list"] > li');
const n = await items.count();
if (n !== 3) fail(`expected 3 review rows, got ${n}`);
const cy = items.filter({ hasText: "Cy Diaz" });
if (await cy.getByRole("button", { name: /Retry send/ }).count()) fail("dispatched stale row offers Retry");
const progressLine = await p.locator("text=/pending/").first().innerText();
console.log("progress line:", progressLine);
const ana = items.filter({ hasText: "Ana Park" });
await ana.getByRole("button", { name: /Retry send/ }).click();
await ana.getByRole("button", { name: "Yes, send again" }).waitFor();
await p.screenshot({ path: `${out}/03-retry-confirm.png`, fullPage: true });
await ana.getByRole("button", { name: "Cancel" }).click();
await items.filter({ hasText: "Ben Cho" }).getByRole("button", { name: /Skip/ }).click();
await p.waitForFunction(() => document.querySelectorAll('[data-testid="newsletter-recovery-list"] > li').length === 2);
await p.screenshot({ path: `${out}/04-after-skip.png`, fullPage: true });
console.log("recover calls:", recoverCalls);
if (recoverCalls.length !== 1 || !/"send_ids":\[\d+\]/.test(recoverCalls[0] ?? "")) fail("Skip did not POST send_ids");
const ph = await page(390, 844);
await ph.goto(`${base}/admin/mail?tab=newsletter`, { waitUntil: "networkidle" });
await ph.getByText("Winter hours and Studio Night").first().click();
await ph.locator('[data-testid="newsletter-recovery-panel"]').waitFor();
await ph.locator('[data-testid="newsletter-recovery-panel"]').scrollIntoViewIfNeeded();
await ph.screenshot({ path: `${out}/05-needs-review-phone.png`, fullPage: true });
await browser.close();
console.log(process.exitCode ? "SHOTS FAIL" : "SHOTS PASS");
