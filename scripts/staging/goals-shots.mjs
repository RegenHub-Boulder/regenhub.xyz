#!/usr/bin/env node
// The scoreboard's two goals and "What it takes" (T-538) on the staging preview (T482_SCOREBOARD=1, with or without
// T497_LEAKS=1), as staff would use it: sign in as the sample steward, read both goal bars, read the model's
// sentences, change the churn in place and see the numbers move, then put them back. Checks that no steward pay
// amount renders (the long-term goal is one figure). Saves walkthrough/t538/NN-*.png at 1280 and 390 wide.
// Usage: PLAYWRIGHT_DIR=<dir holding node_modules/playwright> node scripts/staging/goals-shots.mjs [base] [outdir]
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import assert from "node:assert/strict";
const { chromium } = createRequire(process.env.PLAYWRIGHT_DIR + "/")("playwright");
const BASE = process.argv[2] ?? "http://127.0.0.1:18640";
const OUT = process.argv[3] ?? "walkthrough/t538";
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
let n = 0;
const shot = async (el, name) => {
  const file = `${OUT}/${String(++n).padStart(2, "0")}-${name}.png`;
  await el.screenshot({ path: file });
  console.log(file);
};

for (const width of [1280, 390]) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await ctx.newPage();
  await page.goto(BASE + "/admin/scoreboard", { waitUntil: "networkidle" });
  await page.waitForURL(/\/auth\/login\?next=%2Fadmin%2Fscoreboard/);
  await page.click("button:has-text('Sign in with Techne')");
  await page.waitForSelector("text=Pick a sample person");
  await page.click("text=RegenHub steward (sample)");
  await page.waitForURL(/\/admin\/scoreboard$/, { timeout: 20000 });
  await page.waitForSelector("[data-testid=what-it-takes]");
  // The sticky header would sit over a tall element's top in an element screenshot.
  await page.addStyleTag({ content: "header { position: static !important; }" });

  const short = await page.innerText("[data-testid=goal-short]");
  const long = await page.innerText("[data-testid=goal-long]");
  assert.match(short, /Short term:\s*\$2,750 by Jan 20, 2027/);
  assert.match(long, /Long term:\s*\$5,000 by Nov 19, 2027/);
  assert.match(long, /rent, running costs and a paid steward/);

  const model = page.locator("[data-testid=what-it-takes]");
  const before = await page.innerText("[data-testid=model-long]");
  assert.match(before, /To hold \$5,000 we need about [\d.,]+ new members a month, which means about [\d.,]+ free days approved a month\./);
  const body = await page.innerText("main");
  // No steward pay amount: the gap between the goals ($2,250) never sits beside the word steward.
  assert.doesNotMatch(body, /steward[^\n]{0,60}\$2,250|\$2,250[^\n]{0,60}steward/i);
  assert.doesNotMatch(body, /salary|wage|stipend/i);

  if (width === 1280) {
    await shot(page.locator("[data-testid=goal-short]").locator("xpath=ancestor::div[contains(@class,'glass-panel')][1]"), "two-goals-1280");
    await shot(model.locator("xpath=ancestor::div[contains(@class,'glass-panel')][1]"), "what-it-takes-1280");
    // Change churn in place: the numbers move, and "Back to our numbers" restores them.
    await page.fill("[data-testid=in-churn]", "10");
    const after = await page.innerText("[data-testid=model-long]");
    assert.notEqual(after, before);
    await shot(model.locator("xpath=ancestor::div[contains(@class,'glass-panel')][1]"), "churn-10-1280");
    await page.click("[data-testid=reset-model]");
    assert.equal(await page.innerText("[data-testid=model-long]"), before);
    console.log("model:", (await model.innerText()).replace(/\n+/g, " | "));
  } else {
    await shot(page.locator("[data-testid=goal-short]").locator("xpath=ancestor::div[contains(@class,'glass-panel')][1]"), "two-goals-390");
    await shot(model.locator("xpath=ancestor::div[contains(@class,'glass-panel')][1]"), "what-it-takes-390");
  }
  await ctx.close();
}
await browser.close();
console.log("ok");
