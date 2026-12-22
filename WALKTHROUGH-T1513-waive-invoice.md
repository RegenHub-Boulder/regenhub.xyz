# Walkthrough: waive one open invoice (T-1513)

What's judged: can an admin forgive one overdue USDC invoice from the member's Billing box, without cancelling or
subsidizing, and does the membership carry on (active, next period billed)? Look at the Billing box and the Activity tab.

## Run it

Fictional people only; no Stripe (so the Open card invoices list stays hidden), no locks.

```bash
PREVIEW_SUPABASE_PORT=18898 node --experimental-strip-types apps/web/test/preview/waive-server.mjs
(cd apps/web && NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:18898 NEXT_PUBLIC_SUPABASE_ANON_KEY=preview \
  SUPABASE_SERVICE_ROLE_KEY=preview NEXT_PUBLIC_SITE_URL=http://127.0.0.1:18893 \
  node_modules/.bin/next dev -H 127.0.0.1 -p 18893)
PLAYWRIGHT_DIR=<dir with node_modules/playwright> CHROMIUM_PATH=<chrome-headless-shell> \
  node scripts/staging/waive-shots.mjs http://127.0.0.1:18893 walkthrough/t1513
```

Signed in as Robin (site admin). Pat has a USDC Cold Desk, 10 days past due on renewal #42365 ($150).

## Steps

1. **Past due** — `walkthrough/t1513/01-past-due.png`
   "Pat is past due on one $150 USDC renewal. The open invoice has a Waive… button; the paid one doesn't."

2. **Confirm** — `02-confirm.png`
   "Waive… says what it does: forgive $150, membership carries on, and the door comes back if that's why it went. A
   reason is required."

3. **Waived** — `03-waived.png`
   "Done. The invoice is void, Pat is active again, and the next renewal moved to January 11, so billing carries on."

4. **On the record** — `04-activity.png`
   "The activity tab says who waived what, the effects, and why."

5. **Greyscale** — `05-waived-greyscale.png`
   "Status and invoice states still read without colour."

Card invoices work the same way from an Open card invoices list under the crypto invoices, read from Stripe; this
preview has no Stripe, so that list isn't shown.
