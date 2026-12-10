/**
 * Found by search engines and AI assistants (T-663; our newest member found RegenHub by asking ChatGPT): /llms.txt,
 * the CoworkingSpace JSON-LD on / and /membership, the sitemap and robots. Every price from lib/plans.ts.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { GET as llmsRoute } from "@/app/llms.txt/route";
import sitemap from "@/app/sitemap";
import robots from "@/app/robots";
import { StructuredData, coworkingSpaceJsonLd, jsonForScript } from "@/components/seo/StructuredData";
import { HUB_EMAIL } from "@/components/layout/publicNav";
import { DAY_PASS_MEMBER_CENTS, DAY_PASS_PUBLIC_CENTS, MEMBERSHIP_LADDER, formatCents } from "@/lib/plans";
import { SERIES } from "@/lib/series";

const EMAIL = /[^\s@<(]+@[^\s@>)]+\.[a-z]{2,}/gi;

describe("/llms.txt", () => {
  it("answers 200 text/plain with the place, the hours and every price from lib/plans.ts", async () => {
    const res = llmsRoute();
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
    for (const path of ["/freeday", "/events", "/members", "/membership", "/news"]) expect(text).toContain(`https://regenhub.xyz${path}`);
  });

  it("names no email but the hub's own", async () => {
    const text = await llmsRoute().text();
    expect([...new Set(text.match(EMAIL))]).toEqual([HUB_EMAIL]);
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
