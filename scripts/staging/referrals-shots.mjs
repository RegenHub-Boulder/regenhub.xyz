#!/usr/bin/env node
// Screens for referrals (T-662) against the local preview (apps/web/test/preview/referrals-server.mjs + next dev).
// Fictional people only. Usage: PLAYWRIGHT_DIR=<dir with node_modules/playwright> node referrals-shots.mjs <base> <outdir>
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const { chromium } = createRequire(process.env.PLAYWRIGHT_DIR + "/")("playwright");

const base = process.argv[2] ?? "http://127.0.0.1:18790";
const out = process.argv[3] ?? "walkthrough/t662";
const supa = process.env.PREVIEW_SUPABASE ?? "http://127.0.0.1:18795";
mkdirSync(out, { recursive: true });
const session = async (as) => (await fetch(`${supa}/preview/session${as ? `?as=${as}` : ""}`)).json();
const browser = await chromium.launch();

async function page(as, width, height) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  const c = await session(as);
  await ctx.addCookies([{ name: c.name, value: c.value, url: base }]);
  const pg = await ctx.newPage();
  pg.on("load", () => pg.addStyleTag({ content: "nextjs-portal { display: none !important; }" }).catch(() => {}));
  return pg;
}

for (const [w, h, tag] of [[1280, 800, "desktop"], [390, 844, "phone"]]) {
  const p = await page(null, w, h);
  await p.goto(`${base}/portal/referrals`, { waitUntil: "networkidle" });
  await p.screenshot({ path: `${out}/01-referrals-${tag}.png`, fullPage: true });
  await p.close();
}

const p = await page(null, 1280, 800);
await p.goto(`${base}/portal/referrals`, { waitUntil: "networkidle" });
// Ana ticks "Joined chat" for Lena; then adds a fifth warm invite.
const lena = p.locator('[data-testid="my-referrals"] li', { hasText: "Lena Okafor" });
await lena.getByLabel("Joined chat").check();
await p.waitForLoadState("networkidle");
await p.locator('[data-testid="my-referrals"]').screenshot({ path: `${out}/02-dri-checklist.png` });
await p.getByLabel("Friend's name").fill("Rosa Diaz");
await p.getByLabel("How you reach them").fill("coffee next week");
await p.getByRole("button", { name: "Add" }).click();
await p.locator('[data-testid="warm-list"]', { hasText: "Rosa Diaz" }).waitFor();
await p.locator('[data-testid="warm-list"]').locator("..").screenshot({ path: `${out}/03-warm-invites.png` });
await p.locator('[data-testid="leaderboard"]').screenshot({ path: `${out}/04-leaderboard.png` });
const html = await p.content();
const leaked = [...html.matchAll(/[a-z]+@example\.test/g)].map((m) => m[0]).filter((e) => e !== "ana@example.test");
if (leaked.length) throw new Error(`an email reached the member page: ${leaked.join(", ")}`);
await p.close();

// The link: lands on /freeday with the cookie set.
const v = await (await browser.newContext()).newPage();
await v.goto(`${base}/r/ana?to=https://evil.example`, { waitUntil: "networkidle" });
const cookies = await v.context().cookies();
console.log(`/r/ana landed on ${new URL(v.url()).pathname}; rh_ref=${cookies.find((c) => c.name === "rh_ref")?.value}`);
await v.close();

const a = await page("admin", 1280, 800);
await a.goto(`${base}/admin/referrals`, { waitUntil: "networkidle" });
await a.screenshot({ path: `${out}/05-admin-ledger.png`, fullPage: true });
await a.close();
await browser.close();
console.log(`screens in ${out}`);
