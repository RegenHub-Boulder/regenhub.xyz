# T-1514: greyscale contrast, the approved free-day arrival, PR #173 follow-ups

What's being judged: the approved guest's way back in, and whether lines and status marks still read in greyscale.

Run: `pnpm --filter web dev` with Supabase env pointed anywhere (signed-out pages need no data), then open the URLs
below. Screens: `walkthrough/t-1514/`, from that local dev build.

1. **From the approval email** — `/freeday?approved=1` (`01-freeday-from-approval-email.png`).
   "The approval email's button now lands here. One card: sign in with the email you asked with, and the door code is
   next. No request form to fill in again."
2. **Plain /freeday, signed out** — `/freeday` at phone width (`02-freeday-approved-line-390.png`).
   "Anyone already approved who comes in another way sees one line at the top: sign in to get your door code."
3. **Membership's next step** — `/membership` at phone width (`03-membership-next-step-390.png`).
   "The ladder is unchanged. The next step now sits under the intro: apply, or try a free day."
4. **Greyscale** — `05-admin-pieces-colour.png`, then `06-admin-pieces-greyscale.png`.
   "On a greyscale screen the four statuses differ by shape: diamond, triangle, dot, ring. The goal marker is an ink
   line edged in paper, so it shows on the green fill. The USDC plan picker is a light field now, not black on black."
5. **Portal** (not in the screenshots; Admin → View the portal as → "subsidized desk member").
   "A subsidized desk reads Subsidized with its review date, not $0 a month and Renews. A $50 day plan member is a
   Day plan member, not a Day Pass member."
