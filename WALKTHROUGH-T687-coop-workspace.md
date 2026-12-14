# Walkthrough: the co-op workspace (T-687)

What's judged: can a co-op member who isn't a site admin work Today and the Scoreboard without hitting staff pages,
and does "Not relevant" keep the reason with who said it?

## Run it

Stand-in Supabase on the real schema plus this build (no production anything); the header of
`scripts/staging/coop-workspace-shots.mjs` has the three commands. Then
`PLAYWRIGHT_DIR=<dir> node scripts/staging/coop-workspace-shots.mjs walkthrough/t687` drives it and prints VERIFY PASS.

## Steps

1. **Portal nav** (`walkthrough/t687/01-coop-portal-nav.png`). "Mira is a co-op member. Her highlighted link now says
   Co-op, and opens Today."
2. **Today as Mira** (`02-coop-today.png`). "She sees Today, Scoreboard and People. Waiting on you lists only
   applications and free days. Actions have no staff links or one-click reminders."
3. **Not relevant** (`03-coop-not-relevant-form.png`). "Not relevant asks why. Save stays off until there's a reason."
4. **Dismissed** (`04-coop-dismissed.png`, `06-admin-dismissed.png`). "It leaves the list. Under dismissed: the
   reason, her name and the date. The admin sees the same, and can bring it back."
5. **Scoreboard as Mira** (`05-coop-scoreboard.png`). "Same numbers, both CSVs download. Follow-ups show names
   only, no emails. Billing, Door, Mail and the rest send her back to Today."
