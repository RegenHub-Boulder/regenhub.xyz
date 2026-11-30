#!/usr/bin/env node
// T-538: the home page leads with coworking. Shots of the staging preview's home at 1280x800 and 390x844 (first
// screen and full page). With "after" it checks the first screen: it says coworking, and the "Try a free day"
// button sits inside it, above "See what's on"; the nights and "Work here" follow.
// Usage: PLAYWRIGHT_DIR=<dir holding node_modules/playwright> node scripts/staging/home-coworking-shots.mjs <base> <before|after> [outdir]
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const { chromium } = createRequire(process.env.PLAYWRIGHT_DIR + "/")("playwright");
const BASE = process.argv[2] ?? "http://127.0.0.1:19380";
const WHEN = process.argv[3] ?? "after";
const OUT = process.argv[4] ?? "walkthrough/home-coworking";
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
const fail = (m) => { console.error("FAIL:", m); process.exitCode = 1; };

for (const [label, viewport] of [["1280", { width: 1280, height: 800 }], ["390", { width: 390, height: 844 }]]) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: label === "390" ? 2 : 1, reducedMotion: "reduce" });
  const page = await ctx.newPage();
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/${WHEN}-${label}-top.png` });
  await page.screenshot({ path: `${OUT}/${WHEN}-${label}-full.png`, fullPage: true });
  console.log(`${OUT}/${WHEN}-${label}-{top,full}.png`);

  if (WHEN === "after") {
    const h1 = (await page.locator("h1").innerText()).toLowerCase();
    if (!h1.includes("cowork")) fail(`h1 doesn't say coworking (${label}): ${h1}`);
    const cta = page.getByTestId("home-primary-cta");
    const box = await cta.boundingBox();
    if (!box || box.y + box.height > viewport.height) fail(`free-day button not in the first screen (${label}): ${JSON.stringify(box)}`);
    if ((await cta.getAttribute("href")) !== "/freeday") fail(`primary CTA goes to ${await cta.getAttribute("href")}`);
    if (!(await cta.innerText()).includes("Try a free day")) fail(`primary CTA says ${await cta.innerText()}`);
    const second = page.getByRole("link", { name: "See what's on" });
    if ((await second.getAttribute("href")) !== "/events") fail("secondary CTA isn't /events");
    const nights = await page.locator("[data-testid=home-night]").count();
    if (nights === 0) fail(`no nights on home (${label})`);
    if (!(await page.getByTestId("home-work-here").isVisible())) fail(`no "Work here" (${label})`);
    const order = await page.evaluate(() => {
      const y = (s) => document.querySelector(s)?.getBoundingClientRect().top ?? -1;
      return { nights: y("[data-testid=home-nights]"), work: y("[data-testid=home-work-here]"), plans: y("[data-testid=home-member-plans]") };
    });
    if (!(order.nights < order.work && order.work < order.plans)) fail(`order is not nights, work here, plans: ${JSON.stringify(order)}`);
    console.log(label, "h1:", h1, "| cta box:", JSON.stringify(box), "| order:", JSON.stringify(order));
  }
  await ctx.close();
}
await browser.close();
