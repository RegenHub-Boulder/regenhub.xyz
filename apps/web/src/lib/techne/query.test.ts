import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRecords, listRecords, retryDelayMs } from "./query";

const savedEnv = { ...process.env };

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

describe("retryDelayMs", () => {
  it("honors numeric Retry-After seconds clamped to 250ms–3000ms", () => {
    expect(retryDelayMs("0", 0)).toBe(250);
    expect(retryDelayMs("0.1", 0)).toBe(250);
    expect(retryDelayMs("1.5", 0)).toBe(1500);
    expect(retryDelayMs("2", 1)).toBe(2000);
    expect(retryDelayMs("30", 0)).toBe(3000);
  });

  it("falls back to short backoff when Retry-After is absent or non-numeric", () => {
    expect(retryDelayMs(null, 0)).toBe(400);
    expect(retryDelayMs(null, 1)).toBe(1200);
    expect(retryDelayMs("Wed, 21 Oct 2026 07:28:00 GMT", 0)).toBe(400);
    expect(retryDelayMs("not-a-number", 1)).toBe(1200);
  });
});

describe("Techne query 429 retry/backoff", () => {
  it("retries a 429 with default backoff and returns records when a later attempt succeeds", async () => {
    const delays: number[] = [];
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        if (calls === 1) return new Response("rate limited", { status: 429 });
        return Response.json({
          records: [
            {
              uri: "at://did:plc:hub/community.lexicon.calendar.event/ev1",
              cid: "bafy1",
              author: "did:plc:hub",
              collection: "community.lexicon.calendar.event",
              value: { name: "Test" },
            },
          ],
        });
      }),
    );

    const rows = await listRecords(
      { where: { type: { is: "community.lexicon.calendar.event" } } },
      { revalidate: 0, sleep: async (ms) => { delays.push(ms); } },
    );

    expect(calls).toBe(2);
    expect(delays).toEqual([400]);
    expect(rows).toHaveLength(1);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("honors numeric Retry-After header on 429 retries", async () => {
    const delays: number[] = [];
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        if (calls === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "1" } });
        if (calls === 2) return new Response("still busy", { status: 429, headers: { "retry-after": "10" } });
        return Response.json({ records: [] });
      }),
    );

    const rows = await getRecords(["at://did:plc:hub/pub.techne.draft.event.config/a-cfg"], {
      revalidate: 0,
      sleep: async (ms) => { delays.push(ms); },
    });

    expect(calls).toBe(3);
    expect(delays).toEqual([1000, 3000]);
    expect(rows).toEqual([]);
  });

  it("stops after 2 retries (3 attempts), logs a warning, and returns null", async () => {
    const delays: number[] = [];
    const fetchMock = vi.fn(async () => new Response("rate limited", { status: 429 }));
    vi.stubGlobal("fetch", fetchMock);

    const rows = await getRecords(["at://did:plc:hub/pub.techne.draft.event.config/a-cfg"], {
      revalidate: 0,
      sleep: async (ms) => { delays.push(ms); },
    });

    expect(rows).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([400, 1200]);
    expect(console.warn).toHaveBeenCalledWith(
      "[techne] pub.techne.draft.query.getRecords returned 429 after 3 attempts",
    );
  });

  it("does not retry non-429 HTTP failures", async () => {
    const delays: number[] = [];
    const fetchMock = vi.fn(async () => new Response("oops", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    const rows = await listRecords(
      { where: { type: { is: "community.lexicon.calendar.rsvp" } } },
      { revalidate: 0, sleep: async (ms) => { delays.push(ms); } },
    );

    expect(rows).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith("[techne] pub.techne.draft.query.listRecords returned 500");
  });
});
