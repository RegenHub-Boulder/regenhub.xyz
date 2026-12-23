import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => { throw new Error("NOT_FOUND"); }),
  useRouter: () => ({ refresh: () => undefined }),
}));
vi.mock("@/lib/events", () => ({
  fetchUpcomingEvents: vi.fn(async () => ({
    source: "regenos" as const,
    events: [
      {
        id: "at://did:plc:regenhub/community.lexicon.calendar.event/3salon",
        name: "Logos Salon",
        startAt: "2026-12-22T01:00:00.000Z",
        endAt: "2026-12-22T03:00:00.000Z",
        description: "Evening conversation.",
        url: "/events/did%3Aplc%3Aregenhub/3salon",
      },
    ],
  })),
}));
vi.mock("@/lib/regenos/config", async (orig) => ({
  ...(await orig<typeof import("@/lib/regenos/config")>()),
  isRegenosEventsConfigured: () => true,
}));
vi.mock("@/lib/seriesEvents", async (orig) => ({
  ...(await orig<typeof import("@/lib/seriesEvents")>()),
  fetchSeriesOverviews: vi.fn(async () => []),
}));
vi.mock("@/lib/regenos/events", async (orig) => ({
  ...(await orig<typeof import("@/lib/regenos/events")>()),
  fetchCollectiveEvents: vi.fn(async () => []),
}));

import EventsPage from "@/app/events/page";
import SeriesPage from "@/app/events/[key]/page";
import { RsvpPanel } from "@/components/events/RsvpPanel";

describe("/events hosting callout, join CTAs and Event JSON-LD", () => {
  it("renders the hosting callout with hello@regenhub.xyz, Free Day + Membership CTAs, and Event JSON-LD", async () => {
    const html = renderToStaticMarkup(await EventsPage());
    expect(html).toContain('data-testid="events-hosting-callout"');
    expect(html).toContain("Want to host an event or salon at RegenHub?");
    expect(html).toContain("mailto:hello@regenhub.xyz");
    expect(html).toContain('href="/freeday"');
    expect(html).toContain("Try a Free Day");
    expect(html).toContain('href="/membership"');
    expect(html).toContain("Membership");
    const m = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    expect(m).not.toBeNull();
    const jsonLd = JSON.parse(m![1]);
    expect(jsonLd["@graph"]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          "@type": "Event",
          name: "Logos Salon",
          startDate: "2026-12-22T01:00:00.000Z",
        }),
      ]),
    );
  });
});

describe("series page join bridge", () => {
  it("renders the Free Day / Membership bridge on /events/[key]", async () => {
    const html = renderToStaticMarkup(await SeriesPage({ params: Promise.resolve({ key: "agents-night" }) }));
    expect(html).toContain('data-testid="event-join-bridge"');
    expect(html).toContain("New to RegenHub?");
    expect(html).toContain('href="/freeday"');
    expect(html).toContain('href="/membership"');
  });
});

describe("RsvpPanel dual-CTA softening", () => {
  const event = { uri: "at://did:plc:regenhub/community.lexicon.calendar.event/3luma", cid: "bafy1" };

  it("hides 'No RSVPs yet' and softens copy when external registration exists and going === 0", () => {
    const html = renderToStaticMarkup(
      createElement(RsvpPanel, { event, going: 0, path: "/events/did/3luma", hasExternalRegistration: true }),
    );
    expect(html).toContain('data-secondary="true"');
    expect(html).toContain("Members with Techne can also mark going.");
    expect(html).not.toContain("No RSVPs yet");
  });

  it("still shows the count when going > 0 with external registration, and keeps normal copy without external link", () => {
    const withGoing = renderToStaticMarkup(
      createElement(RsvpPanel, { event, going: 4, path: "/events/did/3luma", hasExternalRegistration: true }),
    );
    expect(withGoing).toContain("4 going");

    const normal = renderToStaticMarkup(
      createElement(RsvpPanel, { event, going: 0, path: "/events/did/3luma", hasExternalRegistration: false }),
    );
    expect(normal).toContain("No RSVPs yet");
    expect(normal).not.toContain('data-secondary="true"');
  });
});
