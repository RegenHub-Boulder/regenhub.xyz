#!/usr/bin/env node
// Screens for "Who's in the hub" (T-663) against the local preview (apps/web/test/preview/presence-server.mjs + next dev
// with HUB_WALL_TOKEN=preview-wall-token). Fictional people only.
// Usage: PLAYWRIGHT_DIR=<dir with node_modules/playwright> node presence-shots.mjs <base> <outdir>
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
const { chromium } = createRequire(process.env.PLAYWRIGHT_DIR + "/")("playwright");

const base = process.argv[2] ?? "http://127.0.0.1:18790";
const out = process.argv[3] ?? "walkthrough/t663";
const supa = process.env.PREVIEW_SUPABASE ?? "http://127.0.0.1:18795";
const token = process.env.HUB_WALL_TOKEN ?? "preview-wall-token";
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const TIMEOUT = 180_000;
const hideBadge = (pg) => pg.on("load", () => pg.addStyleTag({ content: "nextjs-portal { display: none !important; }" }).catch(() => {}));

async function page({ signedIn, width, height }) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  if (signedIn) {
    const c = await (await fetch(`${supa}/preview/session`)).json();
    await ctx.addCookies([{ name: c.name, value: c.value, url: base }]);
  }
  const pg = await ctx.newPage();
  hideBadge(pg);
  return pg;
}

// 1. The portal: the strip after the door, and the profile nudge (Ana has no photo, bio or line yet).
const p = await page({ signedIn: true, width: 1280, height: 900 });
await p.goto(`${base}/portal`, { waitUntil: "networkidle", timeout: TIMEOUT });
const strip = p.locator('[data-testid="hub-today"]');
await strip.waitFor();
await p.screenshot({ path: `${out}/01-portal.png`, fullPage: true });

// 2. Ana checks in with a line; the list answers at once.
await strip.getByRole("textbox").fill("Drafting the spring workshop series");
await strip.getByRole("button", { name: "I'm here" }).click();
await strip.getByText("You").first().waitFor();
await strip.screenshot({ path: `${out}/02-checked-in.png` });

// 3. The wall, as the screen in the hub opens it (signed out, with the token).
const w = await page({ signedIn: false, width: 1600, height: 900 });
await w.goto(`${base}/wall?k=${token}`, { waitUntil: "networkidle", timeout: TIMEOUT });
await w.screenshot({ path: `${out}/03-wall.png` });

// 4. Without the token, signed out: sent to sign in.
const anon = await page({ signedIn: false, width: 1280, height: 800 });
await anon.goto(`${base}/wall`, { waitUntil: "networkidle", timeout: TIMEOUT });
const redirected = anon.url();
await anon.screenshot({ path: `${out}/04-wall-signed-out.png` });

// 5. Ana checks out: gone from the wall on its next read.
await strip.getByRole("button", { name: "Check out" }).click();
await strip.getByRole("button", { name: "I'm here" }).waitFor();
await w.reload({ waitUntil: "networkidle", timeout: TIMEOUT });
const wallText = await w.locator('[data-testid="hub-wall"]').innerText();

// 6. /llms.txt as an assistant reads it.
const llms = await (await fetch(`${base}/llms.txt`)).text();
writeFileSync(`${out}/05-llms.txt`, llms);

console.log(JSON.stringify({ signedOutWallLandsOn: redirected, anaOnWallAfterCheckout: wallText.includes("Ana Sample"),
  llmsFirstLine: llms.split("\n")[0] }, null, 2));
await browser.close();
