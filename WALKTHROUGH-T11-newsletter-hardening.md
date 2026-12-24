# T-11: newsletter, deliverability and cron hardening

No migration. Sample data only in the screenshots (`walkthrough/t11/`).

## What changed

- **Unsubscribe.** Opening the link shows a button and changes nothing, so mail scanners can't unsubscribe people. The
  button, or the mail app's own Unsubscribe (RFC 8058 headers), does it. Bad link 400, no signing key 503, failed write 500.
- **Who gets mail.** The newsletter, monthly pulse, nudges and Luma import leave out addresses that bounced or marked us
  as spam. Addresses are matched trimmed and lowercase.
- **Drafts.** Text and attributes are escaped. Only http, https and mailto links become links. `*` in a URL survives.
- **Sending on SES.** An unclear send goes to review at once. People waiting go before stuck rows. Suppressed rows cost
  no time. Retry says when a send was left alone.
- **Crons.** Admin digest, monthly pulse and nudges read past 1000 rows. A failed read is a 500 and sends nothing. The
  digest covers the Boulder day and goes once a day. A nudge the mail service refused goes again the next day.
- **Luma import** refuses links with logins or ports, asks over https, stops at 2 MB, and fetches 5 pages at a time.
- **Referral cookie** is signed with `REFERRAL_COOKIE_SECRET` when set. Older cookies still count.

## Steps

1. `01-unsubscribe-asks.png`: open an unsubscribe link from an email. "Opening the link no longer unsubscribes you. It asks."
2. `02-unsubscribed.png`: press Unsubscribe. "One press and it's done. Gmail's own unsubscribe button works too."
3. `03-luma-import.png`: Mail → Newsletter → Import Luma CSV. "Addresses that bounced are counted and left out."
4. `04-retry-all.png`: an issue with held sends, Retry all → Yes. "One is queued. The one that may still go through is left alone."
5. `05-after-send.png`: press Send. "Everyone waiting gets it, and the issue is marked sent."

Run it: build with `NEXT_PUBLIC_SITE_URL=http://127.0.0.1:18790 NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:18794
SUPABASE_SERVICE_ROLE_KEY=staging`, then `T482_PORT_BASE=18790 EMAIL_PROVIDER=outbox scripts/staging/luma-bridge-preview.sh`
with `--luma-bridge` changed to `--audit`. Mail lands on `/staging/outbox`. Sending an issue there also needs the stand-in
to return `newsletter_begin_run`'s rows bare, as PostgREST does (a small proxy did this for step 5).

## Deploy

Set `REFERRAL_COOKIE_SECRET` in Coolify (`openssl rand -hex 32`). Optional: unset, the service-role key signs as before.

## Deferred until PR #178 is merged

- `isSuppressed` should fail closed for bulk mail (`lib/emailSuppressions.ts`).
- `api/freeday/route.ts`: per-IP limit, sign-in code cooldown, disabled inviter, and resetting a reopened expired claim.
- A migration: `newsletter_retry` must clear a stale `run_token`; compare `lower(trim(email))` in SQL.
  Same migration: `newsletter_claim_recipient` should skip a `pending` row whose person unsubscribed after a first try.
  Today that row stays pending and the issue never closes.

## Checks

From `apps/web` (binaries run directly; see the report for why not `pnpm`):

| Command | Result |
|---|---|
| `tsc --noEmit` | exit 0 |
| `eslint` | 0 errors, 9 warnings (unused names in tests) |
| `vitest run` | 180 files passed, 2 skipped; 2504 tests passed, 11 skipped (before: 171 and 2380) |
| `next build` | exit 0 |
| New tests on the old source | 108 of 223 fail, plus the 5 Boulder-day cases once sharpened |
| `git diff --name-only origin/main...HEAD` | no migrations, none of the off-limits files |
| `git merge-tree` with #177 and #178 | no conflicts |
