import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ notFound: vi.fn(() => { throw new Error("NOT_FOUND"); }) }));
vi.mock("@/lib/regenos/events", async () => {
  const actual = await vi.importActual<typeof import("@/lib/regenos/events")>("@/lib/regenos/events");
  return {
    ...actual,
    fetchPublicRegenosEvent: vi.fn(),
    fetchAttendance: vi.fn(),
  };
});
vi.mock("@/lib/techne/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/techne/config")>();
  return { ...actual, techneConfig: vi.fn(() => null) };
});
vi.mock("@/components/events/RsvpPanel", () => ({ RsvpPanel: () => null }));

import { externalLinksOf, fetchPublicRegenosEvent } from "@/lib/regenos/events";
import { getSeries } from "@/lib/series";
import EventDetailPage from "./page";

describe("EventDetailPage external links", () => {
  it("renders non-series https links with target=_blank and rel=noopener noreferrer, hiding internal series links", async () => {
    const rawUris = [
      { uri: "https://regenhub.xyz/events/agents-night", name: "Agents Building Night" },
      { uri: "https://luma.com/5cmns1z1", name: "Register on Luma" },
      { uri: "https://example.org/details" },
      { uri: "javascript:alert(1)", name: "Bad" },
    ];
    vi.mocked(fetchPublicRegenosEvent).mockResolvedValue({
      uri: "at://did:plc:regenhub/community.lexicon.calendar.event/3testrkey",
      cid: "bafy123",
      did: "did:plc:regenhub",
      rkey: "3testrkey",
      name: "Sodality & Logos Salon",
      startAt: "2036-12-20T01:00:00.000Z",
      endAt: "2036-12-20T04:00:00.000Z",
      description: "An evening gathering at RegenHub.",
      location: {
        name: "RegenHub",
        street: "1515 Walnut St, Suite 200",
        locality: "Boulder",
        region: "CO",
        postalCode: "80302",
      },
      url: "/events/did%3Aplc%3Aregenhub/3testrkey",
      series: getSeries("agents-night"),
      links: externalLinksOf(rawUris),
      status: null,
      value: { name: "Sodality & Logos Salon", uris: rawUris },
    });

    const el = await EventDetailPage({
      params: Promise.resolve({ key: encodeURIComponent("did:plc:regenhub"), rkey: "3testrkey" }),
    });
    const html = renderToStaticMarkup(el);

    expect(html).toContain('data-testid="event-external-links"');
    expect(html).toContain('data-testid="event-primary-external-cta"');
    expect(html).toContain('href="https://luma.com/5cmns1z1"');
    expect(html).toContain("Register on Luma");
    expect(html).toContain("btn-primary-glass");
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('href="https://example.org/details"');
    expect(html).toContain("Event link");
    expect(html).not.toContain("javascript:alert(1)");
    // Series link renders as internal Part-of link, not inside the external links block.
    const externalBlock = html.split('data-testid="event-external-links"')[1]?.split("</div>")[0] ?? "";
    expect(externalBlock).not.toContain("regenhub.xyz/events/agents-night");
    // Join bridge & schema.org/Event JSON-LD are both emitted.
    expect(html).toContain('data-testid="event-join-bridge"');
    expect(html).toContain('href="/freeday"');
    expect(html).toContain('href="/membership"');
    expect(html).toContain('type="application/ld+json"');
    expect(html).toContain('"@type":"Event"');
    // U-02: the raw at:// record address isn't shown to visitors.
    expect(html).not.toContain("at://");
  });

  it("omits the external links container when an event has only a series URI, and still shows the join bridge on ended nights", async () => {
    const rawUris = [{ uri: "https://regenhub.xyz/events/happy-hour", name: "420 Happy Hour" }];
    vi.mocked(fetchPublicRegenosEvent).mockResolvedValue({
      uri: "at://did:plc:regenhub/community.lexicon.calendar.event/3happy",
      cid: "bafy456",
      did: "did:plc:regenhub",
      rkey: "3happy",
      name: "420 Happy Hour",
      startAt: "2026-01-01T23:20:00.000Z",
      endAt: "2026-01-02T01:20:00.000Z",
      description: null,
      location: null,
      url: "/events/did%3Aplc%3Aregenhub/3happy",
      series: getSeries("happy-hour"),
      links: externalLinksOf(rawUris),
      status: null,
      value: { name: "420 Happy Hour", uris: rawUris },
    });

    const el = await EventDetailPage({
      params: Promise.resolve({ key: encodeURIComponent("did:plc:regenhub"), rkey: "3happy" }),
    });
    const html = renderToStaticMarkup(el);
    expect(html).not.toContain('data-testid="event-external-links"');
    expect(html).toContain('data-testid="event-join-bridge"');
    expect(html).toContain('href="/freeday"');
    expect(html).toContain('href="/membership"');
  });

  it("leads with no link when none is a registration link, and a venue elsewhere keeps its own address", async () => {
    const rawUris = [{ uri: "https://example.org/slides", name: "Slides" }];
    vi.mocked(fetchPublicRegenosEvent).mockResolvedValue({
      uri: "at://did:plc:regenhub/community.lexicon.calendar.event/3away",
      cid: "bafy9",
      did: "did:plc:regenhub",
      rkey: "3away",
      name: "Away </script> night",
      startAt: "2036-12-20T01:00:00.000Z",
      endAt: null,
      description: null,
      location: { name: "Galvanize", street: "1023 Walnut St", locality: "Boulder", region: "CO" },
      url: "/events/did%3Aplc%3Aregenhub/3away",
      series: null,
      links: externalLinksOf(rawUris),
      status: null,
      value: { name: "Away night", uris: rawUris },
    });
    const html = renderToStaticMarkup(await EventDetailPage({
      params: Promise.resolve({ key: encodeURIComponent("did:plc:regenhub"), rkey: "3away" }),
    }));
    expect(html).toContain('href="https://example.org/slides"');
    expect(html).not.toContain('data-testid="event-primary-external-cta"');
    const raw = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)![1];
    expect(raw).not.toContain("</script");
    const ld = JSON.parse(raw);
    expect(ld.name).toBe("Away </script> night");
    expect(ld.location).toMatchObject({ name: "Galvanize", address: { streetAddress: "1023 Walnut St", addressLocality: "Boulder" } });
    expect(JSON.stringify(ld.location)).not.toContain("1515");
  });
});
