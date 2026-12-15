#!/usr/bin/env node
// Real-browser walkthrough screenshots for T-781 using only local stand-ins (zero prod DB, zero live Techne,
// zero external network). Drives local Chromium via CDP (Node 22+ built-in WebSocket) so it needs no extra deps.
//
// Usage: node scripts/staging/t-781-shots.mjs [portBase] [outdir]
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const B = Number(process.argv[2] ?? "18870");
const OUT = resolve(ROOT, process.argv[3] ?? "walkthrough/t-781");
const CHROMIUM = process.env.CHROMIUM_BIN || "/usr/bin/chromium";

mkdirSync(OUT, { recursive: true });
const workDir = mkdtempSync(join(tmpdir(), "t781-preview-"));
const stateDir = join(workDir, "state");
mkdirSync(stateDir, { recursive: true, mode: 0o700 });

const HUB = "did:plc:regenhubstaging";
const STEWARD = "did:plc:stewardstaging";
const ANA = "did:plc:anastaging";

const children = [];
const servers = [];

function cleanup() {
  for (const s of servers) {
    try { s.close(); } catch {}
  }
  for (const p of children) {
    try { p.kill("SIGTERM"); } catch {}
  }
  try { rmSync(workDir, { recursive: true, force: true }); } catch {}
}
process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(130); });
process.on("SIGTERM", () => { cleanup(); process.exit(143); });

// Seed sample people + one existing upcoming event + one RSVP so /admin/events exercises batched fetchAttendances.
writeFileSync(
  join(stateDir, "people.json"),
  JSON.stringify([
    { did: STEWARD, handle: "steward-sample.techne.town", name: "RegenHub steward (sample)" },
    { did: ANA, handle: "ana-sample.techne.town", name: "Ana, member with no role (sample)" },
  ]),
);
writeFileSync(join(stateDir, "seed.json"), JSON.stringify({ collective: HUB, steward: STEWARD, events: {} }));

const future1Start = new Date(Date.now() + 3 * 86_400_000);
future1Start.setUTCHours(23, 20, 0, 0);
const future1End = new Date(future1Start.getTime() + 2 * 3600_000);
const eventRkey = "3m781seed0001";
const eventUri = `at://${HUB}/community.lexicon.calendar.event/${eventRkey}`;
const nowIso = new Date().toISOString();

writeFileSync(
  join(stateDir, "standin-records.json"),
  JSON.stringify([
    {
      uri: `at://${HUB}/pub.techne.draft.membership/mb-self-${STEWARD}`,
      cid: "bafystandinmembership",
      author: HUB,
      collection: "pub.techne.draft.membership",
      source: "public",
      value: { $type: "pub.techne.draft.membership", subject: STEWARD, role: 40, createdAt: nowIso },
      time: nowIso,
    },
    {
      uri: eventUri,
      cid: "bafystandinevent1",
      author: HUB,
      collection: "community.lexicon.calendar.event",
      source: "public",
      value: {
        $type: "community.lexicon.calendar.event",
        mode: "community.lexicon.calendar.event#inperson",
        status: "community.lexicon.calendar.event#scheduled",
        name: "420 Happy Hour",
        description: "Wind down the week with the hub.",
        startsAt: future1Start.toISOString(),
        endsAt: future1End.toISOString(),
        locations: [{ $type: "community.lexicon.location.address", name: "RegenHub", street: "1515 Walnut St, Suite 200", locality: "Boulder", region: "CO", postalCode: "80302", country: "US" }],
        uris: [{ $type: "community.lexicon.calendar.event#uri", uri: "https://regenhub.xyz/events/happy-hour", name: "420 Happy Hour" }],
        createdAt: nowIso,
      },
      time: nowIso,
    },
    {
      uri: `at://${HUB}/pub.techne.draft.event.config/${eventRkey}-cfg`,
      cid: "bafystandincfg1",
      author: HUB,
      collection: "pub.techne.draft.event.config",
      source: "public",
      value: { $type: "pub.techne.draft.event.config", event: { uri: eventUri, cid: "bafystandinevent1" }, attendance: "open", timezone: "America/Denver", createdAt: nowIso },
      time: nowIso,
    },
    {
      uri: `at://${HUB}/pub.techne.draft.event.listing/${eventRkey}-ctx`,
      cid: "bafystandinctx1",
      author: HUB,
      collection: "pub.techne.draft.event.listing",
      source: "public",
      value: { $type: "pub.techne.draft.event.listing", event: { uri: eventUri, cid: "bafystandinevent1" }, createdAt: nowIso },
      time: nowIso,
    },
    {
      uri: `at://${ANA}/community.lexicon.calendar.rsvp/3m781rsvp0001`,
      cid: "bafystandinrsvp1",
      author: ANA,
      collection: "community.lexicon.calendar.rsvp",
      source: "public",
      value: { $type: "community.lexicon.calendar.rsvp", subject: { uri: eventUri, cid: "bafystandinevent1" }, status: "community.lexicon.calendar.rsvp#going", createdAt: nowIso },
      time: nowIso,
    },
  ]),
);

// Staging-only preload so fetching https://luma.com/5cmns1z1 in POST /api/portal/events/import-luma
// returns a realistic Luma HTML page (matching the real JSON-LD + __NEXT_DATA__ shape) without hitting the network.
const lumaStart = new Date(Date.now() + 5 * 86_400_000);
lumaStart.setUTCHours(1, 0, 0, 0); // 6pm MST
const lumaEnd = new Date(lumaStart.getTime() + 3 * 3600_000);
const preloadPath = join(workDir, "luma-stub.cjs");
writeFileSync(
  preloadPath,
  `
const origFetch = globalThis.fetch;
const LUMA_HTML = ${JSON.stringify(`<!doctype html><html><head>
<script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    "@type": "Event",
    name: "Sodality & Logos Salon",
    url: "https://luma.com/5cmns1z1",
    startDate: lumaStart.toISOString(),
    endDate: lumaEnd.toISOString(),
    description: "An open evening conversation hosted by Sodality & Logos at RegenHub Boulder. Doors open at 6pm.",
    location: {
      "@type": "Place",
      name: "Regen Hub",
      address: { "@type": "PostalAddress", streetAddress: "Regen Hub", addressLocality: "Boulder" },
    },
  })}</script>
<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: {
        initialData: {
          data: {
            event: {
              name: "Sodality & Logos Salon",
              geo_address_info: {
                address: "Regen Hub",
                short_address: "1515 Walnut St Ste 200, Boulder, CO",
                full_address: "Regen Hub, 1515 Walnut St Ste 200, Boulder, CO 80302, USA",
              },
            },
          },
        },
      },
    },
  })}</script>
</head></html>`)};
globalThis.fetch = function(input, init) {
  const u = typeof input === "string" ? input : input instanceof URL ? input.href : input && input.url;
  if (u === "https://luma.com/5cmns1z1" || u === "https://lu.ma/5cmns1z1") {
    return Promise.resolve(new Response(LUMA_HTML, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }));
  }
  return origFetch.call(this, input, init);
};
`,
);

// 1. Empty AppView stand-in (port B+1)
const appview = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end('{"records":[]}');
});
servers.push(appview);
await new Promise((r) => appview.listen(B + 1, "127.0.0.1", r));

// 2. Empty Luma iCal feed stand-in (port B+5)
const ics = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/calendar" });
  res.end("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n");
});
servers.push(ics);
await new Promise((r) => ics.listen(B + 5, "127.0.0.1", r));

// 3. Techne stand-in (port B+3) & Supabase stand-in (port B+4)
const techneProc = spawn(
  "node",
  [join(ROOT, "scripts/staging/techne-standin.mjs"), "--port", String(B + 3), "--appview", `http://127.0.0.1:${B + 1}`, "--state", stateDir],
  { stdio: ["ignore", "pipe", "pipe"] },
);
const supaProc = spawn(
  "node",
  [join(ROOT, "scripts/staging/supabase-standin.mjs"), "--port", String(B + 4), "--state", stateDir],
  { stdio: ["ignore", "pipe", "pipe"] },
);
children.push(techneProc, supaProc);
let supaStderr = "";
supaProc.stderr.on("data", (d) => { supaStderr += d.toString(); });

// 4. Next.js app (port B)
const nextProc = spawn(join(ROOT, "apps/web/node_modules/.bin/next"), ["start", "-H", "127.0.0.1", "-p", String(B)], {
  cwd: join(ROOT, "apps/web"),
  env: {
    ...process.env,
    NODE_OPTIONS: `--require ${preloadPath}`,
    REGENOS_BASE_URL: `http://127.0.0.1:${B + 3}`,
    REGENOS_COLLECTIVE_DID: HUB,
    TECHNE_SIGNIN_ENABLED: "true",
    TECHNE_STAGING_STANDIN: "1",
    TECHNE_STANDIN_URL: `http://127.0.0.1:${B + 3}`,
    SUPABASE_INTERNAL_URL: `http://127.0.0.1:${B + 4}`,
    NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${B + 4}`,
    NEXT_PUBLIC_SITE_URL: `http://127.0.0.1:${B}`,
    SUPABASE_SERVICE_ROLE_KEY: "staging",
    NODE_ENV: "production",
    LUMA_ICS_URL: `http://127.0.0.1:${B + 5}/ics`,
    CRON_SECRET: "staging-only",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
children.push(nextProc);
let nextStderr = "";
nextProc.stderr.on("data", (d) => { nextStderr += d.toString(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitHttp(url, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return;
    } catch {}
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${url}. supa:\n${supaStderr}\nnext:\n${nextStderr}`);
}

await waitHttp(`http://127.0.0.1:${B + 3}/plc/${encodeURIComponent(STEWARD)}`);
await waitHttp(`http://127.0.0.1:${B + 4}/rest/v1/members?select=id`);
await waitHttp(`http://127.0.0.1:${B}/admin/events`);

// 5. Launch Chromium with remote debugging on an ephemeral port
const chromeDir = join(workDir, "chrome-profile");
mkdirSync(chromeDir, { recursive: true });
const chrome = spawn(
  CHROMIUM,
  [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--remote-debugging-port=0",
    `--user-data-dir=${chromeDir}`,
    "about:blank",
  ],
  { stdio: ["ignore", "pipe", "pipe"] },
);
children.push(chrome);

const wsUrl = await new Promise((resolveUrl, rejectUrl) => {
  let buf = "";
  const timer = setTimeout(() => rejectUrl(new Error(`Chromium DevTools URL timeout. stderr:\n${buf}`)), 15_000);
  chrome.stderr.on("data", (chunk) => {
    buf += chunk.toString();
    const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buf);
    if (m) {
      clearTimeout(timer);
      resolveUrl(m[1]);
    }
  });
});

// Connect to the first page target via DevTools
const debugOrigin = wsUrl.replace(/^ws:/, "http:").replace(/\/devtools\/.*$/, "");
const targets = await (await fetch(`${debugOrigin}/json/list`)).json();
const pageTarget = targets.find((t) => t.type === "page");
if (!pageTarget?.webSocketDebuggerUrl) throw new Error("No Chromium page target found");

const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
await new Promise((ok, err) => { ws.addEventListener("open", ok); ws.addEventListener("error", err); });

let nextId = 1;
const pending = new Map();
ws.addEventListener("message", (evt) => {
  const msg = JSON.parse(String(evt.data));
  if (msg.id && pending.has(msg.id)) {
    const { ok, fail } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) fail(new Error(msg.error.message));
    else ok(msg.result);
  }
});
const cdp = (method, params = {}) =>
  new Promise((ok, fail) => {
    const id = nextId++;
    pending.set(id, { ok, fail });
    ws.send(JSON.stringify({ id, method, params }));
  });

await cdp("Page.enable");
await cdp("Runtime.enable");
await cdp("Emulation.setTimezoneOverride", { timezoneId: "America/Denver" });

async function evalJs(expression) {
  const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`JS error: ${r.exceptionDetails.text} ${JSON.stringify(r.exceptionDetails.exception?.description)}`);
  return r.result?.value;
}

async function waitFor(fnExpr, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    // A navigation mid-poll destroys the page's context; poll again rather than abort.
    const v = await evalJs(fnExpr).catch((err) => {
      if (/context was destroyed|Cannot find context/i.test(String(err?.message))) return null;
      throw err;
    });
    if (v) return v;
    await sleep(150);
  }
  const text = await evalJs("document.body?.innerText?.slice(0, 600) ?? \"\"").catch(() => "");
  throw new Error(`Timed out waiting for: ${fnExpr}\n${text}`);
}

async function goto(url) {
  await cdp("Page.navigate", { url });
  await waitFor(`document.readyState === "complete"`);
  await sleep(500);
}

async function setViewport(width, height, mobile = false) {
  await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile });
  await sleep(250);
}

async function screenshot(filename, { fullPage = false } = {}) {
  const opts = { format: "png" };
  if (fullPage) {
    const metrics = await cdp("Page.getLayoutMetrics");
    const h = Math.ceil(metrics.cssContentSize?.height ?? metrics.contentSize?.height ?? 1000);
    const w = Math.ceil(metrics.cssContentSize?.width ?? metrics.contentSize?.width ?? 1280);
    opts.captureBeyondViewport = true;
    opts.clip = { x: 0, y: 0, width: w, height: h, scale: 1 };
  }
  const { data } = await cdp("Page.captureScreenshot", opts);
  const path = join(OUT, filename);
  writeFileSync(path, Buffer.from(data, "base64"));
  console.log("wrote", path);
}

const BASE = `http://127.0.0.1:${B}`;

// Desktop viewport
await setViewport(1280, 960, false);
await goto(`${BASE}/admin/events`);
await waitFor(`!![...document.querySelectorAll("button")].find((b) => b.textContent.includes("Sign in with Techne"))`);
await evalJs(`[...document.querySelectorAll("button")].find((b) => b.textContent.includes("Sign in with Techne")).click()`);
await waitFor(`!![...document.querySelectorAll("a")].find((a) => a.textContent.includes("RegenHub steward"))`);
await evalJs(`[...document.querySelectorAll("a")].find((a) => a.textContent.includes("RegenHub steward")).click()`);
await waitFor(`!!document.querySelector("[data-testid='import-luma-toggle']")`);
await sleep(400);

// Assert no 429 lockout banner
const lockoutBanner = await evalJs(`document.body.innerText.includes("Edit and Remove are off")`);
if (lockoutBanner) throw new Error("Unexpected 429 lockout banner on /admin/events");

// Click "Import from Luma", paste https://luma.com/5cmns1z1, and click Fetch
await evalJs(`document.querySelector("[data-testid='import-luma-toggle']").click()`);
await waitFor(`!!document.querySelector("[data-testid='luma-import-input']")`);
await evalJs(`(() => {
  const el = document.querySelector("[data-testid='luma-import-input']");
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  setter.call(el, "https://luma.com/5cmns1z1");
  el.dispatchEvent(new Event("input", { bubbles: true }));
})()`);
await evalJs(`document.querySelector("[data-testid='luma-import-fetch']").click()`);
await waitFor(`document.querySelector("#ev-name")?.value === "Sodality & Logos Salon"`);
await sleep(300);

const prefilled = await evalJs(`({
  name: document.querySelector("#ev-name")?.value,
  place: document.querySelector("#ev-place")?.value,
  street: document.querySelector("#ev-street")?.value,
  postal: document.querySelector("#ev-postal")?.value,
  linkUrl: document.querySelector("#ev-link-url")?.value,
  linkName: document.querySelector("#ev-link-name")?.value,
})`);
console.log("prefilled:", JSON.stringify(prefilled));

// Screenshot 1: Desktop /admin/events showing Import from Luma input + prefilled New Event form
await screenshot("01-admin-events-luma-import.png", { fullPage: true });

// Screenshot 2: Mobile viewport /admin/events
await setViewport(390, 844, true);
await evalJs(`window.scrollTo(0, 0)`);
await sleep(300);
await screenshot("02-admin-events-phone.png", { fullPage: true });

// Switch back to desktop, submit the prefilled New Event form, then open the detail page
await setViewport(1280, 900, false);
await evalJs(`[...document.querySelectorAll("button[type='submit']")].find((b) => b.textContent.includes("Create event")).click()`);
await waitFor(`!![...document.querySelectorAll("h3")].find((h) => h.textContent.includes("Sodality & Logos Salon"))`, 20_000);
await sleep(400);

const detailHref = await evalJs(`(() => {
  const cards = [...document.querySelectorAll(".glass-panel")];
  const card = cards.find((c) => c.querySelector("h3")?.textContent?.includes("Sodality & Logos Salon"));
  return card?.querySelector("a[href^='/events/']")?.getAttribute("href") ?? null;
})()`);
if (!detailHref) throw new Error("Could not find detail page link for created event");
console.log("detailHref:", detailHref);

await goto(`${BASE}${detailHref}`);
await waitFor(`!!document.querySelector("[data-testid='event-external-links']")`);
await sleep(400);

const linkInfo = await evalJs(`(() => {
  const a = document.querySelector("[data-testid='event-external-links'] a");
  return a ? { text: a.textContent.trim(), href: a.href, target: a.target, rel: a.rel } : null;
})()`);
console.log("detail link:", JSON.stringify(linkInfo));

// Screenshot 3: Desktop /events/<did>/<rkey> showing rendered "Register on Luma" external link
await screenshot("03-event-detail-luma-link.png", { fullPage: false });

ws.close();
console.log("done!");
process.exit(0);
