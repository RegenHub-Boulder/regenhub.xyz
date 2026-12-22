#!/usr/bin/env node
// Screens for "Adjust membership" and subsidized desks (T-1416) against the local preview
// (apps/web/test/preview/membership-server.mjs + next dev). Fictional people only; drives the real UI and API.
// Usage: PLAYWRIGHT_DIR=<dir with node_modules/playwright> node membership-shots.mjs <base> <outdir>
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const { chromium } = createRequire(process.env.PLAYWRIGHT_DIR + "/")("playwright");

const base = process.argv[2] ?? "http://127.0.0.1:18893";
const out = process.argv[3] ?? "walkthrough/t1416";
const supa = process.env.PREVIEW_SUPABASE ?? "http://127.0.0.1:18898";
mkdirSync(out, { recursive: true });
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const c = await (await fetch(`${supa}/preview/session`)).json();
await ctx.addCookies([{ name: c.name, value: c.value, url: base }]);
const p = await ctx.newPage();
p.on("load", () => p.addStyleTag({ content: "nextjs-portal { display: none !important; }" }).catch(() => {}));
const box = () => p.locator('[data-testid="subscription-box"]');

// 1. Pat holds a Cold Desk with no billing. Adjust membership → Fully subsidized, with a reason and a review date.
await p.goto(`${base}/admin/members/7?tab=billing`, { waitUntil: "networkidle" });
await p.getByTestId("adjust-membership").click();
await p.getByLabel("Fully subsidized ($0/mo)").check();
await p.getByLabel("Reason (required)").fill("Facilities manager");
await p.getByLabel("Review by (optional)").fill("2027-06-30");
await box().screenshot({ path: `${out}/01-adjust-subsidized.png` });

// 2. Save: the box shows the subsidy, the reason and the review date; no "Card · Stripe", no "Next renewal".
await p.getByRole("button", { name: "Make subsidized" }).click();
await p.getByTestId("subsidy-details").waitFor();
await p.waitForLoadState("networkidle");
await box().screenshot({ path: `${out}/02-subsidized.png` });
const rail = await p.getByTestId("subscription-rail").textContent();
if (!/Subsidized/.test(rail ?? "")) throw new Error(`rail badge says ${rail}`);

// 2b. A card member: the confirmation says what ends and what stays (not submitted: the preview has no Stripe).
await p.goto(`${base}/admin/members/9?tab=billing`, { waitUntil: "networkidle" });
await p.getByTestId("adjust-membership").click();
await p.getByLabel("Fully subsidized ($0/mo)").check();
await p.getByLabel("Reason (required)").fill("Facilities manager");
await box().screenshot({ path: `${out}/02b-card-to-subsidized.png` });
const summary = await p.getByTestId("subsidy-summary").textContent();
if (!/Ends their Stripe billing now.*Keeps desk access and their door code/.test(summary ?? "")) throw new Error(`summary: ${summary}`);

// 3. End subsidy: the confirmation says what ends and what stays.
await p.goto(`${base}/admin/members/8?tab=billing`, { waitUntil: "networkidle" });
await p.getByRole("button", { name: "End subsidy" }).click();
await box().screenshot({ path: `${out}/03-end-subsidy.png` });

// 4. A new desk member who starts subsidized, in one submission.
await p.goto(`${base}/admin/members/new`, { waitUntil: "networkidle" });
await p.getByLabel("Name *").fill("Lou Sample");
await p.getByLabel("Email").fill("lou@example.test");
await p.getByLabel("Start as fully subsidized ($0/mo)").check();
await p.getByLabel("Reason *").fill("Facilities manager");
await p.locator("form").screenshot({ path: `${out}/04-new-member-subsidized.png` });
await p.getByRole("button", { name: "Add member" }).click();
await p.waitForURL(/\/admin\/members$/);
await p.waitForLoadState("networkidle");

// 5. Billing lists every live membership: the subsidized ones say so, with their reason, at $0.
// (The members list reads auth users through Supabase's admin API, which this preview doesn't serve.)
await p.goto(`${base}/admin/billing`, { waitUntil: "networkidle" });
const table = p.locator("table").first();
await table.screenshot({ path: `${out}/05-billing.png` });
for (const who of ["Pat Example", "Dana Example", "Lou Sample"]) {
  const text = await table.locator("tr", { hasText: who }).textContent();
  if (!/Subsidized/.test(text ?? "")) throw new Error(`${who} isn't shown as subsidized on Billing: ${text}`);
}

// Greyscale check: the subsidy box still reads without colour.
await p.goto(`${base}/admin/members/7?tab=billing`, { waitUntil: "networkidle" });
await p.addStyleTag({ content: "html { filter: grayscale(1); }" });
await box().screenshot({ path: `${out}/06-subsidized-greyscale.png` });
await browser.close();
console.log(`shots in ${out}`);
