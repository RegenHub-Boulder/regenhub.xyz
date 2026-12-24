# Security and billing fixes, and public plans

Closes findings from the T-1506 audit and adds `GET /api/plans`. No migration.

## What changed

| Item | Result | Where | Tests |
|---|---|---|---|
| S-05 MCP sign-in | Fixed | `lib/mcp/oauth.ts`, `lib/mcp/redirectUris.ts`, `app/oauth/authorize`, `app/oauth/register` | `test/mcp-oauth-hardening.test.ts` |
| S-03 free day by waiting on the list | Fixed: the list no longer counts; a night or an invite still does | `lib/freeDayRule.ts` | `test/public-forms.test.ts`, `test/joining.test.ts` |
| S-04 public forms | Fixed: length caps; 30 free-day and 60 list posts an hour per IP | `api/freeday`, `api/interest`, `lib/publicForm.ts`, `lib/techne/guard.ts` | `test/public-forms.test.ts` |
| B-04 double subscribe | Fixed: a failed check refuses; several live rows refuse | `api/membership/subscribe` | `test/stripe-webhook.test.ts` |
| B-05 card beside a subsidy | Fixed: both recorded, the subsidized desk holds, the chat is told once; an alert Telegram didn't take is sent again by the billing cron | `lib/stripeSubscriptionSync.ts`, `lib/membershipLifecycle.ts`, `lib/membershipAdjust.ts` | `test/stripe-webhook.test.ts` |
| A-44 / S-16 redelivery | Fixed: one delivery at a time; a dead one is taken over after 5 minutes | `api/webhooks/stripe` | `test/stripe-webhook.test.ts` |
| A-35 webhook tests | Added, on real Postgres with real Stripe signatures | | `test/stripe-webhook.test.ts` (19) |
| A-01 staff pages | Fixed: both check the caller themselves | `admin/(staff)/referrals`, `admin/(staff)/steward-shifts` | `api/admin/adminGuard.test.ts` (every staff page that uses the service role) |
| S-09 cron secret | Already fixed on main; its stale test exemption is gone and the route is covered | | `api/secretRoutes.test.ts` |
| A-14 bot email | Fixed: 30 s timeout; the web's suppression rule, shared | `apps/bot/src/email.ts`, `packages/shared/src/emailSuppressions.ts` | `apps/bot/src/email.test.ts` |
| `GET /api/plans` | Added | `api/plans`, `lib/publicPlans.ts`, `docs/PLANS-API.md` | `api/plans/route.test.ts` |

## After the Codex review (round 1)

| Finding | Now |
|---|---|
| N1 a refresh could outlive the connection it belonged to | The new pair is saved first and handed out only if the old token can still be retired; ending a connection sweeps twice; revoking a refresh token ends its connection |
| N2 two uses in the grace minute gave two lasting tokens | Both get the same successor, so the second holder is caught |
| N3 `*` in an email is a wildcard | One helper, `whereEmail`, for every email lookup |
| N4 a failed Telegram post silenced the alert | It stays pending until Telegram takes it |
| N5 two events at once could alert twice | The audit row is written first; one event wins it |
| N6 signed out, the answer named a subsidized member | Only the signed-in member hears it |

## Run it

From `apps/web`, against a throwaway database with fictional people:

```bash
export NEXT_PUBLIC_SITE_URL=http://127.0.0.1:18990 NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:18995 NEXT_PUBLIC_SUPABASE_ANON_KEY=preview SUPABASE_SERVICE_ROLE_KEY=staging
npx next build
PREVIEW_SUPABASE_PORT=18995 node --experimental-strip-types test/preview/people-server.mjs &
npx next start -H 127.0.0.1 -p 18990
```

`http://127.0.0.1:18995/preview/session?as=admin` gives the sign-in cookie for Robin, a site admin.

## Steps

1. **An unknown website asks for access** (`01-consent-website.png`). "This used to show only the name a client gave
   itself. Now the first thing you see is where your access goes, and a warning when that's a website."
2. **Your own tool** (`02-consent-this-device.png`). "Claude Code on your laptop says so: an app on this device."
3. **The prices, for other sites**: open `/api/plans`. "techne.community can read our plans from here, so the numbers
   are typed once."

`03-consent-greyscale.png` is step 1 in greyscale. Pictures are in `walkthrough/security-billing-plans/`.

## Follow-ups

- Give `paid_beside_subsidy` and `paid_beside_subsidy_pending` words in `MemberActivityTimeline.tsx` (on PR #176's file list; it shows the raw names).
- Today should list anyone who pays while subsidized. It needs `lib/adminQueue.ts`, off limits here while PR #175 was open (merged since).
- After 2027-02-01, drop `NO_EXPIRY_TOKENS_END` from `lib/mcp/oauth.ts`.
