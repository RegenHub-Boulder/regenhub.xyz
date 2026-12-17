/**
 * Found by search engines and AI assistants (T-663; our newest member found RegenHub by asking ChatGPT): /llms.txt,
 * the CoworkingSpace JSON-LD on / and /membership, Event JSON-LD on /events and detail pages, the sitemap and robots.
 * Every price from lib/plans.ts.
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { GET as llmsRoute } from "@/app/llms.txt/route";
import sitemap from "@/app/sitemap";
import robots from "@/app/robots";
import { StructuredData, coworkingSpaceJsonLd, jsonForScript } from "@/components/seo/StructuredData";
import { EventStructuredData, EventsStructuredData, eventJsonLd, eventsGraphJsonLd } from "@/components/seo/EventStructuredData";
import { HUB_EMAIL, HUB_HOSTING_EMAIL } from "@/components/layout/publicNav";
import { llmsTxt } from "@/lib/llmsTxt";
import { DAY_PASS_MEMBER_CENTS, DAY_PASS_PUBLIC_CENTS, MEMBERSHIP_LADDER, formatCents } from "@/lib/plans";
import { SERIES } from "@/lib/series";

const EMAIL = /[^\s@<(]+@[^\s@>)]+\.[a-z]{2,}/gi;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("/llms.txt", () => {
  it("answers 200 text/plain with the place, the hours, hosting contact and every price from lib/plans.ts", async () => {
    vi.stubEnv("REGENOS_BASE_URL", "");
    const res = await llmsRoute();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const text = await res.text();
    expect(text.startsWith("# RegenHub Boulder\n")).toBe(true);
    expect(text).toContain("1515 Walnut St, Suite 200, Boulder, CO 80302");
    expect(text).toContain("Weekdays 8 AM to 6 PM");
    expect(text).toContain(`Day pass: ${formatCents(DAY_PASS_PUBLIC_CENTS)} a day (${formatCents(DAY_PASS_MEMBER_CENTS)} for members`);
    for (const p of MEMBERSHIP_LADDER) expect(text).toContain(`- ${p.label}: ${formatCents(p.defaultMonthlyCents)} a month.`);
    for (const s of SERIES) expect(text).toContain(`- ${s.name}: `);
    expect(text).toContain("Studio Night: Fourth Tuesday of each month, 6 PM to 8 PM (members only).");
    expect(text).toContain(`Hosting an event: email ${HUB_HOSTING_EMAIL}`);
    for (const path of ["/freeday", "/events", "/members", "/membership", "/news"]) expect(text).toContain(`https://regenhub.xyz${path}`);
  });

  it("names no email but the hub's own", async () => {
    vi.stubEnv("REGENOS_BASE_URL", "");
    const text = await (await llmsRoute()).text();
    expect([...new Set(text.match(EMAIL))].sort()).toEqual([HUB_EMAIL, HUB_HOSTING_EMAIL].sort());
  });

  it("appends upcoming events cleanly when provided and falls back to static text if Techne is unreachable", async () => {
    const withEvents = llmsTxt(new URL("https://regenhub.xyz"), [
      { name: "Agents Building Night", startAt: "2026-12-22T01:00:00.000Z", url: "/events/did%3Aplc%3Ax/abc" },
    ]);
    expect(withEvents).toContain("### Upcoming (next 30 days)");
    expect(withEvents).toContain("[Agents Building Night](https://regenhub.xyz/events/did%3Aplc%3Ax/abc)");
    // Brackets in a title can't break the link.
    expect(llmsTxt(new URL("https://regenhub.xyz"), [
      { name: "Demo [beta] night", startAt: "2026-12-22T01:00:00.000Z", url: "/events/x/y" },
    ])).toContain("[Demo \\[beta\\] night](https://regenhub.xyz/events/x/y)");

    // When Techne is configured but unreachable, /llms.txt still responds 200 with static content.
    vi.stubEnv("REGENOS_BASE_URL", "https://techne.unreachable.test");
    vi.stubEnv("REGENOS_COLLECTIVE_DID", "did:plc:regenhubtest");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
    const res = await llmsRoute();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("# RegenHub Boulder");
    expect(text).not.toContain("### Upcoming (next 30 days)");
  });
});

describe("the CoworkingSpace JSON-LD", () => {
  it("renders one script that parses, with an offer per plan priced from lib/plans.ts", () => {
    const html = renderToStaticMarkup(StructuredData());
    const m = html.match(/^<script type="application\/ld\+json">([\s\S]*)<\/script>$/);
    expect(m).not.toBeNull();
    const data = JSON.parse(m![1]);
    expect(data).toEqual(coworkingSpaceJsonLd());
    expect(data["@type"]).toBe("CoworkingSpace");
    expect(data.address).toMatchObject({ streetAddress: "1515 Walnut St, Suite 200", addressLocality: "Boulder", postalCode: "80302" });
    const offers = data.makesOffer as { name: string; price: string }[];
    expect(offers.find((o) => o.name === "Day pass")!.price).toBe((DAY_PASS_PUBLIC_CENTS / 100).toFixed(2));
    for (const p of MEMBERSHIP_LADDER) expect(offers.find((o) => o.name === p.label)!.price).toBe((p.defaultMonthlyCents / 100).toFixed(2));
  });

  it("can't be broken out of: a value holding </script> or markup stays inside the JSON", () => {
    const evil = { name: "</script><script>alert(1)</script>", note: "a & b <!-- \u2028 \u2029" };
    const out = jsonForScript(evil);
    expect(out).not.toMatch(/[<>&\u2028\u2029]/);
    expect(JSON.parse(out)).toEqual(evil);
  });

  it("is on / and /membership", () => {
    for (const f of ["app/page.tsx", "app/membership/page.tsx"]) {
      expect(readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8"), f).toContain("<StructuredData />");
    }
  });
});

describe("schema.org/Event JSON-LD", () => {
  it("emits valid Event JSON-LD with escaped markup and PostalAddress", () => {
    const event = {
      name: "Salon </script><script>alert(1)</script>",
      startAt: "2026-12-20T01:00:00.000Z",
      endAt: "2026-12-20T04:00:00.000Z",
      url: "/events/did%3Aplc%3Ax/abc",
      cancelled: false,
      atHub: true,
    };
    const html = renderToStaticMarkup(EventStructuredData({ event }));
    const m = html.match(/^<script type="application\/ld\+json">([\s\S]*)<\/script>$/);
    expect(m).not.toBeNull();
    expect(m![1]).not.toContain("</script>");
    expect(m![1]).toContain("\\u003c/script\\u003e");
    const parsed = JSON.parse(m![1]);
    expect(parsed).toEqual(eventJsonLd(event));
    expect(parsed).toMatchObject({
      "@context": "https://schema.org",
      "@type": "Event",
      name: event.name,
      startDate: event.startAt,
      endDate: event.endAt,
      eventAttendanceMode: "https://schema.org/OfflineEventAttendanceMode",
      eventStatus: "https://schema.org/EventScheduled",
      url: "https://regenhub.xyz/events/did%3Aplc%3Ax/abc",
      organizer: { "@type": "Organization", name: "RegenHub Boulder", url: "https://regenhub.xyz/" },
    });
    expect(parsed.location.address).toMatchObject({
      "@type": "PostalAddress",
      streetAddress: "1515 Walnut St, Suite 200",
      addressLocality: "Boulder",
      addressRegion: "CO",
      postalCode: "80302",
    });
    // A listed event elsewhere with no address of its own gets no place, never the hub's door.
    expect(eventJsonLd({ ...event, atHub: false }).location).toBeUndefined();
    // A hub night posted at a named venue with no address: no place, never that name over the hub's street.
    expect(eventJsonLd({ ...event, location: { name: "Avanti" } }).location).toBeUndefined();

    const graphHtml = renderToStaticMarkup(EventsStructuredData({ events: [{ ...event, cancelled: true }] }));
    const gm = graphHtml.match(/^<script type="application\/ld\+json">([\s\S]*)<\/script>$/);
    expect(gm).not.toBeNull();
    expect(JSON.parse(gm![1])).toEqual(eventsGraphJsonLd([{ ...event, cancelled: true }]));
    expect(JSON.parse(gm![1])["@graph"][0].eventStatus).toBe("https://schema.org/EventCancelled");
    expect(renderToStaticMarkup(EventsStructuredData({ events: [] }))).toBe("");
    // An event the calendar only lists doesn't name RegenHub as its organizer.
    expect(eventJsonLd({ ...event, listed: true })).not.toHaveProperty("organizer");
  });
});

describe("sitemap and robots", () => {
  it("lists the public pages and keeps the private ones out", () => {
    const urls = sitemap().map((e) => e.url);
    for (const path of ["/", "/freeday", "/membership", "/events", "/members", "/news", "/llms.txt"]) {
      expect(urls).toContain(new URL(path, "https://regenhub.xyz").toString());
    }
    expect(urls.some((u) => /\/(admin|portal|api|wall|oauth)/.test(u))).toBe(false);
    const r = robots();
    const rule = Array.isArray(r.rules) ? r.rules[0] : r.rules;
    expect(rule.allow).toBe("/");
    expect(rule.disallow).toEqual(expect.arrayContaining(["/admin", "/portal", "/api", "/wall", "/oauth", "/r/"]));
    expect(r.sitemap).toBe("https://regenhub.xyz/sitemap.xml");
  });
});
