#!/usr/bin/env node
// Screens for Steward Shifts (T-664) against the local preview (apps/web/test/preview/shifts-server.mjs + next dev).
// Fictional people only. Usage: PLAYWRIGHT_DIR=<dir with node_modules/playwright> node shifts-shots.mjs <base> <outdir>
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
if (!process.env.PLAYWRIGHT_DIR) throw new Error("Set PLAYWRIGHT_DIR to a directory with node_modules/playwright.");
const { chromium } = createRequire(process.env.PLAYWRIGHT_DIR + "/")("playwright");

const base = process.argv[2] ?? "http://127.0.0.1:18792";
const out = process.argv[3] ?? "walkthrough/t664";
const supa = process.env.PREVIEW_SUPABASE ?? "http://127.0.0.1:18797";
mkdirSync(out, { recursive: true });
const session = async (as) => (await fetch(`${supa}/preview/session${as ? `?as=${as}` : ""}`)).json();
const browser = await chromium.launch();

async function page(as, width, height) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  const c = await session(as);
  await ctx.addCookies([{ name: c.name, value: c.value, url: base }]);
  const pg = await ctx.newPage();
  pg.on("load", () => pg.addStyleTag({ content: "nextjs-portal { display: none !important; }" }).catch(() => {}));
  pg.on("dialog", (d) => d.accept());
  return pg;
}

// 1. Ana (a member) sees the board, desktop and phone.
for (const [w, h, tag] of [[1280, 800, "desktop"], [390, 844, "phone"]]) {
  const p = await page(null, w, h);
  await p.goto(`${base}/portal/steward-shifts`, { waitUntil: "networkidle" });
  await p.screenshot({ path: `${out}/01-board-${tag}.png`, fullPage: true });
  await p.close();
}

// 2. Ana takes on the kitchen shift.
const p = await page(null, 1280, 800);
await p.goto(`${base}/portal/steward-shifts`, { waitUntil: "networkidle" });
const kitchen = p.locator('[data-testid="shift"]', { hasText: "Weekly kitchen and fridge reset" });
await kitchen.getByRole("button", { name: "I'll take this on" }).click();
await kitchen.getByRole("textbox").fill("Friday afternoons");
await kitchen.screenshot({ path: `${out}/02-ask.png` });
await kitchen.getByRole("button", { name: "Ask for this shift" }).click();
await p.getByText("You asked for this.").waitFor();
await p.screenshot({ path: `${out}/03-asked.png`, fullPage: true });
const html = await p.content();
const leaked = [...html.matchAll(/[a-z]+@example\.test/g)].map((m) => m[0]).filter((e) => e !== "ana@example.test");
if (leaked.length) throw new Error(`an email reached the member page: ${leaked.join(", ")}`);
await p.close();

// 3. Robin (admin) confirms Ana, verifies Ben's check-in, and reads the month's credits.
const a = await page("admin", 1280, 800);
await a.goto(`${base}/admin/steward-shifts`, { waitUntil: "networkidle" });
await a.screenshot({ path: `${out}/04-admin-waiting.png`, fullPage: true });
const kAdmin = a.locator('[data-testid="admin-shift"]', { hasText: "Weekly kitchen and fridge reset" });
await kAdmin.getByRole("button", { name: "Confirm" }).click();
await kAdmin.getByText("since").waitFor();
const sAdmin = a.locator('[data-testid="admin-shift"]', { hasText: "Supplies and snacks restock" });
await sAdmin.getByRole("button", { name: "Verify" }).click();
await sAdmin.getByText("Verified · undo").waitFor();
await a.locator('[data-testid="credit-summary"]').screenshot({ path: `${out}/05-admin-credits.png` });
const csv = await (await a.request.get(`${base}/api/admin/steward-shifts?format=csv`)).text();
if (!csv.includes("Ben Sample") || !csv.includes("Ana Sample")) throw new Error(`CSV missing a holder:\n${csv}`);
console.log(csv);
await a.close();

// 4. Ana checks in for the month.
const p2 = await page(null, 1280, 800);
await p2.goto(`${base}/portal/steward-shifts`, { waitUntil: "networkidle" });
const mine = p2.locator('[data-testid="shift"]', { hasText: "Weekly kitchen and fridge reset" });
await mine.getByRole("textbox").fill("Cleared the fridge and ran the dishes every Friday");
await mine.getByRole("button", { name: /Check in for/ }).click();
await mine.getByText("checked in").waitFor();
await p2.screenshot({ path: `${out}/06-checked-in.png`, fullPage: true });
await p2.close();
await browser.close();
console.log(`screens in ${out}`);
