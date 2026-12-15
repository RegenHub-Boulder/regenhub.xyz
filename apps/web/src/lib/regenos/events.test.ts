import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";

import {
  externalLinksOf,
  fetchAttendances,
  formatEventLocation,
} from "@/lib/regenos/events";

describe("formatEventLocation", () => {
  it("joins a venue name to its full street address", () => {
    expect(
      formatEventLocation({
        name: "RegenHub",
        street: "1515 Walnut St, Suite 200",
        locality: "Boulder",
        region: "CO",
        postalCode: "80302",
      }),
    ).toBe("RegenHub · 1515 Walnut St, Suite 200, Boulder, CO 80302");
  });

  it("does not print the same thing twice when the venue name IS the city line", () => {
    // The reported defect: Luma-imported events carry `name: "Boulder, CO"`
    // alongside locality/region, which rendered "Boulder, CO · Boulder, CO".
    expect(formatEventLocation({ name: "Boulder, CO", locality: "Boulder", region: "CO" })).toBe(
      "Boulder, CO",
    );
  });

  it("drops a venue name the street address already contains", () => {
    expect(
      formatEventLocation({
        name: "Boulder, CO",
        street: "1515 Walnut St",
        locality: "Boulder",
        region: "CO",
      }),
    ).toBe("1515 Walnut St, Boulder, CO");
  });

  it("drops a street line the venue name already contains", () => {
    expect(formatEventLocation({ name: "RegenHub, Boulder", locality: "Boulder" })).toBe(
      "RegenHub, Boulder",
    );
  });

  it("returns whichever half exists on its own", () => {
    expect(formatEventLocation({ name: "RegenHub" })).toBe("RegenHub");
    expect(formatEventLocation({ locality: "Boulder", region: "CO" })).toBe("Boulder, CO");
  });

  it("ignores whitespace-only fields", () => {
    expect(formatEventLocation({ name: "  ", street: " ", locality: "Boulder", region: "CO" })).toBe(
      "Boulder, CO",
    );
  });

  it("is empty when the address is", () => {
    expect(formatEventLocation({})).toBe("");
  });
});

describe("externalLinksOf", () => {
  it("keeps non-series https links, deduplicates, and drops series and non-https links", () => {
    expect(
      externalLinksOf([
        { uri: "https://regenhub.xyz/events/agents-night", name: "Agents Building Night" },
        { uri: "https://luma.com/5cmns1z1", name: "Register on Luma" },
        { uri: "https://luma.com/5cmns1z1", name: "Duplicate" },
        { uri: "https://example.org/info" },
        { uri: "http://insecure.example/a", name: "HTTP" },
        { uri: "javascript:alert(1)", name: "XSS" },
      ]),
    ).toEqual([
      { uri: "https://luma.com/5cmns1z1", name: "Register on Luma" },
      { uri: "https://example.org/info" },
    ]);
  });
});

describe("fetchAttendances", () => {
  const savedEnv = { ...process.env };
  const ev = (k: string) => `at://did:plc:hub/community.lexicon.calendar.event/${k}`;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.REGENOS_BASE_URL = "https://techne.test";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    process.env = { ...savedEnv };
  });

  it("returns [] without calling Techne when given no URIs", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await fetchAttendances([])).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("batches multiple events into one listRecords query, follows cursors, and returns 0 going for quiet nights", async () => {
    const calls: URL[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        calls.push(url);
        const cursor = url.searchParams.get("cursor");
        if (!cursor) {
          return Response.json({
            records: [
              {
                uri: "at://did:plc:alice/community.lexicon.calendar.rsvp/1",
                cid: "c1",
                author: "did:plc:alice",
                collection: "community.lexicon.calendar.rsvp",
                value: { subject: { uri: ev("a") }, status: "community.lexicon.calendar.rsvp#going", createdAt: "2026-12-01T00:00:00Z" },
              },
              {
                uri: "at://did:plc:bob/community.lexicon.calendar.rsvp/1",
                cid: "c2",
                author: "did:plc:bob",
                collection: "community.lexicon.calendar.rsvp",
                value: { subject: { uri: ev("a") }, status: "community.lexicon.calendar.rsvp#going", createdAt: "2026-12-01T00:00:00Z" },
              },
            ],
            cursor: "page-2",
          });
        }
        return Response.json({
          records: [
            {
              uri: "at://did:plc:bob/community.lexicon.calendar.rsvp/2",
              cid: "c3",
              author: "did:plc:bob",
              collection: "community.lexicon.calendar.rsvp",
              value: { subject: { uri: ev("a") }, status: "community.lexicon.calendar.rsvp#notgoing", createdAt: "2026-12-02T00:00:00Z" },
            },
            {
              uri: "at://did:plc:carol/community.lexicon.calendar.rsvp/1",
              cid: "c4",
              author: "did:plc:carol",
              collection: "community.lexicon.calendar.rsvp",
              value: { subject: { uri: ev("c") }, status: "community.lexicon.calendar.rsvp#going", createdAt: "2026-12-03T00:00:00Z" },
            },
          ],
        });
      }),
    );

    const out = await fetchAttendances([ev("a"), ev("b"), ev("c")], { revalidate: 0 });
    expect(calls).toHaveLength(2); // 2 pages of ONE batched query
    expect(calls[0].pathname).toBe("/xrpc/pub.techne.draft.query.listRecords");
    expect(JSON.parse(calls[0].searchParams.get("query")!)).toEqual({
      where: {
        all: [
          { type: { is: "community.lexicon.calendar.rsvp" } },
          { subject: { in: [ev("a"), ev("b"), ev("c")] } },
        ],
      },
    });
    expect(out[0]?.going).toBe(1);
    expect(out[0]?.goingDids).toEqual(["did:plc:alice"]);
    expect(out[1]).toEqual({ going: 0, goingDids: [], goingRsvps: [] });
    expect(out[2]?.going).toBe(1);
    expect(out[2]?.goingDids).toEqual(["did:plc:carol"]);
  });

  it("chunks >30 URIs sequentially and maps only a failed chunk's URIs to null", async () => {
    const uris = Array.from({ length: 35 }, (_, i) => ev(`ev-${i}`));
    let callNum = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        callNum++;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Promise.resolve();
        inFlight--;
        if (callNum === 1) {
          return Response.json({
            records: [
              {
                uri: "at://did:plc:alice/community.lexicon.calendar.rsvp/1",
                cid: "c1",
                author: "did:plc:alice",
                collection: "community.lexicon.calendar.rsvp",
                value: { subject: { uri: ev("ev-0") }, status: "community.lexicon.calendar.rsvp#going", createdAt: "2026-12-01T00:00:00Z" },
              },
            ],
          });
        }
        return new Response("upstream error", { status: 500 });
      }),
    );

    const out = await fetchAttendances(uris, { revalidate: 0, sleep: async () => {} });
    expect(callNum).toBe(2);
    expect(maxInFlight).toBe(1);
    expect(out[0]?.going).toBe(1);
    expect(out[29]).toEqual({ going: 0, goingDids: [], goingRsvps: [] });
    for (let i = 30; i < 35; i++) expect(out[i]).toBeNull();
  });
});
