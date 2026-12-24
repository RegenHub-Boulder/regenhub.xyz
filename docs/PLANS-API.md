# GET /api/plans

RegenHub's public prices as JSON, so another site (techne.community) can show them without copying numbers.
`https://regenhub.xyz/api/plans`: no key, no cookies, no member data.

```json
{
  "version": 1,
  "currency": "usd",
  "membership_from_cents": 3000,
  "plans": [
    {
      "key": "member_basic",
      "label": "Member + 1 day/mo",
      "kind": "days",
      "monthly_cents": 3000,
      "days_per_month": 1,
      "description": "The member nights and demos, and a coworking day each month."
    },
    {
      "key": "hot_desk",
      "label": "Hot Desk",
      "kind": "desk",
      "monthly_cents": 25000,
      "days_per_month": null,
      "description": "Permanent door code + 24/7 access to any open desk."
    }
  ],
  "day_pass": { "public_cents": 3000, "member_cents": 2500 },
  "links": {
    "membership": "https://regenhub.xyz/membership",
    "apply": "https://regenhub.xyz/apply",
    "free_day": "https://regenhub.xyz/freeday"
  }
}
```

(Two of the five plans shown.)

- **Amounts** are whole US cents, list price a month, before promo codes.
- **`plans`** is every plan on sale, cheapest first. `kind` is `days` (`days_per_month` coworking days) or `desk`
  (every day, 24/7; `days_per_month` is null). Joining needs an approval, so link to `links.apply` or
  `links.membership`, not to a checkout.
- **`day_pass`**: one day, for anyone and for a paying member.
- **Reading it from a browser** works from any site (`Access-Control-Allow-Origin: *`); don't send credentials.
- **Caching**: 5 minutes in a browser, 1 hour in a shared cache. Keep a copy for when it can't be reached.
- **Changes**: new fields may appear, so ignore ones you don't know. Renaming or removing one is a new `version`.

The numbers come from `packages/shared/src/prices.ts` and `apps/web/src/lib/plans.ts`; the shape is
`apps/web/src/lib/publicPlans.ts`, held by `src/app/api/plans/route.test.ts`.
