import type { Metadata } from "next";
import { eventDetailsLinkText } from "@/lib/techne/rsvpCopy";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, CalendarDays, CalendarPlus, Lock, MapPin } from "lucide-react";
import { getSeries, isSeriesName, rhythmOf, topicOf } from "@/lib/series";
import { fetchCollectiveEvents, formatEventLocation, pastWindowStart } from "@/lib/regenos/events";
import { NO_NEXT_NIGHT, overviewFor } from "@/lib/seriesEvents";
import { formatEventRange, formatEventWhen } from "@/components/events/EventList";
import { EventJoinBridge } from "@/components/events/EventJoinBridge";

/**
 * A series page: `/events/agents-night`, `/events/boulder-blockchain`, `/events/civic-tech-night`,
 * `/events/studio-night` (members only), `/events/happy-hour` (with its members-only demos).
 * What the night is, the next posted night (or "Next date coming soon"), the
 * posted nights after it, past nights, and the series' calendar feed. RSVP lives
 * on each night's own page.
 */

// Rendered per request; the Techne reads underneath carry their own 5-minute cache.
export const dynamic = "force-dynamic";


interface PageProps {
  params: Promise<{ key: string }>;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const series = getSeries((await params).key);
  if (!series) return { title: "Events — RegenHub" };
  return { title: `${series.name} — RegenHub`, description: series.blurb };
}

export default async function SeriesPage({ params }: PageProps) {
  const series = getSeries((await params).key);
  if (!series) notFound();

  const now = new Date();
  const events = (await fetchCollectiveEvents({ after: pastWindowStart(now) })) ?? [];
  const o = overviewFor(series, events, now);
  const later = o.upcoming.slice(1, 5).map((e) => ({
    key: e.uri,
    when: formatEventWhen(e.startAt!),
    href: e.url,
    // "Agents Building Night: evals" → "evals"; a night named otherwise shows its whole name.
    note: isSeriesName(series, e.name) ? null : (topicOf(series, e.name) ?? e.name),
  }));
  const place = formatEventLocation(series.place);
  const nightTimes = o.next ? formatEventRange(o.next.startAt, o.next.endAt) || formatEventWhen(o.next.startAt!) : null;

  return (
    <div className="px-6 py-10">
      <div className="max-w-3xl mx-auto space-y-6">
        <p className="text-sm">
          <Link href="/events" className="inline-flex items-center gap-1.5 text-muted hover:text-sage transition-colors">
            <ArrowLeft className="w-4 h-4" /> All events
          </Link>
        </p>

        <header className="space-y-2">
          <h1 className="text-3xl md:text-4xl font-bold text-forest leading-tight">{series.name}</h1>
          {series.membersOnly && (
            <p className="flex items-center gap-2 font-medium" data-testid="series-members-only">
              <Lock className="w-4 h-4 text-sage" /> Members only.{" "}
              <Link href="/membership" className="text-sage underline font-normal">
                See membership
              </Link>
            </p>
          )}
          <p className="text-lg text-muted">{series.about}</p>
          {series.hosts && (
            <p className="text-sm text-muted" data-testid="series-hosts">Hosted by {series.hosts}</p>
          )}
          {series.elsewhere && (
            <p className="text-sm" data-testid="series-elsewhere">
              <a href={series.elsewhere.url} className="underline hover:text-sage" target="_blank" rel="noopener noreferrer">
                {series.elsewhere.label}
              </a>
            </p>
          )}
          <p className="font-medium text-forest" data-testid="series-rhythm">{rhythmOf(series)}</p>
          <p className="flex items-start gap-2 text-muted">
            <MapPin className="w-5 h-5 text-sage shrink-0 mt-0.5" /> {place}
          </p>
        </header>

        {series.memberPart && (
          <section className="glass-panel-subtle rounded-lg p-5 space-y-1" data-testid="series-member-part">
            <h2 className="font-semibold flex items-center gap-2">
              <Lock className="w-4 h-4 text-sage" /> {series.memberPart.title}
            </h2>
            <p className="text-sm text-muted">
              {series.memberPart.about}{" "}
              <Link href="/membership" className="text-sage underline">
                See membership
              </Link>
            </p>
          </section>
        )}

        <section className="glass-panel-strong p-6 md:p-8 space-y-3" data-testid="series-next">
          <h2 className="text-sm text-muted">Next night</h2>
          <p className="text-2xl font-semibold flex items-start gap-2">
            <CalendarDays className="w-6 h-6 text-sage shrink-0 mt-1" />
            <span>{nightTimes ?? NO_NEXT_NIGHT}</span>
          </p>
          {o.next?.url ? (
            <Link href={o.next.url} className="inline-block text-sage hover:underline">
              {eventDetailsLinkText()}
            </Link>
          ) : (
            <p className="text-sm text-muted">
              {series.membersOnly ? "For members." : "Open to anyone."} The calendar feed below keeps you up to date.
            </p>
          )}
        </section>

        {later.length > 0 && (
          <section className="space-y-2">
            <h2 className="text-lg font-semibold">After that</h2>
            <ul className="space-y-2">
              {later.map((l) => (
                <li key={l.key} className="glass-panel-subtle rounded-lg px-4 py-3 flex flex-wrap gap-x-3 text-sm">
                  {l.href ? (
                    <Link href={l.href} className="font-medium hover:text-sage">
                      {l.when}
                    </Link>
                  ) : (
                    <span className="font-medium">{l.when}</span>
                  )}
                  {l.note && <span className="text-muted">{l.note}</span>}
                </li>
              ))}
            </ul>
          </section>
        )}

        {o.past.length > 0 && (
          <section className="space-y-2">
            <h2 className="text-lg font-semibold">Past nights</h2>
            <ul className="space-y-1 text-sm">
              {o.past.slice(0, 12).map((e) => (
                <li key={e.uri}>
                  <Link href={e.url ?? "#"} className="text-muted hover:text-sage">
                    {formatEventWhen(e.startAt!)}
                    {!isSeriesName(series, e.name) ? ` · ${e.name}` : ""}
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        )}

        <p className="text-sm text-muted flex items-center gap-2">
          <CalendarPlus className="w-4 h-4 text-sage" />
          <a href={`/events/${series.slug}.ics`} className="underline hover:text-sage">
            Add {series.name} to your calendar
          </a>
          <span>(a feed that stays up to date)</span>
        </p>

        <EventJoinBridge />
      </div>
    </div>
  );
}
