# Who's in the hub (T-663)

What's judged: the check-in strip on `/portal`, the hub wall `/wall`, the profile nudge, and `/llms.txt`. Fictional
people only.

## Run it
```bash
PREVIEW_SUPABASE_PORT=18895 node apps/web/test/preview/presence-server.mjs   # Supabase stand-in (PGlite, every migration, 080 too)
cd apps/web && NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:18895 NEXT_PUBLIC_SUPABASE_ANON_KEY=preview \
  SUPABASE_SERVICE_ROLE_KEY=preview NEXT_PUBLIC_SITE_URL=http://127.0.0.1:18890 HUB_WALL_TOKEN=preview-wall-token \
  node_modules/.bin/next dev -H 127.0.0.1 -p 18890
PLAYWRIGHT_DIR=<dir with node_modules/playwright> PREVIEW_SUPABASE=http://127.0.0.1:18895 \
  node scripts/staging/presence-shots.mjs http://127.0.0.1:18890 walkthrough/t663
```
The member is Ana (`GET :18895/preview/session`). Robin and Mira checked in; Ben opted in to the wall and unlocked the
door; Cy unlocked the door but didn't opt in, so he never shows.

1. **The portal** (`walkthrough/t663/01-portal.png`). *"Under your door code there's now In the hub today: who's in and
   what they're working on. Ben isn't listed by the directory, so he shows as Ben S. Further down, one line asks Ana to
   finish her profile: photo, bio, what she's working on."*
2. **Checking in** (`02-checked-in.png`). *"Ana types what she's on today and taps I'm here. She's on the list at once,
   and can check out the same way. The box at the foot puts her on the wall whenever she unlocks the door, without
   checking in. It's off until she turns it on."*
3. **The wall** (`03-wall.png`). *"This is the screen in the hub. Who's in, what they're building, and for anyone
   walking in, a QR code for a free day. It re-reads once a minute."*
4. **Not for the internet** (`04-wall-signed-out.png`). *"Without the screen's token, a signed-out visitor is sent to
   sign in. A member who's signed in sees it too."*
5. **For AI assistants** (`05-llms.txt`). *"regenhub.xyz/llms.txt tells ChatGPT and the rest what RegenHub is, where,
   when and what it costs, every price straight from our plans. The home and membership pages carry the same facts as
   structured data, with a sitemap and robots file."*
