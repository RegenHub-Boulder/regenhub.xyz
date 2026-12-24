import { describe, it, expect, vi } from "vitest";
import { isoToLocalInput } from "@/lib/regenos/eventForm";
import {
  backfillMissingDescriptions,
  extractLumaUrls,
  fetchLumaHtml,
  isAllowedLumaUrl,
  lumaEventToFormValues,
  parseLumaHtml,
  splitAddress,
  type ParsedLumaEvent,
} from "./lumaImport";

const CALENDAR_LD = JSON.stringify({
  "@context": "https://schema.org",
  "@type": "ItemList",
  name: "Upcoming Events on Regen Hub",
  itemListElement: [
    {
      "@type": "ListItem",
      position: 1,
      item: {
        "@type": "Event",
        url: "https://www.meetup.com/boulder-blockchain/events/315966625/",
        name: "August '26 Boulder Blockchain Meetup",
        startDate: "2026-08-11T18:00:00.000-06:00",
        location: { "@type": "Place", name: "1515 Walnut St suite 200", address: "1515 Walnut St suite 200" },
      },
    },
    {
      "@type": "ListItem",
      position: 3,
      item: {
        "@type": "Event",
        url: "https://luma.com/regenhub-mp3c",
        name: "Co-op Launch Party at RegenHub",
        startDate: "2026-08-14T15:00:00.000-06:00",
        endDate: "2026-08-14T20:30:00.000-06:00",
        location: {
          "@type": "Place",
          name: "RegenHub, 1515 Walnut St, Floor 2, Boulder, CO",
          address: "RegenHub, 1515 Walnut St, Floor 2, Boulder, CO",
        },
      },
    },
  ],
});

const PAGE = `<html><script type="application/ld+json">${CALENDAR_LD}</script></html>`;

describe("extractLumaUrls", () => {
  it("dedupes and ignores non-luma hosts", () => {
    const text = `
      https://luma.com/regenhub-mp3c
      https://luma.com/regenhub-mp3c/
      https://evil.example/luma.com/nope
      https://www.luma.com/jikrzhdi
      https://lu.ma/og5dkqve
    `;
    expect(extractLumaUrls(text)).toEqual([
      "https://luma.com/regenhub-mp3c",
      "https://www.luma.com/jikrzhdi",
      "https://lu.ma/og5dkqve",
    ]);
  });

  it("rejects javascript and non-luma URLs", () => {
    expect(isAllowedLumaUrl("https://luma.com/abc")).toBe(true);
    expect(isAllowedLumaUrl("https://lu.ma/abc")).toBe(true);
    expect(isAllowedLumaUrl("https://api.lu.ma/public/v1/x")).toBe(false);
    expect(isAllowedLumaUrl("https://evil.com")).toBe(false);
  });
});

describe("parseLumaHtml", () => {
  it("reads ItemList JSON-LD and keeps luma.com events, dropping Meetup listings", () => {
    const events = parseLumaHtml(PAGE);
    expect(events.map((e) => e.name)).toEqual(["Co-op Launch Party at RegenHub"]);
    expect(events[0]?.url).toBe("https://luma.com/regenhub-mp3c");
    expect(events[0]?.placeName).toBe("RegenHub");
    expect(events[0]?.street).toBe("1515 Walnut St, Suite 200");
    expect(events[0]?.postalCode).toBe("80302");
  });

  it("accepts a raw JSON-LD Event and normalizes RegenHub address", () => {
    const events = parseLumaHtml(
      JSON.stringify({
        "@type": "Event",
        name: "420 Happy Hour",
        url: "https://luma.com/jikrzhdi",
        startDate: "2026-08-21T16:00:00.000-06:00",
        location: { name: "RegenHub", address: "1515 Walnut St, Boulder, CO" },
      }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.name).toBe("420 Happy Hour");
    expect(events[0]?.placeName).toBe("RegenHub");
    expect(events[0]?.street).toBe("1515 Walnut St, Suite 200");
    expect(events[0]?.postalCode).toBe("80302");
  });

  it("reads a PostalAddress object without treating a generic street as the place name", () => {
    const events = parseLumaHtml(
      JSON.stringify({
        "@type": "Event",
        name: "Local AI Meetup",
        url: "https://luma.com/ilc8qttn",
        startDate: "2026-09-03T18:00:00.000-06:00",
        location: {
          "@type": "Place",
          name: "2000 Pearl St",
          address: {
            "@type": "PostalAddress",
            streetAddress: "2000 Pearl St",
            addressLocality: "Boulder",
          },
        },
      }),
    );
    expect(events[0]?.placeName).toBe("");
    expect(events[0]?.street).toBe("2000 Pearl St");
  });

  it("normalizes Regen Hub when Luma duplicates venue name into streetAddress (e.g. luma.com/5cmns1z1)", () => {
    const html = `<html><head>
      <script type="application/ld+json">${JSON.stringify({
        "@type": "Event",
        name: "Sodality & Logos Salon",
        url: "https://luma.com/5cmns1z1",
        startDate: "2026-12-20T18:00:00-07:00",
        location: {
          "@type": "Place",
          name: "Regen Hub",
          address: { "@type": "PostalAddress", streetAddress: "Regen Hub", addressLocality: "Boulder" },
        },
      })}</script>
      <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: { pageProps: { initialData: { data: { event: { geo_address_info: { full_address: "Regen Hub, 1515 Walnut St Ste 200, Boulder, CO 80302, USA" } } } } } },
      })}</script>
    </head></html>`;
    const [ev] = parseLumaHtml(html);
    expect(ev?.placeName).toBe("RegenHub");
    expect(ev?.street).toBe("1515 Walnut St, Suite 200");
    expect(ev?.postalCode).toBe("80302");
  });

  it("drops duplicate venue-name streetAddress and falls back to __NEXT_DATA__ geo_address_info", () => {
    const html = `<html><head>
      <script type="application/ld+json">${JSON.stringify({
        "@type": "Event",
        name: "Civic Forum",
        url: "https://luma.com/civic1",
        startDate: "2026-12-22T18:00:00-07:00",
        location: {
          "@type": "Place",
          name: "Boulder Public Library",
          address: { "@type": "PostalAddress", streetAddress: "Boulder Public Library" },
        },
      })}</script>
      <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: {
          pageProps: {
            initialData: {
              data: {
                event: {
                  name: "Civic Forum",
                  geo_address_info: {
                    address: "Boulder Public Library",
                    short_address: "1001 Arapahoe Ave, Boulder, CO",
                    full_address: "Boulder Public Library, 1001 Arapahoe Ave, Boulder, CO 80302, USA",
                  },
                },
              },
            },
          },
        },
      })}</script>
    </head></html>`;
    const [ev] = parseLumaHtml(html);
    expect(ev?.placeName).toBe("Boulder Public Library");
    expect(ev?.street).toBe("1001 Arapahoe Ave");
    expect(ev?.postalCode).toBe("80302");
  });

  it("drops duplicate venue-name streetAddress and never throws on broken __NEXT_DATA__", () => {
    const html = `<html><head>
      <script type="application/ld+json">${JSON.stringify({
        "@type": "Event",
        name: "Community Dinner",
        url: "https://luma.com/dinner1",
        startDate: "2026-12-22T18:00:00-07:00",
        location: {
          "@type": "Place",
          name: "The Rayback",
          address: { "@type": "PostalAddress", streetAddress: "the rayback" },
        },
      })}</script>
      <script id="__NEXT_DATA__" type="application/json">{broken json</script>
    </head></html>`;
    const [ev] = parseLumaHtml(html);
    expect(ev?.placeName).toBe("The Rayback");
    expect(ev?.street).toBe("");
  });
});

describe("fetchLumaHtml", () => {
  it("follows lu.ma → luma.com and refuses a hop off those hosts", async () => {
    const fetcher = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://lu.ma/abc") {
        return new Response(null, { status: 301, headers: { location: "https://luma.com/abc" } });
      }
      if (url === "https://luma.com/abc") {
        return new Response("<html>ok</html>", { status: 200, headers: { "content-type": "text/html" } });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    const page = await fetchLumaHtml("https://lu.ma/abc", fetcher as typeof fetch);
    expect(page.html).toBe("<html>ok</html>");

    const evil = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://luma.com/abc") {
        return new Response(null, { status: 302, headers: { location: "https://evil.example/x" } });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    await expect(fetchLumaHtml("https://luma.com/abc", evil as typeof fetch)).rejects.toThrow(
      /redirected off luma.com/,
    );
  });
});

describe("lumaEventToFormValues", () => {
  it("fills the event form, normalizes RegenHub address, and preserves the Luma link", () => {
    const form = lumaEventToFormValues({
      url: "https://luma.com/5cmns1z1",
      name: "Party",
      startAt: "2026-08-14T15:00:00.000-06:00",
      endAt: "2026-08-14T20:30:00.000-06:00",
      placeName: "Regen Hub",
      street: "Regen Hub",
      description: "",
    });
    expect(form.name).toBe("Party");
    expect(form.placeName).toBe("RegenHub");
    expect(form.street).toBe("1515 Walnut St, Suite 200");
    expect(form.postalCode).toBe("80302");
    expect(form.linkUrl).toBe("https://luma.com/5cmns1z1");
    expect(form.linkName).toBe("Register on Luma");
    expect(form.visibility).toBe("public");
    // isoToLocalInput uses the runner's local zone — don't assert a calendar
    // date from a -06:00 offset (CI is UTC; this box is Denver).
    expect(form.startsAt).toBe(isoToLocalInput("2026-08-14T15:00:00.000-06:00"));
    expect(form.endsAt).toBe(isoToLocalInput("2026-08-14T20:30:00.000-06:00"));
    expect(form.startsAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  });
});

describe("backfillMissingDescriptions", () => {
  it("fetches the individual event page for a listing item missing a description", async () => {
    const events: ParsedLumaEvent[] = [
      {
        url: "https://luma.com/regenhub-mp3c",
        name: "Co-op Launch Party at RegenHub",
        startAt: "2026-08-14T15:00:00.000-06:00",
        endAt: null,
        placeName: "RegenHub",
        street: "1515 Walnut St",
        description: "",
      },
    ];
    const fetcher = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://luma.com/regenhub-mp3c") {
        return new Response(
          JSON.stringify({
            "@type": "Event",
            name: "Co-op Launch Party at RegenHub",
            url: "https://luma.com/regenhub-mp3c",
            startDate: "2026-08-14T15:00:00.000-06:00",
            description: "Come celebrate the launch!",
          }),
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    const [result] = await backfillMissingDescriptions(events, fetcher as typeof fetch);
    expect(result?.description).toBe("Come celebrate the launch!");
  });

  it("leaves the event alone when it already has a description, has no URL, or the follow-up fails", async () => {
    const already: ParsedLumaEvent = {
      url: "https://luma.com/a",
      name: "A",
      startAt: null,
      endAt: null,
      placeName: "",
      street: "",
      description: "already set",
    };
    const noUrl: ParsedLumaEvent = { ...already, url: "", description: "" };
    const failing: ParsedLumaEvent = { ...already, url: "https://luma.com/b", description: "" };
    const fetcher = async () => {
      throw new Error("network down");
    };
    const result = await backfillMissingDescriptions([already, noUrl, failing], fetcher as typeof fetch);
    expect(result).toEqual([already, noUrl, failing]);
  });
});

describe("splitAddress", () => {
  it("pulls the numbered street out of a Luma place string", () => {
    expect(splitAddress("RegenHub, 1515 Walnut St, Floor 2, Boulder, CO")).toEqual({
      placeName: "RegenHub",
      street: "1515 Walnut St",
    });
  });
});

describe("T-781 review fixes", () => {
  it("pulls only event-shaped Luma links out of pasted HTML", () => {
    expect(
      extractLumaUrls(
        "https://luma.com/5cmns1z1 https://lu.ma/event/evt-abc https://luma.com/user/usr-1 https://luma.com/calendar/cal-x/y",
      ),
    ).toEqual(["https://luma.com/5cmns1z1", "https://lu.ma/event/evt-abc"]);
  });

  it("leaves a 1515 Walnut outside Boulder alone", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      "@type": "Event",
      name: "Elsewhere",
      location: { name: "Some Hall", address: { streetAddress: "1515 Walnut St", addressLocality: "Philadelphia", postalCode: "19102" } },
    })}</script>`;
    expect(parseLumaHtml(html)[0]).toMatchObject({ placeName: "Some Hall", street: "1515 Walnut St", postalCode: "19102" });
  });
});

describe("T-781 round 3", () => {
  it("treats 1515 Walnut in Boulder as RegenHub from addressLocality, and skips Luma nav links", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      "@type": "Event",
      name: "Night",
      location: { name: "1515 Walnut St", address: { streetAddress: "1515 Walnut St", addressLocality: "Boulder" } },
    })}</script>`;
    expect(parseLumaHtml(html)[0]).toMatchObject({ placeName: "RegenHub", postalCode: "80302" });
    expect(extractLumaUrls("https://luma.com/discover https://luma.com/signin https://luma.com/abc")).toEqual(["https://luma.com/abc"]);
  });
});

describe("Luma fetch limits", () => {
  it.each(["https://luma.com:8443/abc", "https://user:pass@luma.com/abc", "https://user@luma.com/abc", "http://luma.com:22/abc", "ftp://luma.com/abc"])(
    "refuses %s, as a start or as a redirect", async (url) => {
      expect(isAllowedLumaUrl(url)).toBe(false);
      const fetcher = vi.fn(async () => new Response(null, { status: 302, headers: { location: url } }));
      await expect(fetchLumaHtml(url, fetcher as typeof fetch)).rejects.toThrow("not a luma URL");
      expect(fetcher).not.toHaveBeenCalled();
      await expect(fetchLumaHtml("https://luma.com/abc", fetcher as typeof fetch)).rejects.toThrow(/redirected off/);
      expect(fetcher).toHaveBeenCalledTimes(1);
    });

  it("asks over https even for an http link or an http redirect, whatever port it spells out", async () => {
    const asked: string[] = [];
    const fetcher = async (input: RequestInfo | URL) => {
      asked.push(String(input));
      return asked.length === 1 ? new Response(null, { status: 301, headers: { location: "http://luma.com:80/abc" } }) : new Response("ok");
    };
    expect(await fetchLumaHtml("http://lu.ma:80/abc", fetcher as typeof fetch)).toEqual({ url: "https://luma.com/abc", html: "ok" });
    expect(asked).toEqual(["https://lu.ma/abc", "https://luma.com/abc"]);
  });

  it("stops reading a page that never says how long it is once it passes 2 MB", async () => {
    let pulled = 0;
    let canceled = false;
    const chunk = new Uint8Array(100_000).fill(97);
    const endless = new ReadableStream<Uint8Array>({
      pull(c) { if (++pulled > 200) c.close(); else c.enqueue(chunk); },
      cancel() { canceled = true; },
    });
    await expect(fetchLumaHtml("https://luma.com/abc", (async () => new Response(endless)) as typeof fetch)).rejects.toThrow(/page too large/);
    expect(canceled).toBe(true);
    expect(pulled).toBeLessThan(25);
  });

  it("fetches at most 5 event pages at once, and still fills every description in order", async () => {
    let open = 0;
    let most = 0;
    const fetcher = async (input: RequestInfo | URL) => {
      most = Math.max(most, ++open);
      await new Promise((r) => setTimeout(r, 5));
      open--;
      const id = String(input).split("/").pop();
      return new Response(`<script type="application/ld+json">${JSON.stringify({ "@type": "Event", name: id, description: `About ${id}` })}</script>`);
    };
    const events = Array.from({ length: 17 }, (_, i) => ({
      url: `https://luma.com/e${i}`, name: `e${i}`, startAt: null, endAt: null, placeName: "", street: "", description: "",
    }));
    const out = await backfillMissingDescriptions(events, fetcher as typeof fetch);
    expect(most).toBe(5);
    expect(out.map((e) => e.description)).toEqual(events.map((e) => `About ${e.name}`));
  });

  it.each(["javascript:alert(1)", "data:text/html,x", "not a url"])("drops an event link of %s, keeping the event", (url) => {
    expect(parseLumaHtml(JSON.stringify({ "@type": "Event", name: "Night", url }))).toMatchObject([{ name: "Night", url: "" }]);
  });
});

it("a refused link doesn't make an event count as Luma's: a Meetup page keeps its own events", () => {
  const ld = [{ "@type": "Event", name: "A", url: "https://www.meetup.com/x/events/1" }, { "@type": "Event", name: "B", url: "https://www.meetup.com/x/events/2" }, { "@type": "Event", name: "C", "@id": "#event" }];
  expect(parseLumaHtml(`<script type="application/ld+json">${JSON.stringify(ld)}</script>`).map((e) => [e.name, e.url])).toEqual([
    ["A", "https://www.meetup.com/x/events/1"], ["B", "https://www.meetup.com/x/events/2"], ["C", ""]]);
  // On a Luma page, events with an unusable link stay, each its own.
  const luma = [{ "@type": "Event", name: "A", url: "https://luma.com/a" }, { "@type": "Event", name: "B", "@id": "#event" }, { "@type": "Event", name: "C", "@id": "#event" }];
  expect(parseLumaHtml(`<script type="application/ld+json">${JSON.stringify(luma)}</script>`).map((e) => e.name)).toEqual(["A", "B", "C"]);
});
