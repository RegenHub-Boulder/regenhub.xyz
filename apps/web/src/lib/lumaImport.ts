import { isoToLocalInput, type EventFormValues } from "@/lib/regenos/eventForm";
import { mapLimit } from "@/lib/mapLimit";
import { readCapped } from "@/lib/readCapped";

/**
 * One-way Luma → regenOS import without a Pro API key.
 *
 * Public Luma pages already ship schema.org JSON-LD. We parse that, never
 * call api.lu.ma. Two-way sync is out of scope.
 */

export type ParsedLumaEvent = {
  url: string;
  name: string;
  startAt: string | null;
  endAt: string | null;
  placeName: string;
  street: string;
  postalCode?: string;
  description: string;
};

const LUMA_HOSTS = new Set(["luma.com", "www.luma.com", "lu.ma", "www.lu.ma"]);
// One slug (an event or a calendar), or Luma's `/event/<id>`; not user, asset or embed paths.
const LUMA_URL_RE = /https?:\/\/(?:www\.)?(?:luma\.com|lu\.ma)\/(?:event\/)?[A-Za-z0-9_-]+(?![A-Za-z0-9_-]*\/[A-Za-z0-9])/gi;
const REGENHUB_NAME_RE = /^regen\s*hub$/i;
const REGENHUB_STREET_RE = /\b1515\s+walnut\b/i;
const POSTAL_CODE_RE = /\b(\d{5})(?:-\d{4})?\b/;
const MAX_HTML_BYTES = 2_000_000;
/** Follow-up page fetches at once (backfillMissingDescriptions). */
const BACKFILL_CONCURRENCY = 5;

/** A public page on a Luma host: http(s), no credentials, no port but the web's own. */
export function isAllowedLumaUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.username || u.password || !["", "443", "80"].includes(u.port)) return false;
    return (u.protocol === "https:" || u.protocol === "http:") && LUMA_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Trim trailing slashes and upgrade http:// Luma URLs to https:// (dropping a spelled-out :80 or :443). */
function normalizeLumaUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (!isAllowedLumaUrl(trimmed)) return trimmed;
  return trimmed.replace(/^https?:\/\/([^/?#:]+)(?::(?:80|443))?(?=[/?#]|$)/i, "https://$1");
}

/** An event link we may keep: http(s) only. JSON-LD is the page's own claim, so `javascript:` and the like are dropped. */
function webUrl(raw: string): string {
  try {
    return ["http:", "https:"].includes(new URL(raw).protocol) ? raw : "";
  } catch {
    return "";
  }
}

/** Unique luma.com URLs in paste order. */
const LUMA_NON_EVENT = /\/(?:discover|signin|login|home|pricing|ios|android|explore|create|event)$/i;

export function extractLumaUrls(text: string): string[] {
  const found = (text.match(LUMA_URL_RE) ?? []).filter((u) => !LUMA_NON_EVENT.test(u));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of found) {
    const url = raw.replace(/\/+$/, "");
    if (!isAllowedLumaUrl(url) || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

function asArray<T>(v: T | T[] | undefined): T[] {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

function typeOf(node: { "@type"?: unknown }): string[] {
  return asArray(node["@type"]).map((t) => String(t).split("/").pop() ?? String(t));
}

function extractPostalCode(raw: string): string {
  const m = POSTAL_CODE_RE.exec(raw);
  return m ? m[1] : "";
}

function normalizePlace(
  place: { placeName?: string; street?: string; postalCode?: string },
  rawHint = "",
): { placeName: string; street: string; postalCode: string } {
  let placeName = (place.placeName ?? "").trim();
  let street = (place.street ?? "").trim();
  const postalCode = (place.postalCode ?? "").trim();

  // Never put the venue name identically into both placeName and street
  // (Luma repeats the Google Place name as streetAddress when a venue was picked).
  if (placeName && street && placeName.toLowerCase() === street.toLowerCase()) {
    if (looksLikeStreet(placeName)) {
      placeName = "";
    } else {
      street = "";
    }
  }

  const combined = `${placeName} ${street} ${rawHint}`;
  // "1515 Walnut" alone could be another city's; it counts only with Boulder or 80302 beside it.
  if (REGENHUB_NAME_RE.test(placeName) || (REGENHUB_STREET_RE.test(combined) && /\b(?:boulder|80302)\b/i.test(`${combined} ${postalCode}`))) {
    return {
      placeName: "RegenHub",
      street: "1515 Walnut St, Suite 200",
      postalCode: "80302",
    };
  }

  return { placeName, street, postalCode };
}

function placeOf(location: unknown): { placeName: string; street: string; postalCode: string } {
  if (!location) return { placeName: "", street: "", postalCode: "" };
  if (typeof location === "string") {
    return normalizePlace({ ...splitAddress(location), postalCode: extractPostalCode(location) }, location);
  }
  if (typeof location !== "object") return { placeName: "", street: "", postalCode: "" };
  const loc = location as { name?: unknown; address?: unknown };
  const name = typeof loc.name === "string" ? loc.name.trim() : "";
  const named = name.includes(",") ? splitAddress(name) : { placeName: name, street: looksLikeStreet(name) ? name : "" };
  if (typeof loc.address === "string") {
    const addr = splitAddress(loc.address);
    return normalizePlace(
      {
        placeName: named.placeName || addr.placeName,
        street: addr.street || named.street,
        postalCode: extractPostalCode(loc.address) || extractPostalCode(name),
      },
      `${name} ${loc.address}`,
    );
  }
  if (loc.address && typeof loc.address === "object") {
    const a = loc.address as { streetAddress?: unknown; postalCode?: unknown; addressLocality?: unknown };
    const locality = typeof a.addressLocality === "string" ? a.addressLocality : "";
    const street = typeof a.streetAddress === "string" ? a.streetAddress.trim() : "";
    const postalCode = typeof a.postalCode === "string" ? a.postalCode.trim() : "";
    return normalizePlace(
      {
        placeName: looksLikeStreet(name) ? "" : name,
        street: street || (looksLikeStreet(name) ? name : ""),
        postalCode: postalCode || extractPostalCode(street) || extractPostalCode(name),
      },
      `${name} ${street} ${locality}`,
    );
  }
  return normalizePlace(
    {
      placeName: name,
      street: looksLikeStreet(name) ? name : "",
      postalCode: extractPostalCode(name),
    },
    name,
  );
}

function looksLikeStreet(s: string): boolean {
  return /^\d+\s/.test(s.trim());
}

/** "RegenHub, 1515 Walnut St, Floor 2, Boulder, CO" → place + street. */
export function splitAddress(raw: string): { placeName: string; street: string } {
  const parts = raw.split(",").map((p) => p.trim()).filter(Boolean);
  const streetPart = parts.find((p) => looksLikeStreet(p));
  const place = parts.find(
    (p) => p !== streetPart && !/^(Boulder|CO|Colorado|US|USA|\d{5}(?:-\d{4})?|CO\s+\d{5}(?:-\d{4})?)$/i.test(p),
  );
  return { placeName: place ?? "", street: streetPart ?? "" };
}

function eventFromNode(node: Record<string, unknown>): ParsedLumaEvent | null {
  const types = typeOf(node);
  if (!types.includes("Event")) return null;
  const name = typeof node.name === "string" ? node.name.trim() : "";
  if (!name) return null;
  const rawUrl = typeof node.url === "string" ? node.url : typeof node["@id"] === "string" ? node["@id"] : "";
  const url = normalizeLumaUrl(rawUrl);
  const startAt = typeof node.startDate === "string" ? node.startDate : null;
  const endAt = typeof node.endDate === "string" ? node.endDate : null;
  const place = placeOf(node.location);
  const description = typeof node.description === "string" ? node.description.trim() : "";
  return {
    url,
    name,
    startAt,
    endAt,
    placeName: place.placeName,
    street: place.street,
    ...(place.postalCode ? { postalCode: place.postalCode } : {}),
    description,
  };
}

function walk(node: unknown, out: ParsedLumaEvent[]): void {
  if (node == null) return;
  if (Array.isArray(node)) {
    for (const n of node) walk(n, out);
    return;
  }
  if (typeof node !== "object") return;
  const rec = node as Record<string, unknown>;
  const ev = eventFromNode(rec);
  if (ev) out.push(ev);
  const types = typeOf(rec);
  if (types.includes("ItemList")) {
    for (const item of asArray(rec.itemListElement)) {
      if (item && typeof item === "object") {
        const li = item as { item?: unknown };
        walk(li.item ?? item, out);
      }
    }
  }
  if (rec["@graph"]) walk(rec["@graph"], out);
}

interface NextDataAddress {
  eventName?: string;
  fullAddress?: string;
  shortAddress?: string;
  address?: string;
}

/** Defensively pull `geo_address_info` records out of Luma's `__NEXT_DATA__` script, never throwing. */
function extractNextDataAddresses(html: string): NextDataAddress[] {
  try {
    const m = /<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
    if (!m?.[1]) return [];
    const root = JSON.parse(m[1]) as unknown;
    const found: NextDataAddress[] = [];
    const stack: { node: unknown; depth: number; parentName?: string }[] = [{ node: root, depth: 0 }];
    let visited = 0;
    while (stack.length > 0 && visited < 5000) {
      const cur = stack.pop()!;
      visited++;
      if (cur.depth > 12 || cur.node == null || typeof cur.node !== "object") continue;
      if (Array.isArray(cur.node)) {
        for (const item of cur.node) stack.push({ node: item, depth: cur.depth + 1, parentName: cur.parentName });
        continue;
      }
      const rec = cur.node as Record<string, unknown>;
      const ownName = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : cur.parentName;
      const geo = rec.geo_address_info;
      if (geo && typeof geo === "object") {
        const g = geo as Record<string, unknown>;
        const fullAddress = typeof g.full_address === "string" ? g.full_address.trim() : undefined;
        const shortAddress = typeof g.short_address === "string" ? g.short_address.trim() : undefined;
        const address = typeof g.address === "string" ? g.address.trim() : undefined;
        if (fullAddress || shortAddress || address) {
          found.push({ eventName: ownName, fullAddress, shortAddress, address });
        }
      }
      for (const [k, v] of Object.entries(rec)) {
        if (k !== "geo_address_info" && v && typeof v === "object") {
          stack.push({ node: v, depth: cur.depth + 1, parentName: ownName });
        }
      }
    }
    return found;
  } catch {
    return [];
  }
}

function applyNextDataFallback(events: ParsedLumaEvent[], html: string): ParsedLumaEvent[] {
  if (!events.some((e) => !e.street)) return events;
  const addresses = extractNextDataAddresses(html);
  if (addresses.length === 0) return events;
  return events.map((e) => {
    if (e.street) return e;
    const match =
      addresses.find((a) => a.eventName && a.eventName.toLowerCase() === e.name.toLowerCase()) ??
      // Without a name match, only a page with one event and one address: Luma pages also embed other events.
      (events.length === 1 && new Set(addresses.map((a) => a.fullAddress || a.shortAddress || a.address)).size === 1
        ? addresses[0]
        : undefined);
    if (!match) return e;
    const raw = match.fullAddress || match.shortAddress || match.address || "";
    if (!raw) return e;
    const parsed = splitAddress(raw);
    const shortParsed = match.shortAddress ? splitAddress(match.shortAddress) : { placeName: "", street: "" };
    const normalized = normalizePlace(
      {
        placeName: e.placeName || match.address || parsed.placeName || shortParsed.placeName,
        street: parsed.street || shortParsed.street,
        postalCode: e.postalCode || extractPostalCode(raw),
      },
      `${raw} ${match.shortAddress ?? ""} ${match.address ?? ""}`,
    );
    return {
      ...e,
      placeName: normalized.placeName,
      street: normalized.street,
      ...(normalized.postalCode ? { postalCode: normalized.postalCode } : {}),
    };
  });
}

/** Pull schema.org Event objects out of a Luma HTML page (or raw JSON-LD). */
export function parseLumaHtml(html: string): ParsedLumaEvent[] {
  const blocks: unknown[] = [];
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    try {
      blocks.push(JSON.parse(m[1]!));
    } catch {
      // skip broken ld+json
    }
  }
  if (blocks.length === 0) {
    try {
      blocks.push(JSON.parse(html));
    } catch {
      return [];
    }
  }
  const out: ParsedLumaEvent[] = [];
  for (const b of blocks) walk(b, out);
  // Prefer luma.com events when a calendar page mixed in Meetup listings.
  const isLumaPage = out.some((e) => !e.url || isAllowedLumaUrl(e.url));
  const chosen = isLumaPage ? out.filter((e) => !webUrl(e.url) || isAllowedLumaUrl(e.url)) : out;
  const seen = new Set<string>();
  const uniq: ParsedLumaEvent[] = [];
  for (const e of chosen) {
    const url = webUrl(e.url); // a link we refuse ("#event") names nothing, so it can't tell events apart
    const key = url || `${e.name}|${e.startAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniq.push({ ...e, url });
  }
  return applyNextDataFallback(uniq, html);
}

/**
 * Fetch a public Luma page. Follows at most 3 hops, and only onto luma.com / lu.ma
 * (so a 301 from lu.ma → luma.com works; a hop off those hosts does not). Always over https, and never more than
 * MAX_HTML_BYTES of a page, whatever length it declares.
 */
export async function fetchLumaHtml(
  startUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<{ url: string; html: string }> {
  if (!isAllowedLumaUrl(startUrl)) throw new Error("not a luma URL");
  let url = normalizeLumaUrl(startUrl);
  for (let hop = 0; hop < 4; hop++) {
    const res = await fetcher(url, {
      headers: { accept: "text/html", "user-agent": "RegenHubLumaImport/1" },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location") ?? "";
      let next: string;
      try {
        next = new URL(loc, url).href;
      } catch {
        throw new Error(`${url}: redirected off luma.com`);
      }
      if (!isAllowedLumaUrl(next)) throw new Error(`${url}: redirected off luma.com`);
      url = normalizeLumaUrl(next);
      continue;
    }
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    const html = await readCapped(res, MAX_HTML_BYTES);
    if (html === null) throw new Error(`${url}: page too large`);
    return { url, html };
  }
  throw new Error(`${startUrl}: too many redirects`);
}

/**
 * A Luma calendar/listing page's JSON-LD `Event` items never carry a
 * `description` — only an individual event's own page does. Bulk-importing
 * a listing (paste a calendar URL/HTML, get many events) otherwise ships
 * every one of them with no description at all. Best-effort, one follow-up
 * fetch per event missing a description: a failed follow-up leaves that
 * event as parsed rather than failing the whole import.
 */
export async function backfillMissingDescriptions(
  events: ParsedLumaEvent[],
  fetcher: typeof fetch = fetch,
): Promise<ParsedLumaEvent[]> {
  return mapLimit(events, BACKFILL_CONCURRENCY, async (e) => {
    if (e.description || !e.url || !isAllowedLumaUrl(e.url)) return e;
    try {
      const { html } = await fetchLumaHtml(e.url, fetcher);
      const [detail] = parseLumaHtml(html);
      if (detail?.description) return { ...e, description: detail.description };
    } catch {
      // best-effort — keep the event without a description rather than fail the import
    }
    return e;
  });
}

export function lumaEventToFormValues(e: ParsedLumaEvent): EventFormValues {
  const place = normalizePlace({
    placeName: e.placeName,
    street: e.street,
    postalCode: e.postalCode,
  });
  const normalizedUrl = e.url ? normalizeLumaUrl(e.url) : "";
  const linkUrl = /^https:\/\//i.test(normalizedUrl) ? normalizedUrl : "";
  return {
    name: e.name,
    description: e.description,
    startsAt: isoToLocalInput(e.startAt),
    endsAt: isoToLocalInput(e.endAt),
    placeName: place.placeName,
    street: place.street,
    postalCode: place.postalCode,
    linkUrl,
    linkName: linkUrl ? "Register on Luma" : "",
    visibility: "public",
    attendance: "open",
  };
}
