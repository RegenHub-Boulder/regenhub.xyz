import { HUB_ADDRESS_PARTS, HUB_EMAIL, HUB_TELEGRAM, HUB_VISITOR_HOURS } from "@/components/layout/publicNav";
import { DAY_PASS_PUBLIC_CENTS, MEMBERSHIP_LADDER } from "@/lib/plans";
import { SITE_DESCRIPTION, siteUrl } from "@/lib/metadata";

const dollars = (cents: number) => (cents / 100).toFixed(2);

/**
 * Schema.org `CoworkingSpace` for RegenHub (T-663), so search engines and AI assistants read the place, hours and
 * prices the page shows. Every offer comes from lib/plans.ts.
 */
export function coworkingSpaceJsonLd(base: URL = siteUrl()) {
  const at = (path: string) => new URL(path, base).toString();
  return {
    "@context": "https://schema.org",
    "@type": "CoworkingSpace",
    "@id": at("/#coworkingspace"),
    name: "RegenHub Boulder",
    url: at("/"),
    description: SITE_DESCRIPTION,
    image: at("/og-default.jpg"),
    email: HUB_EMAIL,
    sameAs: [HUB_TELEGRAM],
    address: {
      "@type": "PostalAddress",
      streetAddress: HUB_ADDRESS_PARTS.street,
      addressLocality: HUB_ADDRESS_PARTS.locality,
      addressRegion: HUB_ADDRESS_PARTS.region,
      postalCode: HUB_ADDRESS_PARTS.postalCode,
      addressCountry: HUB_ADDRESS_PARTS.country,
    },
    openingHoursSpecification: [{
      "@type": "OpeningHoursSpecification",
      dayOfWeek: [...HUB_VISITOR_HOURS.days],
      opens: HUB_VISITOR_HOURS.opens,
      closes: HUB_VISITOR_HOURS.closes,
    }],
    makesOffer: [
      { "@type": "Offer", name: "Free day", price: "0.00", priceCurrency: "USD", url: at("/freeday") },
      { "@type": "Offer", name: "Day pass", price: dollars(DAY_PASS_PUBLIC_CENTS), priceCurrency: "USD", url: at("/membership") },
      ...MEMBERSHIP_LADDER.map((p) => ({
        "@type": "Offer",
        name: p.label,
        description: p.description,
        price: dollars(p.defaultMonthlyCents),
        priceCurrency: "USD",
        url: at("/membership"),
        priceSpecification: {
          "@type": "UnitPriceSpecification",
          price: dollars(p.defaultMonthlyCents),
          priceCurrency: "USD",
          unitCode: "MON",
          unitText: "month",
        },
      })),
    ],
  };
}

/**
 * JSON for inside a `<script>`: `<`, `>`, `&` and the two line separators escaped, so no value can close the script
 * or open markup.
 */
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** The CoworkingSpace JSON-LD, on `/` and `/membership`. */
export function StructuredData() {
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonForScript(coworkingSpaceJsonLd()) }} />;
}
