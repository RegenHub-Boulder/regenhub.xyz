#!/usr/bin/env node
// Screens for /admin/mail → Analytics (T-651) against the local preview (apps/web/test/preview/mail-server.mjs +
// next dev). Fictional mail only. Usage: PLAYWRIGHT_DIR=<dir with node_modules/playwright> node mail-analytics-shots.mjs <base> <outdir>
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const { chromium } = createRequire(process.env.PLAYWRIGHT_DIR + "/")("playwright");

const base = process.argv[2] ?? "http://127.0.0.1:18791";
const out = process.argv[3] ?? "walkthrough/t651";
const supa = process.env.PREVIEW_SUPABASE ?? "http://127.0.0.1:18796";
mkdirSync(out, { recursive: true });
const c = await (await fetch(`${supa}/preview/session`)).json();
const browser = await chromium.launch();

async function page(width, height) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  await ctx.addCookies([{ name: c.name, value: c.value, url: base }]);
  const p = await ctx.newPage();
  p.on("load", () => p.addStyleTag({ content: "nextjs-portal { display: none !important; }" }).catch(() => {}));
  return p;
}

for (const [w, h, tag] of [[1280, 800, "desktop"], [390, 844, "phone"]]) {
  const p = await page(w, h);
  await p.goto(`${base}/admin/mail?tab=analytics`, { waitUntil: "networkidle" });
  await p.locator('[data-testid="email-analytics"]').waitFor();
  // T-771: the scanner note is there, with its explanation open for the picture, and member names read as links.
  const note = p.locator('[data-testid="scanner-note-summary"]');
  if (!/automated inbox scanner clicks filtered/.test(await note.innerText().catch(() => ""))) { console.error("FAIL no scanner note"); process.exitCode = 1; }
  else await note.locator("summary").click();
  if (tag === "desktop") {
    console.log("clicked:", (await p.locator('[data-testid="stat-clicked"]').innerText()).replace(/\n/g, " | "));
    console.log("note:", (await note.locator("summary").innerText()).trim());
    const deco = await p.locator('[data-testid="analytics-problems"] a[href^="/admin/members/"]').first()
      .evaluate((a) => getComputedStyle(a).textDecorationLine).catch(() => "none");
    if (deco !== "underline") { console.error("FAIL member link not underlined:", deco); process.exitCode = 1; }
  }
  await p.screenshot({ path: `${out}/01-analytics-${tag}.png`, fullPage: true });
  await p.close();
}

const p = await page(1280, 800);
await p.goto(`${base}/admin/mail?tab=analytics`, { waitUntil: "networkidle" });
const stats = Object.fromEntries(await Promise.all(["sent", "delivered", "opened", "clicked", "bounced", "suppressed"].map(async (k) =>
  [k, (await p.locator(`[data-testid="stat-${k}"]`).innerText()).replace(/\s+/g, " ")])));
console.log(JSON.stringify(stats));
await p.locator('[data-testid="analytics-issues"]').screenshot({ path: `${out}/02-issues.png` });
const row = p.locator('[data-testid="analytics-suppressions"] li', { hasText: "reader7@example.test" });
await row.getByRole("button", { name: "Mail again" }).click();
await p.locator('[data-testid="analytics-suppressions"]').screenshot({ path: `${out}/03-mail-again-confirm.png` });
await row.getByRole("button", { name: "Yes, mail again" }).click();
await p.waitForFunction(() => !document.querySelector('[data-testid="analytics-suppressions"]')?.textContent?.includes("reader7@example.test"));
await p.locator('[data-testid="analytics-problems"]').evaluate((el) => el.closest("section")?.scrollIntoView());
await p.locator('[data-testid="analytics-problems"]').locator("xpath=ancestor::section").screenshot({ path: `${out}/04-after-mail-again.png` });
console.log("suppressed after:", (await p.locator('[data-testid="stat-suppressed"]').innerText()).replace(/\s+/g, " "));
await browser.close();
