-- 079: referrals, one level (T-662; RegenHub family meeting 2026-12-09).
--
-- Every member who may refer has one readable code (/r/<code>). Someone who arrives through it and asks for a free day
-- or applies is recorded once, against the first member whose link they used. That member is their DRI (Directly
-- Responsible Individual) for onboarding: five steps they tick off. While the person they brought is a paying member,
-- the referrer accrues 20% of that member's monthly rent for 12 months from conversion. Strictly one level: a credit
-- ties one referrer to one person they brought, and nothing flows from that person's own referrals.
--
-- Accounting only: nothing here (or in the code reading it) touches Stripe. An admin applies credits by hand.
-- All three tables are service-role only; the portal answers a member with counts and their own rows, never an email.

create table member_referral_codes (
  member_id  integer primary key references members(id) on delete cascade,
  -- 2 to 32 of a-z, 0-9 and -, starting and ending with a letter or digit
  code       text not null unique check (code ~ '^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$'),
  created_at timestamptz not null default now()
);
alter table member_referral_codes enable row level security;
revoke all on member_referral_codes from public, anon, authenticated;

create table referrals (
  id                 bigserial primary key,
  referrer_member_id integer not null references members(id) on delete cascade,
  -- one row per person, ever: the first referrer wins; only an admin moves it (reassign_referral)
  referred_email     text not null unique check (referred_email = lower(trim(referred_email)) and referred_email <> ''),
  referred_name      text check (referred_name is null or char_length(referred_name) <= 200),
  referred_member_id integer references members(id) on delete set null,
  source             text not null check (source in ('link', 'free_day', 'application', 'manual')),
  -- kept current by refresh_referrals() from the facts (claims, applications, door, subscriptions)
  status             text not null default 'invited'
                     check (status in ('invited', 'visited', 'applied', 'active_member', 'churned')),
  attributed_at      timestamptz not null default now(),
  -- the first time the person was seen paying; the 12 credit months count from here, and it is never moved
  converted_at       timestamptz,
  credit_rate_bps    integer not null default 2000 check (credit_rate_bps between 0 and 10000),
  credit_months      integer not null default 12 check (credit_months between 0 and 120),
  -- the referrer's onboarding checklist (they are the DRI)
  dri_welcomed_at    timestamptz,
  dri_door_code_at   timestamptz,
  dri_profile_at     timestamptz,
  dri_chat_at        timestamptz,
  dri_first_event_at timestamptz,
  notes              text check (notes is null or char_length(notes) <= 1000),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint referrals_not_self check (referred_member_id is null or referred_member_id <> referrer_member_id)
);
create index referrals_referrer_idx on referrals (referrer_member_id);
create index referrals_referred_member_idx on referrals (referred_member_id);
alter table referrals enable row level security;
revoke all on referrals from public, anon, authenticated;

create trigger referrals_updated_at before update on referrals
  for each row execute function set_updated_at();

-- No self-referral, by member row or by email, and no pair referring each other (A brought B, so B can't be credited
-- for bringing A). Checked on every write, so an admin's manual attribution or reassignment obeys it too.
create function referrals_guard() returns trigger
language plpgsql set search_path = public as $$
declare
  v_referrer_email text;
  v_referred_member integer;
begin
  select lower(trim(email)) into v_referrer_email from members where id = new.referrer_member_id;
  if v_referrer_email is not null and v_referrer_email = new.referred_email then
    raise exception 'a member can''t refer themselves' using errcode = '23514';
  end if;
  v_referred_member := coalesce(new.referred_member_id,
    (select min(id) from members where lower(trim(email)) = new.referred_email));
  if v_referred_member = new.referrer_member_id then
    raise exception 'a member can''t refer themselves' using errcode = '23514';
  end if;
  if v_referred_member is not null and exists (
    select 1 from referrals r
    where r.referrer_member_id = v_referred_member and r.id is distinct from new.id
      and (r.referred_member_id = new.referrer_member_id or r.referred_email = v_referrer_email)
  ) then
    raise exception 'these two members already have a referral the other way' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger referrals_guard before insert or update of referrer_member_id, referred_email
  on referrals for each row execute function referrals_guard();

-- Record a referral from a link code (the rh_ref cookie on a free-day claim or an application). The code must belong
-- to a member who isn't disabled. Never overwrites: a person already referred keeps their first referrer. A link only
-- brings in someone new, so it is refused for anyone we knew before they followed the link (`p_visited_at`, signed into
-- the cookie by /r/<code>; without it, a day ago): a member row (any kind) or a subscription, the stay-in-touch list,
-- a free day, an application, a Techne sign-in, or any email we tried to send them
-- (failed ones too: an unclear send may have landed). A member can't claim people by typing in
-- addresses they've seen, and a lapsed claim reopened or an application re-sent still counts as known (email_log
-- keeps the earlier mail). Returns the new row's id, or null when nothing was recorded.
create function record_referral(p_code text, p_email text, p_name text, p_source text, p_visited_at timestamptz default null)
returns bigint
language plpgsql security definer set search_path = public as $$
declare
  v_referrer integer;
  v_email text := lower(trim(coalesce(p_email, '')));
  v_before timestamptz := least(coalesce(p_visited_at, now() - interval '1 day'), now());
  v_id bigint;
begin
  if v_email = '' or p_source not in ('link', 'free_day', 'application') then return null; end if;
  select c.member_id into v_referrer from member_referral_codes c join members m on m.id = c.member_id
    where c.code = lower(trim(coalesce(p_code, ''))) and not coalesce(m.disabled, false);
  if v_referrer is null then return null; end if;
  if exists (select 1 from members m where lower(trim(m.email)) = v_email
               and (m.member_type in ('hub_friend', 'hot_desk', 'cold_desk') or m.created_at < v_before
                    or exists (select 1 from subscriptions s where s.member_id = m.id)))
     or exists (select 1 from interests i where lower(trim(i.email)) = v_email and i.created_at < v_before)
     or exists (select 1 from free_day_claims c where lower(c.email) = v_email and c.created_at < v_before)
     or exists (select 1 from applications a where lower(trim(a.email)) = v_email and a.created_at < v_before)
     or exists (select 1 from techne_people t where lower(trim(t.email)) = v_email and t.first_seen < v_before)
     or exists (select 1 from email_log e where e.email = v_email and e.sent_at < v_before) then
    return null;
  end if;
  begin
    insert into referrals (referrer_member_id, referred_email, referred_name, referred_member_id, source)
      values (v_referrer, v_email, nullif(left(trim(coalesce(p_name, '')), 200), ''),
        (select min(id) from members where lower(trim(email)) = v_email), p_source)
      on conflict (referred_email) do nothing
      returning id into v_id;
  exception when check_violation then
    return null; -- themselves, or the other way round: not recorded
  end;
  return v_id;
end $$;

-- An admin moves a referral to another referrer (the only way a first attribution changes), audited in the same
-- transaction. The guard trigger still refuses a self-referral.
create function reassign_referral(p_id bigint, p_referrer integer, p_admin integer, p_note text)
returns void
language plpgsql security definer set search_path = public as $$
declare v_from integer;
begin
  select referrer_member_id into v_from from referrals where id = p_id for update;
  if not found then raise exception 'no such referral' using errcode = 'P0002'; end if;
  if v_from = p_referrer then return; end if;
  update referrals set referrer_member_id = p_referrer,
    notes = coalesce(nullif(trim(coalesce(p_note, '')), ''), notes) where id = p_id;
  insert into admin_actions (actor_member_id, action, target_table, target_id, payload)
    values (p_admin, 'referral_reassigned', 'referrals', p_id::text, jsonb_build_object('from', v_from, 'to', p_referrer));
end $$;

-- Which subscriptions convert a referral: the referred member's own (one level), and for a link referral only one
-- started after the referral (someone already paying wasn't brought by the link). An admin's hand-recorded referral
-- may predate its record: someone brought in person and written down later.
create function referral_converting_sub(p_referral referrals, p_sub subscriptions) returns boolean
language sql stable set search_path = public as $$
  select p_sub.member_id = p_referral.referred_member_id
    and (p_referral.source = 'manual' or p_sub.created_at >= p_referral.attributed_at)
$$;

-- converted_at is stamped the moment a subscription turns active or trialing (so a member who joins and leaves
-- between two page loads still counts), from that subscription's start, once, and never moved.
create function referrals_stamp_conversion() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status in ('active', 'trialing') then
    -- linked to this member already, or not linked yet and carrying this member's email
    update referrals r set referred_member_id = new.member_id, converted_at = new.created_at
      from members m
      where m.id = new.member_id and r.converted_at is null and m.id <> r.referrer_member_id
        and (r.referred_member_id = new.member_id
             or (r.referred_member_id is null and lower(trim(m.email)) = r.referred_email))
        and (r.source = 'manual' or new.created_at >= r.attributed_at);
  end if;
  return new;
exception when others then
  -- Billing must never fail over referral accounting: refresh_referrals() stamps it from a live sub later.
  raise warning 'referral conversion not stamped: %', sqlerrm;
  return new;
end $$;
create trigger subscriptions_stamp_referral after insert or update of status on subscriptions
  for each row execute function referrals_stamp_conversion();

-- Bring every referral's member link, status and conversion up to date from the facts. Idempotent; touches only rows
-- that change. Status, highest first: active_member (a live subscription: active, trialing or past due), churned (was
-- a member, isn't now), applied (an application not turned down), visited (a free day used, or the door let them in),
-- invited. Rows from before the trigger, or whose sub was written before the link, are stamped here from a live sub.
create function refresh_referrals() returns integer
language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  update referrals r set referred_member_id = m.id
    from (select lower(trim(email)) as email, min(id) as id from members where email is not null group by 1) m
    where r.referred_member_id is null and m.email = r.referred_email and m.id <> r.referrer_member_id;

  with facts as (
    select r.id,
      (select min(s.created_at) from subscriptions s
         where s.status in ('active', 'trialing', 'past_due') and referral_converting_sub(r, s)) as live_since,
      exists (select 1 from applications a where lower(trim(a.email)) = r.referred_email and a.status <> 'rejected') as applied,
      exists (select 1 from free_day_claims c where lower(c.email) = r.referred_email and c.activated_at is not null)
        or exists (select 1 from access_logs l where l.member_id = r.referred_member_id and l.result = 'granted') as visited
    from referrals r
  ), next as (
    select f.id,
      coalesce(r.converted_at, f.live_since) as converted_at,
      case when f.live_since is not null then 'active_member'
           when r.converted_at is not null then 'churned'
           when f.applied then 'applied'
           when f.visited then 'visited'
           else 'invited' end as status
    from facts f join referrals r on r.id = f.id
  )
  update referrals r set status = n2.status, converted_at = n2.converted_at
    from next n2
    where r.id = n2.id and (r.status is distinct from n2.status or r.converted_at is distinct from n2.converted_at);
  get diagnostics n = row_count;
  return n;
end $$;

revoke all on function record_referral(text, text, text, text, timestamptz) from public, anon, authenticated;
revoke all on function reassign_referral(bigint, integer, integer, text) from public, anon, authenticated;
revoke all on function refresh_referrals() from public, anon, authenticated;
grant execute on function record_referral(text, text, text, text, timestamptz) to service_role;
grant execute on function reassign_referral(bigint, integer, integer, text) to service_role;
grant execute on function refresh_referrals() to service_role;

-- The five warm invites: each member's private list of friends they're bringing in during the membership drive. Only
-- its owner ever sees it (service role; the routes filter by the signed-in member).
create table referral_warm_invites (
  id              bigserial primary key,
  member_id       integer not null references members(id) on delete cascade,
  invitee_name    text not null check (char_length(trim(invitee_name)) between 1 and 120),
  invitee_contact text check (invitee_contact is null or char_length(invitee_contact) <= 200),
  note            text check (note is null or char_length(note) <= 500),
  status          text not null default 'to_reach_out'
                  check (status in ('to_reach_out', 'invited', 'visited', 'joined', 'passed')),
  invited_at      timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index referral_warm_invites_member_idx on referral_warm_invites (member_id);
alter table referral_warm_invites enable row level security;
revoke all on referral_warm_invites from public, anon, authenticated;
create trigger referral_warm_invites_updated_at before update on referral_warm_invites
  for each row execute function set_updated_at();

-- Move one of a member's warm invites, in one write: invited_at is when they were first invited, kept as they move
-- on, cleared only back at "to reach out". False when it isn't that member's.
create function set_warm_invite_status(p_id bigint, p_member integer, p_status text) returns boolean
language sql security definer set search_path = public as $$
  with moved as (
    update referral_warm_invites set status = p_status,
      invited_at = case when p_status = 'to_reach_out' then null else coalesce(invited_at, now()) end
    where id = p_id and member_id = p_member returning id)
  select exists (select 1 from moved)
$$;
revoke all on function set_warm_invite_status(bigint, integer, text) from public, anon, authenticated;
grant execute on function set_warm_invite_status(bigint, integer, text) to service_role;
