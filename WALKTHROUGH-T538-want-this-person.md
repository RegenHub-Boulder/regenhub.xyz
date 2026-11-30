# Walkthrough: "I'd like them here" (T-538)

**What's judged:** can a member quickly see who's shown interest, mark the people they'd like at the hub, and see
when enough of us agree? Look at what a member sees about each person (name, how they found us, what they work on;
never an address) and at the "Reach out" list on the page and on the admin home.

**Run it** (fictional people only, nothing production):
```bash
node apps/web/test/preview/people-server.mjs          # Supabase stand-in (PGlite, every migration) on :18795
cd apps/web && NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:18795 NEXT_PUBLIC_SUPABASE_ANON_KEY=preview \
  SUPABASE_SERVICE_ROLE_KEY=preview NEXT_PUBLIC_SITE_URL=http://127.0.0.1:18790 \
  node_modules/.bin/next dev -H 127.0.0.1 -p 18790
PLAYWRIGHT_DIR=<dir with node_modules/playwright> node scripts/staging/people-shots.mjs http://127.0.0.1:18790 walkthrough/t538
```
The member is Ana (`GET :18795/preview/session`), the admin Robin (`?as=admin`). Screens: `walkthrough/t538/`.

1. **The list** (`01-people-desktop.png`, `01-people-phone.png`). *"Members get a page called Who we'd like here: everyone who's had a
   free day, come to a night or joined the list, and isn't a member yet. One line each: how they found us, and what
   they said they work on."*
2. **Mark someone** (`02-mark-with-note.png`). *"'I'd like them here', with an optional note: where you met, what
   they're building. Other members see your name and note."*
3. **Reach out** (`03-reach-out-desktop.png`). *"Ben had already marked Sam. Ana's mark makes two, so Sam moves to
   Reach out, and the members' chat gets one message with both names and a link. Never an email or phone."*
4. **Marked by me** (`04-marked-by-me.png`). *"A filter for free days, nights, or the people you marked. You can
   take a mark back."*
5. **Admin home** (`05-admin-today-desktop.png`, `05-admin-today-phone.png`). *"Admins see the same Reach out list
   on Today, with full names and notes, so someone picks it up."*

The chat post isn't in the screens (no bot token in the preview); its exact text is checked in
`apps/web/test/member-marks.test.ts`: "🌱 2 members would like Rae Moss here: Ana Sample and Cy S. / Could someone
reach out personally? <link>".
