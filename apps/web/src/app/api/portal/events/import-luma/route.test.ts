import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeSupabaseMock } from "../../../../../../test/mockSupabase";

vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
vi.mock("@/lib/techne/config", () => ({
  techneConfig: vi.fn(),
  siteOrigin: () => "https://regenhub.test",
}));
vi.mock("@/lib/regenos/config", () => ({
  regenosCollectiveDid: vi.fn(),
}));
vi.mock("@/lib/techne/webSession", () => ({ currentTechne: vi.fn() }));
vi.mock("@/lib/techne/roster", () => ({ stewardCheck: vi.fn() }));

import { createServiceClient } from "@/lib/supabase/admin";
import { techneConfig } from "@/lib/techne/config";
import { regenosCollectiveDid } from "@/lib/regenos/config";
import { currentTechne } from "@/lib/techne/webSession";
import { stewardCheck } from "@/lib/techne/roster";
import { POST } from "./route";

const SITE = "https://regenhub.test";
const COLLECTIVE = "did:plc:regenhubcollective";
const STEWARD = { did: "did:plc:steward1", handle: "steward.techne.town" };

function jsonReq(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${SITE}/api/portal/events/import-luma`, {
    method: "POST",
    headers: {
      origin: SITE,
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.mocked(techneConfig).mockReturnValue({ pdsUrl: "https://pds.test" } as never);
  vi.mocked(regenosCollectiveDid).mockReturnValue(COLLECTIVE);
  vi.mocked(createServiceClient).mockReturnValue(
    makeSupabaseMock({ rpcs: { techne_rate_ok: { data: true } } }) as never,
  );
  vi.mocked(currentTechne).mockResolvedValue(STEWARD);
  vi.mocked(stewardCheck).mockResolvedValue({
    steward: true,
    me: { did: STEWARD.did, role: 40, since: null },
    holders: [],
  } as never);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("<html></html>", { status: 200 })));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("POST /api/portal/events/import-luma (Techne steward auth)", () => {
  it("returns 404 when Techne sign-in or collective DID is not configured", async () => {
    vi.mocked(techneConfig).mockReturnValue(null);
    const res1 = await POST(jsonReq({ text: "https://luma.com/5cmns1z1" }));
    expect(res1.status).toBe(404);

    vi.mocked(techneConfig).mockReturnValue({ pdsUrl: "https://pds.test" } as never);
    vi.mocked(regenosCollectiveDid).mockReturnValue(null);
    const res2 = await POST(jsonReq({ text: "https://luma.com/5cmns1z1" }));
    expect(res2.status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses non-JSON and cross-site requests before touching auth or Luma", async () => {
    const nonJson = await POST(
      new Request(`${SITE}/api/portal/events/import-luma`, {
        method: "POST",
        headers: { origin: SITE, "content-type": "text/plain" },
        body: "https://luma.com/5cmns1z1",
      }),
    );
    expect(nonJson.status).toBe(415);

    const crossSite = await POST(
      jsonReq({ text: "https://luma.com/5cmns1z1" }, { origin: "https://evil.example" }),
    );
    expect(crossSite.status).toBe(403);
    expect(currentTechne).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns 401 when signed out of Techne", async () => {
    vi.mocked(currentTechne).mockResolvedValue(null);
    const res = await POST(jsonReq({ text: "https://luma.com/5cmns1z1" }));
    expect(res.status).toBe(401);
    expect(stewardCheck).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns 429 when rate-limited", async () => {
    vi.mocked(createServiceClient).mockReturnValue(
      makeSupabaseMock({ rpcs: { techne_rate_ok: { data: false } } }) as never,
    );
    const res = await POST(jsonReq({ text: "https://luma.com/5cmns1z1" }));
    expect(res.status).toBe(429);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns 503 when Techne steward roster cannot be read", async () => {
    vi.mocked(stewardCheck).mockResolvedValue(null);
    const res = await POST(jsonReq({ text: "https://luma.com/5cmns1z1" }));
    expect(res.status).toBe(503);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns 403 when signed-in Techne user is not a steward", async () => {
    vi.mocked(stewardCheck).mockResolvedValue({
      steward: false,
      me: { did: STEWARD.did, role: 10, since: null },
      holders: [],
    } as never);
    const res = await POST(jsonReq({ text: "https://luma.com/5cmns1z1" }));
    expect(res.status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects empty or oversized pastes", async () => {
    expect((await POST(jsonReq({ text: "   " }))).status).toBe(400);
    expect((await POST(jsonReq({ text: "x".repeat(1_000_001) }))).status).toBe(413);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fetches an allowed Luma URL for a steward, normalizes RegenHub address, and preserves the URL", async () => {
    const lumaHtml = `<!doctype html><html><head>
      <script type="application/ld+json">${JSON.stringify({
        "@context": "https://schema.org",
        "@type": "Event",
        name: "Sodality & Logos Salon",
        url: "https://luma.com/5cmns1z1",
        startDate: "2026-12-20T18:00:00-07:00",
        endDate: "2026-12-20T21:00:00-07:00",
        description: "Evening discussion at Regen Hub.",
        location: {
          "@type": "Place",
          name: "Regen Hub",
          address: { "@type": "PostalAddress", streetAddress: "Regen Hub", addressLocality: "Boulder" },
        },
      })}</script>
      <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: {
          pageProps: {
            initialData: {
              data: {
                event: {
                  name: "Sodality & Logos Salon",
                  geo_address_info: {
                    full_address: "Regen Hub, 1515 Walnut St Ste 200, Boulder, CO 80302, USA",
                    short_address: "1515 Walnut St Ste 200, Boulder, CO",
                  },
                },
              },
            },
          },
        },
      })}</script>
    </head></html>`;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe("https://luma.com/5cmns1z1");
      return new Response(lumaHtml, { status: 200, headers: { "content-type": "text/html" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await POST(jsonReq({ text: "https://luma.com/5cmns1z1" }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { events: Record<string, unknown>[]; errors: string[] };
    expect(json.errors).toEqual([]);
    expect(json.events).toEqual([
      {
        url: "https://luma.com/5cmns1z1",
        name: "Sodality & Logos Salon",
        startAt: "2026-12-20T18:00:00-07:00",
        endAt: "2026-12-20T21:00:00-07:00",
        placeName: "RegenHub",
        street: "1515 Walnut St, Suite 200",
        postalCode: "80302",
        description: "Evening discussion at Regen Hub.",
      },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("ignores non-Luma URLs (SSRF defense)", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const res = await POST(jsonReq({ text: "http://169.254.169.254/latest/meta-data/ https://evil.example/event" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ events: [], errors: [] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps every event of a calendar page whose events carry no url", async () => {
    const events = ["One", "Two", "Three"].map((name, i) => ({
      "@type": "Event",
      name,
      startDate: `2026-12-2${i}T18:00:00-07:00`,
      description: `${name} night.`,
    }));
    const html = `<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@graph": events })}</script>`;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(html, { status: 200 })));
    const res = await POST(jsonReq({ text: "https://luma.com/regenhub" }));
    const json = (await res.json()) as { events: { name: string; url: string }[] };
    expect(json.events.map((e) => e.name)).toEqual(["One", "Two", "Three"]);
    // A calendar page's URL isn't any one event's registration link.
    expect(json.events.every((e) => e.url === "")).toBe(true);
  });
});
