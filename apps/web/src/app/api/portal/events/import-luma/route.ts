import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/admin";
import {
  backfillMissingDescriptions,
  extractLumaUrls,
  fetchLumaHtml,
  parseLumaHtml,
  type ParsedLumaEvent,
} from "@/lib/lumaImport";
import { regenosCollectiveDid } from "@/lib/regenos/config";
import { techneConfig } from "@/lib/techne/config";
import { sameSiteJson, tooMany, withinIpLimit } from "@/lib/techne/guard";
import { stewardCheck } from "@/lib/techne/roster";
import { currentTechne } from "@/lib/techne/webSession";

const MAX_PASTE_CHARS = 1_000_000;
const MAX_LUMA_URLS = 20;
const MAX_LUMA_EVENTS = 25;

/**
 * POST /api/portal/events/import-luma
 *
 * Body: `{ text: string }` — pasted luma.com / lu.ma URLs and/or a Luma page's HTML.
 * Gated like /api/portal/events/write: signed in with Techne and facilitator or
 * above in RegenHub's roster, read fresh. Fetches allowed Luma hosts server-side,
 * parses JSON-LD (with __NEXT_DATA__ address fallback), and returns candidates for
 * the steward to review. Never writes events.
 */
export async function POST(request: Request) {
  const config = techneConfig();
  const collective = regenosCollectiveDid();
  if (!config || !collective) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const refused = sameSiteJson(request);
  if (refused) return refused;

  const admin = createServiceClient();
  const techne = await currentTechne(admin);
  if (!techne) {
    return NextResponse.json(
      { error: "Your Techne sign-in has ended. Sign in with Techne again, then retry." },
      { status: 401 },
    );
  }
  if (!(await withinIpLimit(admin, request, "events"))) return tooMany();

  const check = await stewardCheck(collective, techne.did);
  if (!check) {
    return NextResponse.json(
      { error: "Couldn't read RegenHub's roles from Techne just now. Try again in a moment." },
      { status: 503 },
    );
  }
  if (!check.steward) {
    return NextResponse.json(
      { error: "Only RegenHub's facilitators and managers on Techne can import events." },
      { status: 403 },
    );
  }

  const body = (await request.json().catch(() => null)) as { text?: unknown } | null;
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text) return NextResponse.json({ error: "Paste a luma.com URL or page HTML." }, { status: 400 });
  if (text.length > MAX_PASTE_CHARS) {
    return NextResponse.json({ error: "Paste is too large." }, { status: 413 });
  }

  const events: ParsedLumaEvent[] = [];
  const errors: string[] = [];

  const fromPaste = parseLumaHtml(text);
  events.push(...fromPaste);

  const have = new Set(events.map((e) => e.url.replace(/\/+$/, "")));
  const allUrls = extractLumaUrls(text);
  const urls = allUrls.slice(0, MAX_LUMA_URLS);
  if (allUrls.length > urls.length) {
    errors.push(`Only the first ${MAX_LUMA_URLS} Luma links were fetched; paste the rest separately.`);
  }
  for (const url of urls) {
    if (have.has(url)) continue;
    try {
      const { url: finalUrl, html } = await fetchLumaHtml(url);
      // The page's own URL names the event only when the page holds one event (a calendar page holds many).
      const found = parseLumaHtml(html);
      const parsed = found.length === 1 && !found[0].url ? [{ ...found[0], url: finalUrl }] : found;
      if (parsed.length === 0) errors.push(`${url}: no JSON-LD events found`);
      events.push(...parsed);
    } catch (err) {
      errors.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const seen = new Set<string>();
  const unique: ParsedLumaEvent[] = [];
  for (const e of events) {
    const key = e.url || `${e.name}|${e.startAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(e);
  }
  if (unique.length > MAX_LUMA_EVENTS) {
    errors.push(`Showing the first ${MAX_LUMA_EVENTS} of ${unique.length} events.`);
    unique.length = MAX_LUMA_EVENTS;
  }

  const enriched = await backfillMissingDescriptions(unique);

  return NextResponse.json({ events: enriched, errors });
}
