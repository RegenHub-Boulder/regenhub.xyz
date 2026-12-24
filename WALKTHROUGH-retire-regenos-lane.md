# Retire the old regenOS login lane (A-02, A-03, A-06)

Aaron, 2026-12-23: "Retire legacy regenos login lane". It was off in production; nothing linked to it.

## See it

`pnpm --filter web build && pnpm --filter web start`, then:

1. **`/admin/members` → More ⋯** Show the menu: only "Stale auth links". *"The Sync claims button is gone. It only ever returned an error."*
2. **`/login`** It lands on `/auth/login`. *"The short address still works, and there is one way to sign in."*
3. **`/portal/events`** It lands on `/admin/events`. *"Old event links still go to the stewards' page; the old copy of it is gone."*

No screenshots: the only visible change is one menu item removed.

## Deleted

- **Routes:** `/oauth/callback`, `/oauth-client-metadata.json`, `/xrpc/*`, `/api/auth/regenos/{session,link}`,
  `/api/admin/membership-sync{,/preview}`, `/portal/events/old`, and the `/login` page (now a redirect in `next.config.ts`).
- **Components:** `components/portal/legacy/*`, `RegenosLoginPanel`, `OAuthSignInButton`, `MagicLinkWizard`,
  `OAuthCallback`, `MembershipSyncButton`; also `LinkRegenOSCard` and `ImportLumaCard`, which only this lane used.
- **`lib/regenos/`:** `auth`, `oauth`, `signupWizard`, `writeDid`, `membershipRole`, and `fetchCollectiveEventsForManagement` in `events.ts`.
- **Flags:** `REGENOS_LOGIN_ENABLED`, `REGENOS_OAUTH_JWKS_URI`, `isRegenosLoginEnabled`, `isStewardEventsEnabled`.
- The lane's own tests.

With `TECHNE_SIGNIN_ENABLED` off, `/portal/events` is now a 404 (it was the old page). Production has the flag on.

## Kept in `lib/regenos/`

| File | Who uses it |
|---|---|
| `config.ts` | events pages, `/admin/events`, `llms.txt`, `lib/techne/{config,query,profile}` |
| `events.ts` | home page, `/events`, scoreboard, night follow-ups, "Who we'd like here" |
| `eventForm.ts` | the stewards' event form, series nights, Luma import and check |
| `syntheticEmail.ts` | `api/membership/subscribe`, `api/portal/application`, `/apply`, `/membership`, `/portal` |

`/api/portal/events/revalidate` stays, now on the Techne flag alone, but nothing calls it any more.
The database is untouched (`members.did` is live; `regenos_synced_role` / `regenos_synced_at` have no writer now).

## Checks

- `git diff --shortstat origin/main...HEAD -- . ':!WALKTHROUGH-retire-regenos-lane.md'`: 63 files changed, 107 insertions(+), 5657 deletions(-).
- `pnpm --filter web exec tsc --noEmit`: exit 0. `pnpm --filter web lint`: 0 errors. `pnpm --filter web build`: exit 0.
- `pnpm --filter web test`: 162 files, 2,262 tests passed, 2 files and 11 tests skipped.
- The built server, with `REGENOS_LOGIN_ENABLED=true` still set: every deleted route answers 404; `/login` → `/auth/login`;
  `/portal/events` → `/admin/events`; `/techne/jwks.json`, `/techne/client-metadata.json` and the MCP discovery page answer 200;
  `/oauth/authorize` asks for sign-in; `/oauth/token` (empty body) 400; `/mcp` (no token) 401.
- New tests seen red with the code broken: the `/login` redirect, and the 404s with the Techne door off.
