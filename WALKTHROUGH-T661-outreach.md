# Walkthrough: People → Outreach and the co-op MCP tier (T-661)

**What's judged:** can a co-op member who isn't a site admin clean and claim warm leads on the site, and connect their
agent to the MCP with only that access? Look at the lead line (where they came from, status, who's calling), the
notes, and the tier box on the consent page.

**Run it** (fictional people only, nothing production):
```bash
node --experimental-strip-types apps/web/test/preview/people-server.mjs   # Supabase stand-in (PGlite, every migration) on :18795
cd apps/web && NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:18795 NEXT_PUBLIC_SUPABASE_ANON_KEY=preview \
  SUPABASE_SERVICE_ROLE_KEY=preview NEXT_PUBLIC_SITE_URL=http://127.0.0.1:18790 \
  node_modules/.bin/next dev -H 127.0.0.1 -p 18790
PLAYWRIGHT_DIR=<dir with node_modules/playwright> node scripts/staging/outreach-shots.mjs http://127.0.0.1:18790 walkthrough/t661
```
Signed in as Cy, a co-op member who isn't a site admin (`GET :18795/preview/session?as=coop`). Screens: `walkthrough/t661/`.

1. **The list** (`01-outreach.png`). *"Co-op members get a third People tab, Outreach: everyone who claimed a free day,
   bought a day pass, joined the list or applied, and isn't a member. One line each: where they came from, their
   status, and who's calling them."*
2. **Claim, note, status** (`02-claimed-noted.png`). *"Cy claims Sam to call, adds a note, and marks him Prime Boulder.
   Members' 'I'd like them here' notes show here too."*
3. **Filter and the agent panel** (`03-prime-and-agent.png`). *"Prime Boulder shows who to call first. Download CSV
   takes the same view to a spreadsheet. 'Enrich with your agent' gives the MCP address and a prompt to start from."*
4. **Connecting an agent** (`04-mcp-consent.png`). *"When Cy connects an agent, the consent page says exactly what it
   gets: the scoreboard and warm leads, notes and claims. No billing, door locks, member records or migrations."*

Not on screen: the MCP refusing every admin and ops tool to a co-op token, and every ops tool to a site admin's, is
checked in `apps/web/test/mcp-tiers.test.ts`; the script also checks that Cy can't open `/admin/members`.
