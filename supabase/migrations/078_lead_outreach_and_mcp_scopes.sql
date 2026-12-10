-- Migration 078: warm-lead outreach and the co-op MCP tier (T-661; RegenHub family meeting, 12-09).
--
-- Co-op members clean, annotate, claim and call warm leads (people who claimed a free day, bought a day pass, joined
-- the stay-in-touch list or applied, and aren't members): People → Outreach on the site, and the MCP tools
-- list_warm_leads / annotate_lead / claim_lead / export_leads_csv for their agents (lib/leadOutreach.ts is the one data
-- layer). A lead is its email (lowercased, trimmed): one row here per person we've said something about.
--
-- The MCP gains tiers: a token records the tier its consent granted (coop | admin | ops). A token's tier is never more
-- than the member's live tier, re-read on every request (lib/mcp/oauth.ts). Tokens and codes minted before 078 have
-- tier null and get the member's live tier, as before.
--
-- Server-only: RLS on, no policies, nothing granted to anon or authenticated (as 075/077). Additive; the code works
-- before this runs (the Outreach tab and the lead tools say "once migration 078 runs"; tokens skip the tier column).
-- Reverse: drop function claim_lead_outreach, annotate_lead_outreach; drop table lead_outreach_notes, lead_outreach;
--          alter table mcp_oauth_codes drop column tier; alter table mcp_oauth_tokens drop column tier;
set local lock_timeout = '5s';

create table if not exists lead_outreach (
  email                 text primary key check (email = lower(trim(email)) and email <> ''),
  status                text not null default 'new'
                        check (status in ('new', 'prime_boulder', 'contacted', 'not_in_boulder', 'not_a_fit', 'converted')),
  -- "Boulder", "Lives in Denver now"
  location_note         text check (location_note is null or char_length(location_note) <= 200),
  claimed_by_member_id  integer references members(id) on delete set null,
  claimed_at            timestamptz,
  last_contacted_at     timestamptz,
  next_followup_at      timestamptz,
  updated_by_member_id  integer references members(id) on delete set null,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  check ((claimed_by_member_id is null) = (claimed_at is null))
);
create index if not exists lead_outreach_claimed_idx on lead_outreach (claimed_by_member_id) where claimed_by_member_id is not null;
alter table lead_outreach enable row level security;
revoke all on lead_outreach from public, anon, authenticated;

create table if not exists lead_outreach_notes (
  id                bigserial primary key,
  lead_email        text not null references lead_outreach(email) on delete cascade,
  author_member_id  integer references members(id) on delete set null,
  -- "met at Boulder Blockchain", "works in AI", "moved to Denver"
  note              text not null check (char_length(trim(note)) between 1 and 1000),
  created_at        timestamptz not null default now()
);
create index if not exists lead_outreach_notes_lead_idx on lead_outreach_notes (lead_email, created_at);
alter table lead_outreach_notes enable row level security;
revoke all on lead_outreach_notes from public, anon, authenticated;

-- Change a lead and/or add a note, as one member, in one transaction. A null argument leaves that field alone;
-- p_clear_location / p_clear_followup clear them. The lead row is made on first touch.
create or replace function annotate_lead_outreach(
  p_email text, p_member_id integer, p_status text, p_location_note text, p_clear_location boolean,
  p_next_followup_at timestamptz, p_clear_followup boolean, p_note text
) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_email text := lower(trim(p_email));
begin
  insert into lead_outreach (email, updated_by_member_id) values (v_email, p_member_id)
    on conflict (email) do nothing;
  update lead_outreach set
    status = coalesce(p_status, status),
    last_contacted_at = case when p_status = 'contacted' then now() else last_contacted_at end,
    location_note = case when p_clear_location then null else coalesce(nullif(trim(p_location_note), ''), location_note) end,
    next_followup_at = case when p_clear_followup then null else coalesce(p_next_followup_at, next_followup_at) end,
    updated_by_member_id = p_member_id,
    updated_at = now()
  where email = v_email;
  if nullif(trim(coalesce(p_note, '')), '') is not null then
    insert into lead_outreach_notes (lead_email, author_member_id, note) values (v_email, p_member_id, trim(p_note));
  end if;
end $$;

-- Claim a lead to call ('claim'), let it go ('unclaim'), or say it was contacted ('contacted'). A lead claimed by
-- someone else stays theirs: nobody claims over it, and only p_override (a site admin) lets it go. Returns who holds it after, as
-- (claimed_by_member_id, ok): ok is false when someone else holds it and nothing changed.
create or replace function claim_lead_outreach(p_email text, p_member_id integer, p_action text, p_override boolean)
returns table (claimed_by integer, ok boolean)
language plpgsql security definer set search_path = public as $$
declare
  v_email text := lower(trim(p_email));
  v_holder integer;
begin
  if p_action not in ('claim', 'unclaim', 'contacted') then raise exception 'unknown action %', p_action; end if;
  insert into lead_outreach (email, updated_by_member_id) values (v_email, p_member_id)
    on conflict (email) do nothing;
  select claimed_by_member_id into v_holder from lead_outreach where email = v_email for update;
  if v_holder is not null and v_holder <> p_member_id
     and (p_action = 'claim' or (p_action = 'unclaim' and not coalesce(p_override, false))) then
    return query select v_holder, false;
    return;
  end if;
  if p_action = 'claim' then
    update lead_outreach set claimed_by_member_id = p_member_id, claimed_at = now(),
      updated_by_member_id = p_member_id, updated_at = now() where email = v_email;
    return query select p_member_id, true;
  elsif p_action = 'unclaim' then
    update lead_outreach set claimed_by_member_id = null, claimed_at = null,
      updated_by_member_id = p_member_id, updated_at = now() where email = v_email;
    return query select null::integer, true;
  else
    -- Contacted: whoever called it holds it now if nobody did.
    update lead_outreach set status = 'contacted', last_contacted_at = now(),
      claimed_by_member_id = coalesce(claimed_by_member_id, p_member_id),
      claimed_at = coalesce(claimed_at, now()),
      updated_by_member_id = p_member_id, updated_at = now() where email = v_email
      returning claimed_by_member_id into v_holder;
    return query select v_holder, true;
  end if;
end $$;

revoke all on function annotate_lead_outreach(text, integer, text, text, boolean, timestamptz, boolean, text)
  from public, anon, authenticated;
grant execute on function annotate_lead_outreach(text, integer, text, text, boolean, timestamptz, boolean, text) to service_role;
revoke all on function claim_lead_outreach(text, integer, text, boolean) from public, anon, authenticated;
grant execute on function claim_lead_outreach(text, integer, text, boolean) to service_role;

-- The MCP tier a consent granted. Null (every token before 078) = the member's live tier.
alter table mcp_oauth_codes add column if not exists tier text check (tier is null or tier in ('coop', 'admin', 'ops'));
alter table mcp_oauth_tokens add column if not exists tier text check (tier is null or tier in ('coop', 'admin', 'ops'));
