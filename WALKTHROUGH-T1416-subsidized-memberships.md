# Walkthrough: subsidized desks and Adjust membership (T-1416)

What's judged: can an admin move a paying desk member to a $0 hub-paid desk without losing their door code, and add a
new subsidized desk member (Lou) in one form? Look at the Billing box on a member's page and the New member form.

## Run it

Fictional people only; no Stripe, no locks.

```bash
PREVIEW_SUPABASE_PORT=18898 node --experimental-strip-types apps/web/test/preview/membership-server.mjs
(cd apps/web && NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:18898 NEXT_PUBLIC_SUPABASE_ANON_KEY=preview \
  SUPABASE_SERVICE_ROLE_KEY=preview NEXT_PUBLIC_SITE_URL=http://127.0.0.1:18893 \
  node_modules/.bin/next dev -H 127.0.0.1 -p 18893)
PLAYWRIGHT_DIR=<dir with node_modules/playwright> CHROMIUM_PATH=<chrome-headless-shell> \
  node scripts/staging/membership-shots.mjs http://127.0.0.1:18893 walkthrough/t1416
```

Signed in as Robin (site admin, co-op member). Pat has a Cold Desk with no billing, Sam pays $150/mo by card, Dana is
already subsidized.

## Steps

1. **Adjust membership** — `walkthrough/t1416/01-adjust-subsidized.png`
   "On Pat's Billing box, Adjust membership. Pick Cold Desk, Fully subsidized, a reason and an optional review date."

2. **Subsidized** — `02-subsidized.png`
   "Saved. It says Subsidized, $0, the hub pays, why, and when to look again. No renewal date, never past due."

3. **From a paid card desk** — `02b-card-to-subsidized.png`
   "Sam pays $150 by card. Choosing subsidized says exactly what happens: Stripe billing ends now, no refund, and he
   keeps desk access and his door code."

4. **End a subsidy** — `03-end-subsidy.png`
   "Ending one says what ends, the desk and door code, and what stays, desk access, so they can pick a paid plan."

5. **Lou, in one form** — `04-new-member-subsidized.png`
   "New member, Cold Desk, tick Start as fully subsidized, give the reason. One click: member, $0 membership, desk
   access and his own door code."

6. **Billing** — `05-billing.png`
   "Billing lists them at $0 with the reason, not as unpaid. They don't count as paying members or revenue."

`06-subsidized-greyscale.png` is step 2 in greyscale: the states read without colour.

Not shown: the members list (`/admin/members`) badge "Subsidized · $0/mo". That page reads auth users through
Supabase's admin API, which this preview doesn't serve; the badge is in `components/admin/MembersList.tsx`.
