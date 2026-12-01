# Walkthrough: site visits on the scoreboard (T-497)

What's judged: whether the visit numbers sit where the family meeting reads the funnel, and whether they read plainly.

## Run it
```bash
pnpm --filter @regenhub/shared build
cd apps/web && NEXT_PUBLIC_SITE_URL=http://127.0.0.1:18790 NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:18794 \
  SUPABASE_SERVICE_ROLE_KEY=staging pnpm build && cd ../..
T482_PORT_BASE=18790 T482_SCOREBOARD=1 T497_LEAKS=1 T497_SITE=1 scripts/staging/preview.sh
PLAYWRIGHT_DIR=<dir with node_modules/playwright> node scripts/staging/site-visits-shots.mjs http://127.0.0.1:18790
```
Visit numbers come from a Cloudflare stand-in (`cloudflare-standin.mjs`) with made-up days; the members are the
scoreboard's sample rows. Sign in as "RegenHub steward (sample)".

## Steps
1. **Site visits** (`walkthrough/site-visits/01-site-visits.png`). Open /admin/scoreboard; the new section sits just
   above "What it takes". *"Site visits now come straight from Cloudflare: the last eight weeks, and this month
   against last month."*
2. **The way in** (`02-what-it-takes-funnel.png`). Under the goal sentences. *"Last month, fourteen hundred visits
   turned into five free days and three new members. That's the funnel the goals depend on."*
3. **Month by month** (`03-month-table-site.png`). The Site column used to say "not tracked yet". *"The month table
   and its CSV carry the same visits for this month and last."*
4. **When Cloudflare can't be read** the section says "Couldn't read visits from Cloudflare." and the rest of the page
   stands; with no token set the section isn't there at all. *"If Cloudflare is down, nothing else breaks."*
