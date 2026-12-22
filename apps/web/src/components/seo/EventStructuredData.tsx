import { HUB_ADDRESS_PARTS } from "@/components/layout/publicNav";
import { siteUrl } from "@/lib/metadata";
import { jsonForScript } from "@/components/seo/StructuredData";
import type { RegenosEventLocation } from "@/lib/regenos/events";

export interface EventJsonLdInput {
  name: string;
  startAt: string;
  endAt?: string | null;
  description?: string | null;
  location?: RegenosEventLocation | null;
  url?: string | null;
  cancelled?: boolean;
  /** A night of one of the hub's own series: with no address of its own, it's at the hub. */
  atHub?: boolean;
  /** Another organiser's event the calendar only lists: RegenHub isn't named as its organizer. */
  listed?: boolean;
}

function resolveUrl(url: string | null | undefined, base: URL): string {
  if (!url) return new URL("/events", base).toString();
  try {
    return new URL(url, base).toString();
  } catch {
    return new URL("/events", base).toString();
  }
}

/**
 * The event's own address when it has one, else the hub's for a night of the hub's own series, else none (a listed
 * event elsewhere). Never a mix: a venue's name over the hub's street would send people to the wrong door.
 */
function placeOf(loc: RegenosEventLocation | null | undefined, atHub: boolean) {
  const own = loc?.street?.trim() || loc?.locality?.trim();
  if (!own) {
    // A venue named without an address isn't the hub: say nothing rather than pair its name with our street.
    if (!atHub || (loc?.name?.trim() && !/regen\s*hub/i.test(loc.name))) return undefined;
    return {
      "@type": "Place",
      name: "RegenHub Boulder",
      address: {
        "@type": "PostalAddress",
        streetAddress: HUB_ADDRESS_PARTS.street,
        addressLocality: HUB_ADDRESS_PARTS.locality,
        addressRegion: HUB_ADDRESS_PARTS.region,
        postalCode: HUB_ADDRESS_PARTS.postalCode,
        addressCountry: HUB_ADDRESS_PARTS.country,
      },
    };
  }
  const clean = (v: string | null | undefined) => v?.trim() || undefined;
  return {
    "@type": "Place",
    name: clean(loc?.name) ?? clean(loc?.street),
    address: {
      "@type": "PostalAddress",
      streetAddress: clean(loc?.street),
      addressLocality: clean(loc?.locality),
      addressRegion: clean(loc?.region),
      postalCode: clean(loc?.postalCode),
      addressCountry: HUB_ADDRESS_PARTS.country,
    },
  };
}

/** Build a schema.org/Event object (without top-level @context so it works standalone or inside @graph). */
function buildEventNode(event: EventJsonLdInput, base: URL) {
  const loc = event.location;
  const description = event.description?.trim();
  const place = placeOf(loc, !!event.atHub);
  return {
    "@type": "Event" as const,
    name: event.name,
    startDate: event.startAt,
    ...(event.endAt ? { endDate: event.endAt } : {}),
    ...(description ? { description: description.slice(0, 500) } : {}),
    eventAttendanceMode: "https://schema.org/OfflineEventAttendanceMode",
    eventStatus: event.cancelled
      ? "https://schema.org/EventCancelled"
      : "https://schema.org/EventScheduled",
    ...(place ? { location: place } : {}),
    url: resolveUrl(event.url, base),
    ...(event.listed ? {} : {
      organizer: {
        "@type": "Organization",
        name: "RegenHub Boulder",
        url: new URL("/", base).toString(),
      },
    }),
  };
}

/** Standalone schema.org/Event JSON-LD for an individual event detail page. */
export function eventJsonLd(event: EventJsonLdInput, base: URL = siteUrl()) {
  return {
    "@context": "https://schema.org",
    ...buildEventNode(event, base),
  };
}

/** Graph of schema.org/Event items for the public /events calendar page. */
export function eventsGraphJsonLd(events: readonly EventJsonLdInput[], base: URL = siteUrl()) {
  return {
    "@context": "https://schema.org",
    "@graph": events.map((e) => buildEventNode(e, base)),
  };
}

/** Emit safe schema.org/Event JSON-LD on an event detail page. */
export function EventStructuredData({ event, base }: { event: EventJsonLdInput; base?: URL }) {
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: jsonForScript(eventJsonLd(event, base)) }}
    />
  );
}

/** Emit safe schema.org/Event JSON-LD graph on /events when upcoming events are present. */
export function EventsStructuredData({ events, base }: { events: readonly EventJsonLdInput[]; base?: URL }) {
  if (events.length === 0) return null;
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: jsonForScript(eventsGraphJsonLd(events, base)) }}
    />
  );
}
