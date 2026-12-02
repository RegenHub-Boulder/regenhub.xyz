-- Migration 076: record whether a Techne account lives on the home PDS (techne.town) (T-497).
--
-- Contact vs trust: most techne.town accounts report emailConfirmed = false from com.atproto.server.getSession even
-- though techne.town's sign-up collects their email. For showing on admin RSVP lists and sending night follow-ups,
-- any email recorded from the home PDS is usable; another server's email is never used (anyone can run a PDS that
-- claims an address). Member linking (member_id by email) and auto-adding to the newsletter list (interests) stay
-- gated on email_confirmed, unchanged.
--
-- Deploy order: web code deploys first (falls back to the 068 column set / 5-arg RPC and treats .techne.town handles
-- or email_confirmed rows as home PDS until this runs), then this migration applies cleanly on deploy.
--
-- Additive: nullable column, backfill for pre-076 rows, replaces record_techne_sign_in with backwards-compatible
-- trailing default parameters: p_home_pds (default null) and p_join_list (default true; the RSVP backfill passes
-- false, since only a sign-in shows the one-time "We'll send you RegenHub news. No thanks" line).
-- Reverse: drop function record_techne_sign_in(text, text, text, text, boolean, boolean, boolean);
--   re-create 068's 5-arg record_techne_sign_in; alter table techne_people drop column home_pds;
set local lock_timeout = '5s';

alter table techne_people add column if not exists home_pds boolean;

-- Pre-076 rows have no home_pds flag yet: email_confirmed was only ever set true for home-PDS accounts, and handles
-- ending in .techne.town live on the home PDS. Anything else stays null until their next sign-in or RSVP.
update techne_people
   set home_pds = true
 where home_pds is null
   and (email_confirmed or lower(coalesce(handle, '')) like '%.techne.town');

drop function if exists record_techne_sign_in(text, text, text, text, boolean);

create function record_techne_sign_in(
  p_did text,
  p_handle text,
  p_name text,
  p_email text,
  p_email_confirmed boolean,
  p_home_pds boolean default null,
  p_join_list boolean default true
)
  returns table (member_id integer, member_link text, newsletter_added boolean)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  v_person techne_people%rowtype;
  v_email text := nullif(lower(trim(coalesce(p_email, ''))), '');
  v_confirmed boolean := v_email is not null and coalesce(p_email_confirmed, false) and p_home_pds is not false;
  v_member integer;
  v_link text;
  v_interest bigint;
  v_added boolean := false;
  v_decided boolean := false;
begin
  if p_did is null or p_did !~ '^did:[a-z]+:[A-Za-z0-9._:%-]+$' then
    raise exception 'techne_people_bad_did';
  end if;
  if v_email is not null and v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' then
    v_email := null;
    v_confirmed := false;
  end if;

  insert into techne_people as t (did, handle, name, email, email_confirmed, home_pds)
    values (p_did, p_handle, nullif(trim(coalesce(p_name, '')), ''), v_email, v_confirmed, p_home_pds)
    on conflict (did) do update set
      handle = coalesce(excluded.handle, t.handle),
      name = coalesce(excluded.name, t.name),
      email = case when v_email is null then t.email else excluded.email end,
      -- An account that left the home PDS keeps no "confirmed": only the home PDS's is taken.
      email_confirmed = case when p_home_pds is false then false
                             when v_email is null then t.email_confirmed else excluded.email_confirmed end,
      home_pds = coalesce(excluded.home_pds, t.home_pds),
      last_seen = now();
  select * into v_person from techne_people t where t.did = p_did for update;

  -- Who they are: members.did first; else a confirmed email matching exactly one member with no Techne account.
  select m.id into v_member from members m where m.did = p_did limit 1;
  if v_member is not null then
    v_link := 'did';
  elsif v_person.email is not null and v_person.email_confirmed then
    select min(m.id) into v_member from members m
     where lower(trim(m.email)) = v_person.email and m.did is null
    having count(*) = 1;
    if v_member is not null then
      v_link := 'email';
    end if;
  end if;

  -- The stay-in-touch list, for a confirmed email. "No thanks" is never redone, and an add only for a new email (the
  -- list entry this added for the old one goes: the entry follows the person's address). 'already' and 'unsubscribed'
  -- are looked at again each sign-in, so a member row removed since, or a lifted unsubscribe, doesn't leave them out.
  if v_person.email is not null and v_person.email_confirmed and coalesce(p_join_list, true)
     and v_person.newsletter is distinct from 'declined'
     and (v_person.newsletter is distinct from 'added' or v_person.newsletter_email is distinct from v_person.email) then
    perform pg_advisory_xact_lock(hashtext('techne_newsletter:' || v_person.email));
    v_decided := true;
    if v_person.newsletter = 'added' and v_person.interest_id is not null then
      delete from interests i where i.id = v_person.interest_id and i.source_path = 'techne';
      v_person.interest_id := null;
    end if;
    if exists (select 1 from email_unsubscribes u where lower(trim(u.email)) = v_person.email) then
      v_person.newsletter := 'unsubscribed';
    elsif exists (select 1 from interests i where lower(trim(i.email)) = v_person.email)
       -- "already there": the newsletter reaches this address now (lib/newsletter.ts: interests, and members not disabled)
       or exists (select 1 from members m where lower(trim(m.email)) = v_person.email and not m.disabled) then
      v_person.newsletter := 'already';
    else
      insert into interests (email, name, source_path, member_id)
        values (v_person.email, v_person.name, 'techne', v_member)
        returning id into v_interest;
      v_person.newsletter := 'added';
      v_added := true;
    end if;
  end if;

  update techne_people t set
    member_id = v_member,
    member_link = v_link,
    newsletter = v_person.newsletter,
    newsletter_email = case when v_decided then v_person.email else t.newsletter_email end,
    interest_id = case when v_decided then v_interest else t.interest_id end
   where t.did = p_did;

  return query select v_member, v_link, v_added;
end;
$$;

revoke all on function record_techne_sign_in(text, text, text, text, boolean, boolean, boolean) from public, anon, authenticated;
grant execute on function record_techne_sign_in(text, text, text, text, boolean, boolean, boolean) to service_role;

notify pgrst, 'reload schema';
