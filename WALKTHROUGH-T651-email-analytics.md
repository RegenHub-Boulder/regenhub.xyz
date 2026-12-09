# Walkthrough: email analytics on /admin/mail (T-651)

**What's judged:** can staff see, in one place, what happened to the mail we sent (delivered, opened, clicked,
bounced), and spot and handle a dead or complaining address? Look at the six numbers at the top, the per-issue table,
and "Not mailed" with its "Mail again" button.

**Run it** (fictional mail only, nothing production):
```bash
node --experimental-strip-types apps/web/test/preview/mail-server.mjs   # Supabase stand-in (PGlite, every migration) on :18796
cd apps/web && NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:18796 NEXT_PUBLIC_SUPABASE_ANON_KEY=preview \
  SUPABASE_SERVICE_ROLE_KEY=preview NEXT_PUBLIC_SITE_URL=http://127.0.0.1:18791 \
  node_modules/.bin/next dev -H 127.0.0.1 -p 18791
PLAYWRIGHT_DIR=<dir with node_modules/playwright> node scripts/staging/mail-analytics-shots.mjs http://127.0.0.1:18791 walkthrough/t651
```
The admin is Robin (`GET :18796/preview/session`). Screens: `walkthrough/t651/`.

1. **The tab** (`01-analytics-desktop.png`, `01-analytics-phone.png`). *"Mail has a third tab, Analytics: the last 30
   days. Sent comes from our own records; delivered, opened and clicked come from Amazon SES."*
2. **By kind and by issue** (`02-issues.png`). *"The same numbers per kind of mail, and per newsletter issue. December's
   issue: 60 sent, 59 delivered, 28 opened, one bounce and one spam report."*
3. **Bounces and spam reports.** *"A hard bounce or a spam report stops bulk mail to that address on its own. Sign-in
   links, receipts and billing still go."*
4. **Mail again** (`03-mail-again-confirm.png`, `04-after-mail-again.png`). *"If someone fixed their mailbox, Mail
   again takes them off the list, after a confirm. It's logged."*

How the events arrive (SNS → `/api/webhooks/ses-sns`, signature checked) is covered by `apps/web/test/ses-events.test.ts`,
not the screens: the preview seeds the events table directly.
