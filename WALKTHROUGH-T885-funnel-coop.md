# T-885 walkthrough: one referral link, the co-op strip, event pages

Video: `walkthrough/t-885/walkthrough.mp4` (narrated). Screenshots: `walkthrough/t-885/01…05-*.png`, from the local
stand-in (`T482_AUDIT=1 scripts/staging/preview.sh`), no production data.

What to judge: is a friend through a member's link credited to them (and reviewed, not let straight in), and does a
co-op member find their work without the menu?

1. **/portal as a co-op member** (`01-portal-coop-strip-desktop.png`, `02-portal-coop-strip-phone.png`).
   "Co-op this week": Co-op Today, Warm Leads, Referrals, Steward Shifts, one tap each, on the phone too.
   "Invite a friend" now hands out the same `/r/<code>` link as Referrals, and says what it earns.
2. **A friend follows `/r/<code>`** (`03-freeday-via-r-code.png`, taken before the S-02 fix: it still shows
   "Invited by" with the questions hidden). /freeday now says "Referred by Ana", asks the two questions, and the
   request waits for one tap in the members' chat: a first-name link mustn't hand out door codes. The referral is
   recorded for Ana. Old `/freeday?ref=` links of a co-op member still pre-approve and now count as referrals too.
3. **An event with a Luma link** (`04-event-detail-luma-primary.png`). "Register on Luma" is the main button; the
   Techne RSVP sits under it as "Also on Techne", with no "No RSVPs yet". At the foot: "New to RegenHub? Try a
   free day or join from $30/mo."
4. **/events** (`05-events-hosting-callout.png`). "Want to host an event or salon at RegenHub?" with
   hello@regenhub.xyz, then Try a Free Day / Membership.
5. Not on screen: `/free-day` and `/portal/shifts` redirect; `/wall` shows "Check in / Portal →" to a signed-in
   member; event pages carry schema.org Event data; `/llms.txt` lists the next 30 days of events.
