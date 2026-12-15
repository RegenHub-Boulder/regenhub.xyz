# T-781: Luma links on Manage Events, and no more 429 lockout

Run: build with staging values, then the harness (local stand-ins only, no production data, no live Techne):

```bash
NEXT_PUBLIC_SITE_URL=http://127.0.0.1:18870 NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:18874 \
  SUPABASE_SERVICE_ROLE_KEY=staging pnpm --filter web build
node scripts/staging/t-781-shots.mjs
```

1. **/admin/events, no red banner** (`01-admin-events-luma-import.png`, bottom half). "The page now reads every
   night's RSVPs in one query and reads settings one batch at a time, so Techne stops answering 429 and Edit and
   Remove stay on."
2. **Import from Luma** (`01`, top). "Next to New event there's Import from Luma. Paste any Luma link, like
   Sodality's event that isn't on our Luma calendar, and press Fetch."
3. **The prefilled form** (`01`, middle). "One event fills the New event form: name, times, description, and the
   address cleaned up to RegenHub, 1515 Walnut St, Suite 200. The Luma link goes in as Register on Luma. Glance and
   press Create event."
4. **On a phone** (`02-admin-events-phone.png`). "Same steps on a phone."
5. **The event page** (`03-event-detail-luma-link.png`). "The posted night shows a Register on Luma button, opening
   Luma in a new tab, beside our own RSVP."
