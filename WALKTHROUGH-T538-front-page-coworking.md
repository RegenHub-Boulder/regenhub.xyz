# Walkthrough: the home page leads with coworking (T-538)

**What's judged:** does the first screen, on a phone and a laptop, say "coworking space in downtown Boulder" and put
"Try a free day" as the strongest button? Look at the heading, the black button, and the new "Work here" block.

**Run it:** the staging preview (sample data, no production):
`T482_STATE=$TMPDIR/k0-t482 T482_BUILD=~/.cache/t482 T482_PORT_BASE=19380 scripts/staging/preview.sh`
(after a build with `NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:19384`), then
`PLAYWRIGHT_DIR=<playwright dir> node scripts/staging/home-coworking-shots.mjs http://127.0.0.1:19380 after`.
Screens are in `walkthrough/home-coworking/`.

1. **Before, on a phone** (`before-390-top.png`). "A co-op of builders in Boulder"; the black button is "Come to a
   Tuesday". *"Michael's point: nothing up here says you can come and work."*
2. **After, on a phone** (`after-390-top.png`). "Coworking in downtown Boulder", one line on a day here and the nights,
   and "Try a free day" in black, "See what's on" beside it. *"Within the first screen: what it is, and a free day."*
3. **After, on a laptop** (`after-1280-top.png`). The same, with the next nights just below. *"The nights stay right
   under it: the community around the space."*
4. **Work here** (`after-1280-full.png`, `after-390-full.png`). Where, hours, what's in the space, the plans in one
   line with the link. *"Hours and the room, in the words the portal already uses; prices from the plans file."*
5. **Signed in as a member** (`after-390-member-top.png`). The main button becomes "Open your portal". Signed in but
   not a member, it's "Join the hub" (to /membership). *"The button follows who's looking."*
