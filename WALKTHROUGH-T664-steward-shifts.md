# Walkthrough: Steward Shifts (T-664)

What's judged: the members' board at /portal/steward-shifts and the admin board at /admin/steward-shifts. Does it read
as a monthly commitment (not a bounty board), and does the admin page give enough to apply the month's credits by hand?

## Run it
```bash
# each in its own terminal, from the repo root
node --experimental-strip-types apps/web/test/preview/shifts-server.mjs   # Supabase stand-in (PGlite, every migration) on :18797
(cd apps/web && NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:18797 NEXT_PUBLIC_SUPABASE_ANON_KEY=preview \
  SUPABASE_SERVICE_ROLE_KEY=preview NEXT_PUBLIC_SITE_URL=http://127.0.0.1:18792 \
  node_modules/.bin/next dev -H 127.0.0.1 -p 18792)
PLAYWRIGHT_DIR=<dir with node_modules/playwright> node scripts/staging/shifts-shots.mjs http://127.0.0.1:18792 walkthrough/t664
```
Fictional people. The member is Ana (`GET :18797/preview/session`), the admin Robin (`?as=admin`). The four starter
shifts are seeded with sample credits ($25/$20/$15/$10, not decided amounts); Ben holds Supplies and checked in; Cy
asked for the greeter shift.

## Steps
1. **The board** (`walkthrough/t664/01-board-desktop.png`, `01-board-phone.png`). "Shifts" in the member menu. Each
   job, how often, the monthly credit, who holds it and places left.
   *"The jobs that keep the hub running. Hold one each month and it comes off your membership."*
2. **Taking one on** (`02-ask.png`, `03-asked.png`). Ana picks the kitchen reset, adds "Friday afternoons" and asks.
   *"An admin confirms before the credit starts."*
3. **The admin confirms** (`04-admin-waiting.png`). "Shifts" in the admin menu: two asks waiting, Ben's December
   check-in to verify, and Edit, Archive, New shift and Add starter shifts.
   *"Confirm, verify, done. Starter shifts come in at no credit for you to set."*
4. **The month's credits** (`05-admin-credits.png`). Per member: verified and total credit, and Download CSV.
   *"Nothing here touches a bill. You apply the month's credits by hand, from this list."*
5. **Checking in** (`06-checked-in.png`). Ana writes what she did this month; she can edit it until it's verified.
   *"Once a month, one line: what you did."*
