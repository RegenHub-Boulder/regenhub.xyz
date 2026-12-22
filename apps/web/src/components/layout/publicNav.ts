import type { NavLink } from "@/components/nav/MobileNav";

/**
 * The public site's one nav. Header and footer both read it so a stranger sees
 * the same four doors everywhere, in the same order.
 */
export const PUBLIC_NAV: NavLink[] = [
  { href: "/events", label: "Events" },
  { href: "/membership", label: "Membership" },
  { href: "/news", label: "News" },
  { href: "/freeday", label: "Free Day" },
];

/** Street address, one place, in parts (the JSON-LD needs them) and as one line. */
export const HUB_ADDRESS_PARTS = {
  street: "1515 Walnut St, Suite 200",
  locality: "Boulder",
  region: "CO",
  postalCode: "80302",
  country: "US",
} as const;
export const HUB_ADDRESS = `${HUB_ADDRESS_PARTS.street}, ${HUB_ADDRESS_PARTS.locality}, ${HUB_ADDRESS_PARTS.region} ${HUB_ADDRESS_PARTS.postalCode}`;
/** The hours and the room as the home page's "Work here" says them; /llms.txt and the JSON-LD read the same. */
export const HUB_HOURS =
  "Weekdays 8 AM to 6 PM on a free day, a day pass or a day plan. Members on the every-day plans come and go 24/7 with their own door code.";
/** Visitors' hours, for the structured data: weekdays 08:00–18:00. */
export const HUB_VISITOR_HOURS = { days: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"], opens: "08:00", closes: "18:00" } as const;
export const HUB_IN_THE_SPACE =
  "Fiber internet, standing desks, a kitchen with coffee and tea, meeting rooms and three sound-proof phone booths.";
export const HUB_EMAIL = "boulder.regenhub@gmail.com";
/** Where to ask about hosting a night, workshop or salon (/events, /llms.txt). */
export const HUB_HOSTING_EMAIL = "hello@regenhub.xyz";
export const HUB_TELEGRAM = "https://t.me/+Mg1PLuT9pX9mMGVh";
