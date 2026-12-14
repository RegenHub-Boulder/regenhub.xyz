# Walkthrough: named bounces and newsletter recovery (T-660)

**What's judged:** can staff see *who* a bounce or spam report is, and finish a newsletter whose sends the mail
service didn't confirm, without sending anyone a second copy by accident? Look at the names and badges under
"Bounces and spam reports" and "Not mailed", and at the "Delivery needs review" panel in the newsletter studio.

**Run it** (fictional mail only, nothing production):
```bash
node --experimental-strip-types apps/web/test/preview/mail-server.mjs   # Supabase stand-in (PGlite, every migration) on :18796
cd apps/web && NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:18796 NEXT_PUBLIC_SUPABASE_ANON_KEY=preview \
  SUPABASE_SERVICE_ROLE_KEY=preview NEXT_PUBLIC_SITE_URL=http://127.0.0.1:18791 EMAIL_PROVIDER=outbox \
  node_modules/.bin/next dev -H 127.0.0.1 -p 18791
PLAYWRIGHT_DIR=<dir with node_modules/playwright> node scripts/staging/mail-recovery-shots.mjs http://127.0.0.1:18791 walkthrough/t660
```
Screens: `walkthrough/t660/`. (The screenshots' font drops the dot in "example.test"; the page has it.)

1. **Named bounces** (`01-named-bounces-desktop.png`, `01-named-bounces-phone.png`). *"Bounces and spam reports now
   say who: Maya Reyes, a member, bounced permanently; Sam Ortiz, on the stay-in-touch list, marked us as spam."*
   Members link to their admin page.
2. **Not mailed** (same screen, lower). *"The held-back addresses carry the same names: Fran Lee from a free day, and
   one address we don't know."*
3. **Delivery needs review** (`02-needs-review-panel.png`). *"An issue whose sends weren't confirmed shows them here,
   with the mail service's reason. A send that started and may still arrive can only be skipped."*
4. **Retry asks first** (`03-retry-confirm.png`). *"Retry asks again, because it can mean a second copy."*
5. **Skip** (`04-after-skip.png`, `05-needs-review-phone.png`). *"Skip marks one done without sending. When nothing
   is left, the issue is marked sent."*
