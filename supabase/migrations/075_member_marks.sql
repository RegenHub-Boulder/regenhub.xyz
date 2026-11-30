-- 075: "I'd like them here" (T-538). Members in standing and co-op members mark the people who've shown interest but
-- aren't members (a free day, a night, the stay-in-touch list, an application). Two different members marking the same
-- person puts them on the "Reach out" list, posted once to the members' chat.
--
-- A person is their email (lowercased): the same person across free days, RSVPs and the list. The email never leaves
-- the server for a member: both tables are service-role only, and the portal routes answer names, never addresses.

create table member_marks (
  id           bigserial primary key,
  person_email text not null check (person_email = lower(trim(person_email)) and person_email <> ''),
  member_id    integer not null references members(id) on delete cascade,
  -- "met at Agents night, building X"
  note         text check (note is null or char_length(note) <= 200),
  created_at   timestamptz not null default now(),
  -- one mark per member per person
  unique (person_email, member_id)
);
create index member_marks_member_idx on member_marks (member_id);
alter table member_marks enable row level security;
revoke all on member_marks from public, anon, authenticated;

-- One row per person whose marks reached the threshold: the chat was told (or is being told). Never removed by taking a
-- mark back, so a person is posted once, ever.
create table member_mark_alerts (
  person_email text primary key check (person_email = lower(trim(person_email)) and person_email <> ''),
  -- who had marked them when it was reached
  member_ids   integer[] not null,
  posted_at    timestamptz not null default now()
);
alter table member_mark_alerts enable row level security;
revoke all on member_mark_alerts from public, anon, authenticated;

-- Mark (or re-note) one person, then, if their distinct markers reach p_threshold and the chat was never told, claim the
-- one post. Serialised per person (advisory lock), so two members marking at once can't both miss the threshold or both
-- claim it. Only marks by `p_counted` count (the members who may mark today: a lapsed member's old mark doesn't).
-- Returns the counted markers' ids when this call claimed the post, else null.
create function mark_member_person(p_member_id integer, p_email text, p_note text, p_threshold integer, p_counted integer[])
returns integer[]
language plpgsql security definer set search_path = public as $$
declare
  v_email text := lower(trim(p_email));
  v_ids integer[];
begin
  perform pg_advisory_xact_lock(hashtext('member_marks:' || v_email));
  insert into member_marks (person_email, member_id, note)
    values (v_email, p_member_id, nullif(trim(coalesce(p_note, '')), ''))
    on conflict (person_email, member_id) do update set note = excluded.note;
  select array_agg(member_id order by created_at, id) into v_ids from member_marks
    where person_email = v_email and member_id = any(p_counted);
  if coalesce(array_length(v_ids, 1), 0) < p_threshold then return null; end if;
  insert into member_mark_alerts (person_email, member_ids) values (v_email, v_ids)
    on conflict (person_email) do nothing;
  if not found then return null; end if;
  return v_ids;
end $$;

-- The chat post failed: let the next mark try again.
create function release_member_mark_alert(p_email text) returns void
language sql security definer set search_path = public as $$
  delete from member_mark_alerts where person_email = lower(trim(p_email));
$$;

revoke all on function mark_member_person(integer, text, text, integer, integer[]) from public, anon, authenticated;
revoke all on function release_member_mark_alert(text) from public, anon, authenticated;
grant execute on function mark_member_person(integer, text, text, integer, integer[]) to service_role;
grant execute on function release_member_mark_alert(text) to service_role;
