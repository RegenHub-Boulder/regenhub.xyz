# Walkthrough: referrals, one level (T-662)

**What's judged:** can a member share their link, see who came in through it, tick off their DRI onboarding steps,
keep their five warm invites, and see the coopetition board without seeing anyone else's people? And can an admin read
who earns what (20% × 12 months) and record a referral by hand? Look at the leaderboard (counts only) and the admin
"Credit by referrer" table.

**Run it** (fictional people only, nothing production):
```bash
cd apps/web && node --experimental-strip-types test/preview/referrals-server.mjs   # Supabase stand-in on :18795
NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:18795 NEXT_PUBLIC_SUPABASE_ANON_KEY=preview SUPABASE_SERVICE_ROLE_KEY=preview \
  NEXT_PUBLIC_SITE_URL=http://127.0.0.1:18790 node_modules/.bin/next dev -H 127.0.0.1 -p 18790
PLAYWRIGHT_DIR=<dir with node_modules/playwright> node scripts/staging/referrals-shots.mjs http://127.0.0.1:18790 walkthrough/t662
```
The member is Ana, the admin Robin. Screens: `walkthrough/t662/`.

1. **Your link** (`01-referrals-desktop.png`, `01-referrals-phone.png`). *"Every member gets a link, made from their
   first name, and a QR code for it. One link offers a free day, the other goes to joining."*
2. **People you brought** (`02-dri-checklist.png`). *"Whoever comes in through your link shows here, with where they
   are and the credit: Sam pays $100 a month, so Ana earns $20; 2 of 12 months credited so far. You're their guide: five ticks, from
   welcomed to their first event."*
3. **Five warm invites** (`03-warm-invites.png`). *"A private list of the friends you're inviting during the drive.
   Only you see it."*
4. **Leaderboard** (`04-leaderboard.png`). *"Ranked by members brought, then who came in. Names and counts only,
   never who they brought."*
5. **Admin ledger** (`05-admin-ledger.png`). *"Admins see every referral with the credit per referrer, a CSV, and a
   form for someone brought in person. Nothing touches Stripe: credits are applied by hand."*

The link, end to end (the shots script runs it): `/r/ana?to=https://evil.example` lands on `/freeday` with the
`rh_ref` cookie set; a free-day request from that browser records Nia Newcomer as Ana's, clears the cookie, and Nia
shows on Ana's page.
