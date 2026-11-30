# Walkthrough: two goals and what it takes (T-538)

**How to run it:** the staging preview with sample rows, then sign in as the sample steward.

```bash
T482_SCOREBOARD=1 T497_LEAKS=1 scripts/staging/preview.sh
PLAYWRIGHT_DIR=<dir with node_modules/playwright> node scripts/staging/goals-shots.mjs http://127.0.0.1:18640 walkthrough/t538
```

All numbers below come from fictional staging rows, not production.

1. **Two goals on one card** (`walkthrough/t538/01-two-goals-1280.png`, `04-two-goals-390.png`)
   Show: the revenue card on /admin/scoreboard, with today's revenue against two bars.
   Say: "Revenue now has two goals: $2,750 for rent, a cleaner and snacks, and a long-term $5,000 that also pays a steward. Each bar shows today against its goal."

2. **What it takes** (`02-what-it-takes-1280.png`, `05-what-it-takes-390.png`)
   Show: the sentence with our numbers in it, and the small type under it saying where each number comes from.
   Say: "These are our own numbers: what we lose each month, how many free days turn into visits and then members, and what a new member pays."

3. **The answer in plain sentences**
   Show: the Short term and Long term paragraphs, and last month's free days under them.
   Say: "To hold $5,000 we need about one or two new members a month, which means about nine free days a month. In October we approved eight."

4. **Try another number** (`03-churn-10-1280.png`)
   Show: change "We lose" to 10%; the sentences change; "Back to our numbers" restores them.
   Say: "Change any number to see what happens. Nothing is saved."

**What's being judged:** whether the two goals read clearly, and whether the sentences answer Michael's question: how
many people we need at the top of the funnel. No steward pay figure appears anywhere, only the one $5,000 total.
