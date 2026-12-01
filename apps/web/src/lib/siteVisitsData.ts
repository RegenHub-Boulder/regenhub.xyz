/**
 * Reads regenhub.xyz's daily visits from Cloudflare's GraphQL Analytics API (T-497). Server only: the token never
 * leaves this file. `CF_ANALYTICS_TOKEN` (read-only, Zone Analytics Read) + `CF_ZONE_ID`; either unset = null, and the
 * scoreboard leaves the section out. A good read is kept an hour per server; a failed one is retried after 5 minutes,
 * so a Cloudflare outage doesn't slow every page load.
 */
import {
  DAYS_QUERY, REACH_QUERY, SiteVisitsError, chunkRange, oldestKept, parseDays, parseReach, siteVisits, wantedRange, type SiteVisits,
} from "./siteVisits";
import { monthOf } from "./scoreboard";

const ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";
/** Staging only: the preview's Cloudflare stand-in (scripts/staging/cloudflare-standin.mjs). Read only alongside the
 *  Techne stand-in, so a stray value in production can't send the token anywhere but Cloudflare. */
const endpoint = () => (process.env.TECHNE_STAGING_STANDIN === "1" && process.env.CF_ANALYTICS_URL) || ENDPOINT;
const KEEP_MS = 60 * 60_000;
const RETRY_MS = 5 * 60_000;
const TIMEOUT_MS = 8_000;

/** Null: not set up here. "failed": set up, but Cloudflare couldn't be read. */
export type SiteVisitsRead = SiteVisits | "failed" | null;

/** The last read, and the UTC day and Denver month it was for. */
let cache: { zone: string; day: string; at: number; ttl: number; value: SiteVisits | "failed" } | null = null;
/** A read under way, shared by requests that arrive meanwhile. */
let pending: { zone: string; day: string; read: Promise<SiteVisits | "failed"> } | null = null;

/** Tests only: forget the last read. */
export const clearSiteVisitsCache = () => {
  cache = null;
  pending = null;
};

async function ask(token: string, query: string, variables: Record<string, string>): Promise<unknown> {
  const res = await fetch(endpoint(), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
    cache: "no-store",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    // Cloudflare's own envelope on a refused call: { success: false, errors: [{ code, message }] }.
    const errors = (json as { errors?: { message?: string }[] } | null)?.errors;
    throw new SiteVisitsError(`Cloudflare answered ${res.status}${errors?.length ? `: ${errors.map((e) => e.message).join("; ")}` : ""}`);
  }
  return json;
}

async function readFresh(token: string, zoneTag: string, now: Date): Promise<SiteVisits> {
  const today = now.toISOString().slice(0, 10);
  const month = monthOf(now.toISOString());
  const range = wantedRange(today, month);
  // Ask how far back this plan reads, so the days query never asks for more (Cloudflare refuses the whole query then).
  // Best effort: if the settings can't be read, ask for the whole range.
  let oldest: string | null = null;
  // Days per query: Cloudflare refuses a range wider than the plan's maxDuration.
  let span = 100;
  try {
    const reach = parseReach(await ask(token, REACH_QUERY, { zoneTag }));
    if (!reach.enabled) throw new SiteVisitsError("Cloudflare doesn't give this zone daily request analytics (httpRequests1dGroups)");
    oldest = reach.notOlderThan != null ? oldestKept(now, reach.notOlderThan) : null;
    if (reach.maxDuration != null) span = Math.min(span, Math.max(1, Math.floor(reach.maxDuration / 86_400)));
  } catch (e) {
    if (e instanceof SiteVisitsError && /doesn't give/.test(e.message)) throw e;
    console.error("[site-visits] couldn't read how far back Cloudflare keeps days; asking for all of them", e instanceof Error ? e.message : e);
  }
  if (oldest && oldest < range.since) oldest = null; // the whole range is kept: nothing to mark
  const since = oldest ?? range.since;
  const days = [];
  for (const r of chunkRange(since, today, span)) days.push(...parseDays(await ask(token, DAYS_QUERY, { zoneTag, ...r })));
  return siteVisits(days, today, oldest, month);
}

export async function readSiteVisits(now = new Date()): Promise<SiteVisitsRead> {
  const token = process.env.CF_ANALYTICS_TOKEN?.trim();
  const zone = process.env.CF_ZONE_ID?.trim();
  if (!token || !zone) return null;
  // The UTC day and the Denver month the read is for: either changing (a new week, a new month) never reuses it.
  const day = `${now.toISOString().slice(0, 10)}|${monthOf(now.toISOString())}`;
  if (cache && cache.zone === zone && cache.day === day && now.getTime() - cache.at < cache.ttl) return cache.value;
  if (pending && pending.zone === zone && pending.day === day) return pending.read;
  const read = readFresh(token, zone, now).catch((e): "failed" => {
    console.error("[site-visits] read failed", e instanceof Error ? e.message : e);
    return "failed";
  }).then((value) => {
    cache = { zone, day, at: now.getTime(), ttl: value === "failed" ? RETRY_MS : KEEP_MS, value };
    if (pending?.read === read) pending = null;
    return value;
  });
  pending = { zone, day, read };
  return read;
}
