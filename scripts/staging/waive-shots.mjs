#!/usr/bin/env node
// Screens for "Waive open invoice" (T-1513) against the local preview (apps/web/test/preview/waive-server.mjs + next
// dev). Fictional people only; drives the real UI and API, and checks what the database says after.
// Usage: PLAYWRIGHT_DIR=<dir with node_modules/playwright> CHROMIUM_PATH=<chrome-headless-shell> node waive-shots.mjs <base> <outdir>
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const { chromium } = createRequire(process.env.PLAYWRIGHT_DIR + "/")("playwright");

const base = process.argv[2] ?? "http://127.0.0.1:18893";
const out = process.argv[3] ?? "walkthrough/t1513";
const supa = process.env.PREVIEW_SUPABASE ?? "http://127.0.0.1:18898";
mkdirSync(out, { recursive: true });
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const c = await (await fetch(`${supa}/preview/session`)).json();
await ctx.addCookies([{ name: c.name, value: c.value, url: base }]);
const p = await ctx.newPage();
p.setDefaultTimeout(180_000);
p.setDefaultNavigationTimeout(300_000);
p.on("load", () => p.addStyleTag({ content: "nextjs-portal { display: none !important; }" }).catch(() => {}));
const box = () => p.locator('[data-testid="subscription-box"]');

// 1. Pat is past due on renewal #42365; the crypto invoices list has Waive… on the open one only.
await p.goto(`${base}/admin/members/7?tab=billing`, { waitUntil: "networkidle" });
await box().screenshot({ path: `${out}/01-past-due.png` });
const waives = await p.getByRole("button", { name: "Waive…" }).count();
if (waives !== 1) throw new Error(`expected one Waive… button, saw ${waives}`);

// 2. Waive… opens the confirm: what's forgiven, what carries on, and a required reason.
await p.getByRole("button", { name: "Waive…" }).click();
const dialog = p.locator("dialog[open]");
const confirm = dialog.getByRole("button", { name: /^Waive \$150\.00/ });
if (await confirm.isEnabled()) throw new Error("Waive is enabled without a reason");
await dialog.getByLabel(/Why/).fill("Desk closed for repairs most of the month");
await dialog.screenshot({ path: `${out}/02-confirm.png` });
const words = await dialog.textContent();
if (!/Forgive \$150\.00 \(invoice #42365\)\. They aren.t charged for it; their membership carries on/.test(words ?? "")) throw new Error(`confirm text: ${words}`);

// 3. Confirm: the invoice is void, the status is active again, and the result says the next period is billed.
await confirm.click();
await p.getByTestId("waive-result").filter({ hasText: "Waived" }).waitFor();
// The page refreshes in place: the status, the renewal date and the invoice row catch up.
await p.getByTestId("subscription-status").filter({ hasText: "Active" }).waitFor();
await box().screenshot({ path: `${out}/03-waived.png` });
const result = await p.getByTestId("waive-result").textContent();
if (!/Waived \$150\.00\. The next period will be billed as usual\. No longer past due\./.test(result ?? "")) throw new Error(`result: ${result}`);
await p.reload({ waitUntil: "networkidle" });
const status = await p.getByTestId("subscription-status").textContent();
if (!/Active/.test(status ?? "")) throw new Error(`status after waive: ${status}`);
if (await p.getByRole("button", { name: "Waive…" }).count() !== 0) throw new Error("a Waive… button is still there");

// 4. The member's activity says who waived what, and why.
await p.goto(`${base}/admin/members/7?tab=activity`, { waitUntil: "networkidle" });
const row = p.locator("li", { hasText: "Invoice waived" }).first();
await row.screenshot({ path: `${out}/04-activity.png` });
if (!/\$150\.00 · USDC invoice #42365 · next period billed as usual, no longer past due · Desk closed for repairs/.test(await row.textContent() ?? "")) {
  throw new Error(`activity: ${await row.textContent()}`);
}

// Greyscale: the box after the waive still reads without colour.
await p.goto(`${base}/admin/members/7?tab=billing`, { waitUntil: "networkidle" });
await p.addStyleTag({ content: "html { filter: grayscale(1); }" });
await box().screenshot({ path: `${out}/05-waived-greyscale.png` });
await browser.close();
console.log(`shots in ${out}`);
