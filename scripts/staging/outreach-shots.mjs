#!/usr/bin/env node
// Screens for People → Outreach (T-661) against the local preview (apps/web/test/preview/people-server.mjs + next dev),
// signed in as Cy, a co-op member who isn't a site admin. Fictional people only.
// Usage: PLAYWRIGHT_DIR=<dir with node_modules/playwright> node outreach-shots.mjs <base> <outdir>
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const { chromium } = createRequire(process.env.PLAYWRIGHT_DIR + "/")("playwright");

const base = process.argv[2] ?? "http://127.0.0.1:18790";
const out = process.argv[3] ?? "walkthrough/t661";
const supa = process.env.PREVIEW_SUPABASE ?? "http://127.0.0.1:18795";
mkdirSync(out, { recursive: true });
const c = await (await fetch(`${supa}/preview/session?as=coop`)).json();
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addCookies([{ name: c.name, value: c.value, url: base }]);
const p = await ctx.newPage();
p.on("load", () => p.addStyleTag({ content: "nextjs-portal { display: none !important; }" }).catch(() => {}));
const check = (ok, what) => { if (!ok) throw new Error(`outreach-shots: ${what}`); console.log(`ok: ${what}`); };

await p.goto(`${base}/admin/people?tab=outreach`, { waitUntil: "networkidle" });
const tabs = await p.locator('nav[aria-label="People"] a').allTextContents();
check(tabs.map((t) => t.trim().replace(/\d+$/, "")).join(",") === "Applications,Free days,Outreach", `co-op tabs: ${tabs.join(", ")}`);
check(await p.locator('[data-testid="lead-row"]').count() >= 5, "leads listed");
check(!(await p.content()).includes("ana@example.test"), "members are not leads");
await p.screenshot({ path: `${out}/01-outreach.png`, fullPage: true });

// Sam: claim, add a note, mark Prime Boulder.
const sam = () => p.locator('[data-testid="lead-row"]', { hasText: "Sam Rivera" });
await sam().getByRole("button", { name: "Claim to call" }).click();
await sam().getByText("You're calling").waitFor();
await sam().locator("summary").click();
await sam().getByLabel("Add a note").fill("Met at Agents night; lives in Boulder");
await sam().getByRole("button", { name: "Add note" }).click();
await sam().getByText("Met at Agents night; lives in Boulder").waitFor();
await sam().getByLabel(/Status for/).selectOption("prime_boulder");
await p.locator('[data-testid="lead-row"][data-status="prime_boulder"]', { hasText: "Sam Rivera" }).waitFor();
await sam().screenshot({ path: `${out}/02-claimed-noted.png` });
check(true, "claim, note and status saved");

// Lena: a location and a follow-up date, saved from the details form (only the changed fields are sent).
const lena = () => p.locator('[data-testid="lead-row"]', { hasText: "Lena Okafor" });
await lena().locator("summary").click();
await lena().getByLabel("Location").fill("Lives in Denver now");
await lena().getByLabel("Next follow-up").fill("2027-01-15");
await lena().getByRole("button", { name: "Save" }).click();
await lena().getByText("follow up Jan 15, 2027").waitFor();
check(await lena().getByText("Lives in Denver now").count() > 0, "location and follow-up saved");

await p.goto(`${base}/admin/people?tab=outreach&status=prime_boulder`, { waitUntil: "networkidle" });
const prime = await p.locator('[data-testid="lead-row"]').allTextContents();
check(prime.length === 2 && prime.some((t) => t.includes("Sam Rivera")) && prime.some((t) => t.includes("Jo Marsh")), "Prime Boulder filter");
await p.locator('[data-testid="lead-agent-panel"] summary').click();
await p.screenshot({ path: `${out}/03-prime-and-agent.png`, fullPage: true });

const csv = await (await p.request.get(`${base}/api/admin/leads/export?status=prime_boulder`)).text();
check(csv.startsWith("name,email,status") && csv.includes("sam@example.test"), "CSV download");

// The MCP consent page for a co-op member: register a client (DCR), then open /oauth/authorize.
const reg = await (await p.request.post(`${base}/oauth/register`, {
  data: { redirect_uris: ["http://127.0.0.1:9/cb"], client_name: "Claude Code" },
})).json();
const auth = new URLSearchParams({ client_id: reg.client_id, redirect_uri: "http://127.0.0.1:9/cb", response_type: "code",
  code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256", state: "x" });
await p.goto(`${base}/oauth/authorize?${auth}`, { waitUntil: "networkidle" });
const tier = await p.locator('[data-testid="mcp-tier"]').textContent();
check(/Co-op member/.test(tier ?? "") && /No billing/.test(tier ?? ""), `consent shows the tier: ${tier}`);
await p.screenshot({ path: `${out}/04-mcp-consent.png`, fullPage: true });

await p.goto(`${base}/admin/members`, { waitUntil: "networkidle" });
check(!p.url().includes("/admin/members"), `co-op member can't open Members (landed on ${p.url()})`);
await browser.close();
