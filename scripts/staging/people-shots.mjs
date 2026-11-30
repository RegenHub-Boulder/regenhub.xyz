#!/usr/bin/env node
// Screens for "I'd like them here" (T-538) against the local preview (apps/web/test/preview/people-server.mjs + next dev).
// Fictional people only. Usage: PLAYWRIGHT_DIR=<dir with node_modules/playwright> node people-shots.mjs <base> <outdir>
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const { chromium } = createRequire(process.env.PLAYWRIGHT_DIR + "/")("playwright");

const base = process.argv[2] ?? "http://127.0.0.1:18790";
const out = process.argv[3] ?? "walkthrough/t538";
const supa = process.env.PREVIEW_SUPABASE ?? "http://127.0.0.1:18795";
mkdirSync(out, { recursive: true });
const session = async (as) => (await fetch(`${supa}/preview/session${as ? `?as=${as}` : ""}`)).json();
const browser = await chromium.launch();

async function page(as, width, height) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  const c = await session(as);
  await ctx.addCookies([{ name: c.name, value: c.value, url: base }]);
  const pg = await ctx.newPage();
  // next dev's corner badge isn't part of the page.
  pg.on("load", () => pg.addStyleTag({ content: "nextjs-portal { display: none !important; }" }).catch(() => {}));
  return pg;
}

for (const [w, h, tag] of [[1280, 800, "desktop"], [390, 844, "phone"]]) {
  const p = await page(null, w, h);
  await p.goto(`${base}/portal/people`, { waitUntil: "networkidle" });
  await p.screenshot({ path: `${out}/01-people-${tag}.png`, fullPage: true });
  await p.close();
}

// Ana marks Sam Rivera with a note: Ben had already, so Sam moves up to Reach out.
const p = await page(null, 1280, 800);
await p.goto(`${base}/portal/people`, { waitUntil: "networkidle" });
const sam = p.locator('[data-testid="person"]', { hasText: "Sam Rivera" });
await sam.getByRole("button", { name: "I'd like them here" }).click();
await sam.getByRole("textbox").fill("Talked seed libraries at Agents night");
await sam.screenshot({ path: `${out}/02-mark-with-note.png` });
await sam.getByRole("button", { name: "Save" }).click();
await p.locator('[data-testid="reach-out"]', { hasText: "Sam Rivera" }).waitFor();
await p.screenshot({ path: `${out}/03-reach-out-desktop.png`, fullPage: true });
await p.getByRole("button", { name: "Marked by me" }).click();
await p.screenshot({ path: `${out}/04-marked-by-me.png`, fullPage: true });
const html = await p.content();
// The viewer's own address can sit in next dev's debug payload; nobody else's may appear.
const leaked = [...html.matchAll(/[a-z]+@example\.test/g)].map((m) => m[0]).filter((e) => e !== "ana@example.test");
if (leaked.length) throw new Error(`an email reached the member page: ${leaked.join(", ")}`);
await p.close();

for (const [w, h, tag] of [[1280, 800, "desktop"], [390, 844, "phone"]]) {
  const a = await page("admin", w, h);
  await a.goto(`${base}/admin`, { waitUntil: "networkidle" });
  await a.locator('[data-testid="admin-reach-out"]').screenshot({ path: `${out}/05-admin-today-${tag}.png` });
  await a.close();
}
await browser.close();
console.log(`screens in ${out}`);
