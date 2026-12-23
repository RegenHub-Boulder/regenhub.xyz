# T-771: real clicks on Mail → Analytics, and three small fixes

What is judged: on `/admin/mail?tab=analytics`, Clicked now counts people, with the scanner clicks shown apart, and a
member's name reads as a link. Screens: `walkthrough/t-771/01-analytics-desktop.png`, `01-analytics-phone.png`.

## Run it (fictional mail only)

```bash
node --experimental-strip-types apps/web/test/preview/mail-server.mjs   # Supabase stand-in on :18796
cd apps/web && NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:18796 NEXT_PUBLIC_SUPABASE_ANON_KEY=preview \
  SUPABASE_SERVICE_ROLE_KEY=preview NEXT_PUBLIC_SITE_URL=http://127.0.0.1:18791 EMAIL_PROVIDER=outbox \
  node_modules/.bin/next dev -H 127.0.0.1 -p 18791
PLAYWRIGHT_DIR=<dir with node_modules/playwright> node scripts/staging/mail-analytics-shots.mjs http://127.0.0.1:18791 walkthrough/t-771
```

The seed has fifteen readers of the last issue behind a mail scanner that opens all six links in two seconds.

## Steps

1. **Mail → Analytics, the headline.** Show Clicked: 33, 24%, 32 people.
   "Clicked now counts people. The mail scanners that open every link are left out."
2. **Open "90 automated inbox scanner clicks filtered".** Show the three lines under it.
   "Nothing is hidden: here is how many were filtered, and the rule. Four different links in ten seconds, or three in two."
3. **By kind and Newsletter issues.** Show the Clicked column, and the line under the issues table.
   "Both tables count the same way. December's issue shows 12 real clicks, not 27."
4. **Bounces and Not mailed.** Point at Maya Reyes and Fran Lee, underlined.
   "A member's name is underlined, so you can see it opens their page."

Not on screen: `/portal` shows "In the hub today" to a member whose active plan sits under a newer unfinished checkout;
Retry in the newsletter studio answers "This issue is currently sending" while another send is running; the site uses
one QR library.
