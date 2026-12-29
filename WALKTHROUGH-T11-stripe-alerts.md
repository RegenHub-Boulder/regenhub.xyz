# Walkthrough: Stripe alerts in the members' chat (T-11)

There is no page to open: these are Telegram messages. To see them made from signed Stripe events on a real Postgres
(Stripe, the locks and Telegram faked):
`cd apps/web && npx vitest run test/stripe-webhook.test.ts --reporter=verbose`

1. **A desk membership ends and the locks don't confirm.** Show the message:
   "⚠️ Action needed: Sam's Cold Desk subscription ended and they're on day-pass status now, but the locks didn't confirm
   clearing slot 12: their old code may still open the door. Clear slot 12 under Quarantined slots on /admin/access; if it
   isn't listed there, save them as Day Pass on their member page, which clears it."
   Say: "Before, the chat just said the membership ended. Now it says the door may still open, and which slot to clear."
2. **It ends cleanly.** "👋 Sam's Cold Desk subscription ended. Now on day-pass status. 🔒 Cleared PIN slot 12 on every
   lock." Say: "When every lock confirms, it says so."
3. **A desk moves to a day plan.** The same two endings. Say: "Same words, same steps."
4. **A name with symbols.** `sam_k` reads as typed. Say: "An underscore in a name used to lose the whole message."
