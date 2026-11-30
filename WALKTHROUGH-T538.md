# T-538 walkthrough: Studio Night is the 4th Techne Tuesday; Wi-Fi for people approved or here

What is judged: the Techne Tuesdays line names four nights, Studio Night the 4th and members only; and the guest Wi-Fi
shows only where someone approved or already here looks (emails, the member portal), never on a public page.

Run: `pnpm --filter web build` against the stand-ins, then
`T482_STATE=$TMPDIR/t538 T482_PORT_BASE=18960 T482_AUDIT=1 GUEST_WIFI_NAME=test-net GUEST_WIFI_PASSWORD=test-pass scripts/staging/preview.sh`
(sample data, fake Wi-Fi values). Screens in `walkthrough/t538/`.

1. `/events` (`events-top-1280.png`, `events-390.png`): "The first three Techne Tuesdays and Happy Hour are open to
   everyone. The fourth Tuesday, Studio Night, and the Friday demos are for members." Under Community nights, one line:
   "Techne Tuesdays: … Civic Tech Night on the 3rd, Studio Night on the 4th (members only)."
2. Home (`home-1280.png`, `home-390.png`): the coworking hero from #154 is unchanged. Under Coming up, the same Techne
   Tuesdays line now shows below the posted nights too; the share line says "the first three Techne Tuesdays are open
   to everyone".
3. Portal, signed in as a desk member (`portal-wifi-390.png`): Hub Essentials, opened, has Wi-Fi with the network and
   password. They come from the env, not the code: the repo is public.
4. Not shown on screen: the free-day approval email and the 7 AM email carry the Wi-Fi under "When you arrive"; the
   welcome and day-pass receipt emails carry one line. Signed out, `/`, `/events`, `/membership`, `/freeday` and
   `/portal` never contain it (checked in the shots script and `test/guest-wifi.test.ts`).
