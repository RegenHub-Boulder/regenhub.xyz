import type { Metadata } from "next";
import Link from "next/link";
import { CalendarDays } from "lucide-react";
import { Button } from "@/components/ui/button";
import { fetchUpcomingEvents } from "@/lib/events";
import { isRegenosEventsConfigured, regenosCollectiveDid } from "@/lib/regenos/config";
import { CalendarSubscribeNote, EventList, LumaEmbed } from "@/components/events/EventList";
import { SeriesCards } from "@/components/events/SeriesCards";
import { EventsStructuredData, type EventJsonLdInput } from "@/components/seo/EventStructuredData";
import { eventsPageRsvpLine } from "@/lib/techne/rsvpCopy";
import { fetchSeriesOverviews, isCancelled } from "@/lib/seriesEvents";
import { techneTuesdaysLine } from "@/lib/series";
import { HUB_HOSTING_EMAIL } from "@/components/layout/publicNav";

/**
 * The collective's public calendar, in full — regenhub.xyz's own events page.
 *
 * Per Aaron: regenhub.xyz IS the experience. "View Events" used to leave for
 * lu.ma and an event card used to leave for scenius.social; both now land here,
 * and a card from here opens `/events/<did>/<rkey>` on this same site.
 *
 * Leads with the community nights (the four Techne Tuesdays, the 4th Studio Night for members, and the Friday Happy Hour:
 * lib/series.ts),
 * each with its next date, then the rest of the calendar.
 *
 * regenOS unconfigured, quiet, or unreachable ⇒ the Luma embed for the rest of the calendar. This page must
 * never be an error page. (The home page lists the next nights from the same read and never uses Luma:
 * components/landing/HomeNights.tsx.)
 */

export const metadata: Metadata = {
  title: "Events — RegenHub",
  description:
    "Upcoming public events at RegenHub Boulder — community building, learning, and collaboration in the cooperative workspace.",
};

// Rendered per request; the Techne reads underneath carry their own 5-minute cache.
export const dynamic = "force-dynamic";

/** A longer look-ahead than the landing page's 60 days — this is the whole calendar. */
const HORIZON_DAYS = 120;

export default async function EventsPage() {
  const configured = isRegenosEventsConfigured();
  const [{ source, events }, overviews] = await Promise.all([
    configured ? fetchUpcomingEvents(HORIZON_DAYS) : Promise.resolve({ source: "none" as const, events: [] }),
    fetchSeriesOverviews(),
  ]);
  // The nights already have cards above; list the rest.
  const others = events.filter((e) => !overviews.some((o) => o.upcoming.some((u) => u.uri === e.id)));

  // Deduplicated upcoming events for schema.org/Event JSON-LD (series nights carry full location details).
  const jsonLdEvents: EventJsonLdInput[] = [];
  const seenIds = new Set<string>();
  // The collective's own records; anything else on the calendar is listed, not organised, by RegenHub.
  const ownPrefix = `at://${regenosCollectiveDid()}/`;
  for (const o of overviews) {
    for (const u of o.upcoming) {
      if (!u.startAt || seenIds.has(u.uri)) continue;
      seenIds.add(u.uri);
      jsonLdEvents.push({
        name: u.name,
        startAt: u.startAt,
        endAt: u.endAt,
        description: u.description,
        location: u.location,
        url: u.url,
        cancelled: isCancelled(u),
        listed: !u.uri.startsWith(ownPrefix),
        atHub: u.uri.startsWith(ownPrefix) && !o.series.elsewhere,
      });
    }
  }
  for (const e of others) {
    if (!e.startAt || seenIds.has(e.id)) continue;
    seenIds.add(e.id);
    jsonLdEvents.push({
      name: e.name,
      startAt: e.startAt,
      endAt: e.endAt ?? null,
      description: e.description ?? null,
      url: e.url,
      // Another organiser's event the calendar lists (or a Luma one): RegenHub isn't its organizer.
      listed: !e.id.startsWith(ownPrefix),
    });
  }

  return (
    <div className="px-6 py-12">
      <EventsStructuredData events={jsonLdEvents} />
      <div className="max-w-4xl mx-auto space-y-10">
        <div className="text-center space-y-3">
          <h1 className="text-3xl md:text-4xl font-bold text-forest flex items-center justify-center gap-3">
            <CalendarDays className="w-8 h-8 text-sage" />
            Upcoming Events
          </h1>
          <p className="text-xl text-muted max-w-2xl mx-auto">
            The first three Techne Tuesdays and Happy Hour are open to everyone: you don&apos;t have to be a member
            to come. The fourth Tuesday, Studio Night, and the Friday demos are for{" "}
            <Link href="/membership" className="text-sage underline">
              members
            </Link>
            .
          </p>
        </div>

        <section className="space-y-3" aria-label="Community nights">
          <h2 className="text-lg font-semibold">Community nights</h2>
          <p className="text-sm text-muted" data-testid="techne-tuesdays">
            Techne Tuesdays:{" "}
            {techneTuesdaysLine()}
            .
          </p>
          <SeriesCards overviews={overviews} />
        </section>

        <div className="glass-panel-subtle p-6 md:p-10 space-y-5">
          {source === "regenos" ? (
            <>
              {others.length > 0 ? (
                <EventList events={others} />
              ) : (
                <p className="text-center text-muted">Nothing else on the calendar yet.</p>
              )}
              <CalendarSubscribeNote icsUrl="/events.ics" />
            </>
          ) : events.length > 0 ? (
            <EventList events={events} />
          ) : (
            <LumaEmbed />
          )}
        </div>

        <section className="glass-panel-subtle p-6 text-center space-y-2" data-testid="events-hosting-callout">
          <h2 className="text-base font-semibold text-forest">
            Want to host an event or salon at RegenHub?
          </h2>
          <p className="text-sm text-muted max-w-xl mx-auto">
            We host community nights, workshops, demos, and salons in downtown Boulder. Reach out at{" "}
            <a href={`mailto:${HUB_HOSTING_EMAIL}`} className="text-sage underline">
              {HUB_HOSTING_EMAIL}
            </a>{" "}
            to talk dates and space.
          </p>
        </section>

        <div className="glass-panel p-6 text-center space-y-3">
          <p className="text-muted">
            {eventsPageRsvpLine()}
          </p>
          <div className="flex flex-col sm:flex-row gap-3 justify-center">
            <Link href="/freeday">
              <Button className="btn-primary-glass px-6">Try a Free Day</Button>
            </Link>
            <Link href="/membership">
              <Button className="btn-glass px-6">Membership</Button>
            </Link>
            <Link href="/portal">
              <Button className="btn-glass px-6">Member Portal</Button>
            </Link>
          </div>
        </div>

        <p className="text-center text-sm text-muted">
          <Link href="/" className="underline hover:text-sage transition-colors">
            Back to regenhub.xyz
          </Link>
        </p>
      </div>
    </div>
  );
}
