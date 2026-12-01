#!/usr/bin/env node
// Site visits on /admin/scoreboard (T-497), on the staging preview with the Cloudflare stand-in
// (T482_SCOREBOARD=1 T497_LEAKS=1 T497_SITE=1 scripts/staging/preview.sh): the steward signs in, the "Site visits"
// section shows 8 weeks and this month vs last, "What it takes" carries the line site visits → free days → members,
// and the month table's Site column has this month and last. Numbers come from cloudflare-standin.mjs's made-up days.
// Saves walkthrough/site-visits/NN-*.png. Exits non-zero on any mismatch.
// Usage: PLAYWRIGHT_DIR=<dir holding node_modules/playwright> node scripts/staging/site-visits-shots.mjs [base] [outdir]
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import assert from "node:assert/strict";
const { chromium } = createRequire(process.env.PLAYWRIGHT_DIR + "/")("playwright");
const BASE = process.argv[2] ?? "http://127.0.0.1:18790";
const OUT = process.argv[3] ?? "walkthrough/site-visits";
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
let n = 0;
const shot = async (locator, name) => {
  const file = `${OUT}/${String(++n).padStart(2, "0")}-${name}.png`;
  await locator.screenshot({ path: file });
  console.log(file);
};

await page.goto(BASE + "/admin/scoreboard", { waitUntil: "networkidle" });
await page.waitForURL(/\/auth\/login/);
await page.click("button:has-text('Sign in with Techne')");
await page.waitForSelector("text=Pick a sample person");
await page.click("text=RegenHub steward (sample)");
await page.waitForURL(/\/admin\/scoreboard$/, { timeout: 20000 });
await page.waitForSelector("[data-testid=site-visits]");

const table = await page.innerText("[data-testid=site-visits] table");
assert.match(table, /Week of[\s\S]*This week/);
const visits = table.split("\n").find((l) => l.startsWith("Visits"));
assert.equal(visits.split("\t").length, 9, "8 weeks of visits");
assert.match(await page.innerText("[data-testid=site-months]"), /^\w+ so far: [\d,]+ visits · [\d,]+ page views\. \w+: [\d,]+ visits · [\d,]+ page views\.$/);
const funnel = await page.innerText("[data-testid=visit-funnel]");
assert.match(funnel, /^\w+: [\d,]+ site visits → \d+ free days? approved → \d+ new members?\.\n+\w+ so far: [\d,]+ site visits → /);
console.log(funnel);

const card = page.locator(".glass-panel", { has: page.locator("[data-testid=site-visits]") });
await shot(card, "site-visits");
await shot(page.locator(".glass-panel", { has: page.locator("[data-testid=what-it-takes]") }), "what-it-takes-funnel");
const months = await page.locator("[data-testid=month-table] tbody tr").count();
const last = page.locator("[data-testid=month-table] tbody tr").nth(months - 1);
assert.match(await last.locator("td").nth(2).innerText(), /^[\d,]+$/, "this month's site visits in the month table");
await shot(page.locator("[data-testid=month-table]"), "month-table-site");
await browser.close();
