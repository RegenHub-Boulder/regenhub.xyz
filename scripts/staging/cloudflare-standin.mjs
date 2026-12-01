#!/usr/bin/env node
// STAGING ONLY (T-497 site visits). A stand-in for Cloudflare's GraphQL Analytics API, so the preview's scoreboard
// (lib/siteVisitsData.ts, via CF_ANALYTICS_URL with TECHNE_STAGING_STANDIN=1) reads fictional daily visits in the shape
// Cloudflare answers with: the settings query (how far back the plan keeps days) and httpRequests1dGroups per day.
// Numbers are made up and steady: weekdays busier than weekends, a slow climb, a bump on Tuesdays (Techne Tuesdays).
// Usage: node cloudflare-standin.mjs --port 18598
import { createServer } from "node:http";

const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
const DAY = 86_400_000;

function dayRow(date) {
  const t = Date.parse(`${date}T00:00:00Z`);
  const dow = new Date(t).getUTCDay();
  const climb = Math.floor((t - Date.parse("2026-09-01T00:00:00Z")) / DAY / 7);
  const uniques = (dow === 0 || dow === 6 ? 22 : 38) + climb + (dow === 2 ? 25 : 0);
  return { dimensions: { date }, sum: { requests: uniques * 41, pageViews: Math.round(uniques * 2.6) }, uniq: { uniques } };
}

createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.method !== "POST" || !/^Bearer \S+/.test(req.headers.authorization ?? "")) {
      res.writeHead(403);
      return res.end(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }));
    }
    const { query = "", variables = {} } = JSON.parse(body || "{}");
    console.log(new Date().toISOString(), query.includes("settings") ? "settings" : `days ${variables.since}..${variables.until}`);
    if (query.includes("settings")) {
      return res.end(JSON.stringify({ data: { viewer: { zones: [{ settings: { httpRequests1dGroups: { enabled: true, notOlderThan: 31_536_000, maxDuration: 31 * 86_400 } } }] } }, errors: null }));
    }
    const rows = [];
    for (let t = Date.parse(`${variables.since}T00:00:00Z`); t <= Date.parse(`${variables.until}T00:00:00Z`); t += DAY) {
      rows.push(dayRow(new Date(t).toISOString().slice(0, 10)));
    }
    res.end(JSON.stringify({ data: { viewer: { zones: [{ httpRequests1dGroups: rows }] } }, errors: null }));
  });
}).listen(port, "127.0.0.1", () => console.log(`cloudflare stand-in on ${port}`));
