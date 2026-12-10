-- 081: Steward Shifts (T-664). A board of the hub's recurring jobs (supplies and snacks, the kitchen and fridge, greeting
-- walk-ins and following up leads, the space and its plants), each worth a monthly membership credit. A member commits
-- to a shift each month (not a one-off bounty), an admin confirms before the credit starts, the member checks in once a
-- month and an admin verifies it. Decided at the 2026-12-09 family meeting.
--
-- Credits are accounting only: nothing here touches Stripe or an invoice. Admins read the month's summary on
-- /admin/steward-shifts and apply it by hand.
--
-- No rows: admins add the real shifts on the page ("Add starter shifts" makes editable ones). All three tables are
-- service-role only; the portal and admin routes read and write through the service client.

create table steward_shifts (
  id                   bigserial primary key,
  slug                 text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  title                text not null check (char_length(trim(title)) between 1 and 120),
  description          text not null default '' check (char_length(description) <= 1000),
  cadence              text not null check (cadence in ('weekly', 'biweekly', 'monthly')),
  monthly_credit_cents integer not null default 0 check (monthly_credit_cents >= 0),
  max_holders          integer not null default 1 check (max_holders >= 1),
  active               boolean not null default true,
  sort_order           integer not null default 0,
  created_by_member_id integer references members(id) on delete set null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

create table steward_shift_commitments (
  id                    bigserial primary key,
  shift_id              bigint not null references steward_shifts(id) on delete cascade,
  member_id             integer not null references members(id) on delete cascade,
  status                text not null default 'pending_approval' check (status in ('pending_approval', 'active', 'ended')),
  started_at            timestamptz,
  ended_at              timestamptz,
  note                  text check (note is null or char_length(note) <= 500),
  approved_by_member_id integer references members(id) on delete set null,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  check (status <> 'active' or started_at is not null),
  check (status <> 'ended' or ended_at is not null)
);
-- One open commitment (asked or held) per member per shift.
create unique index steward_shift_commitments_open_idx on steward_shift_commitments (shift_id, member_id)
  where status in ('pending_approval', 'active');
create index steward_shift_commitments_member_idx on steward_shift_commitments (member_id);

create table steward_shift_checkins (
  id                    bigserial primary key,
  commitment_id         bigint not null references steward_shift_commitments(id) on delete cascade,
  period_month          text not null check (period_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  note                  text not null check (char_length(trim(note)) between 1 and 1000),
  checked_in_at         timestamptz not null default now(),
  verified_by_member_id integer references members(id) on delete set null,
  verified_at           timestamptz,
  unique (commitment_id, period_month)
);

create function steward_shifts_touch() returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;
create trigger steward_shifts_touch before update on steward_shifts
  for each row execute function steward_shifts_touch();
create trigger steward_shift_commitments_touch before update on steward_shift_commitments
  for each row execute function steward_shifts_touch();

alter table steward_shifts enable row level security;
alter table steward_shift_commitments enable row level security;
alter table steward_shift_checkins enable row level security;
revoke all on steward_shifts, steward_shift_commitments, steward_shift_checkins from public, anon, authenticated;
grant all on steward_shifts, steward_shift_commitments, steward_shift_checkins to service_role;
grant usage on sequence steward_shifts_id_seq, steward_shift_commitments_id_seq, steward_shift_checkins_id_seq to service_role;

-- A member asks to hold a shift. Under a lock on the shift, so two members asking for its last place at once can't
-- both get it: asked and held places together stay within max_holders. Returns 'ok', 'not_found' (no such shift, or
-- archived), 'duplicate' (they already asked or hold it) or 'full'.
create function steward_shift_commit(p_shift_id bigint, p_member_id integer, p_note text) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_shift steward_shifts%rowtype;
  v_taken integer;
begin
  select * into v_shift from steward_shifts where id = p_shift_id for update;
  if not found or not v_shift.active then return 'not_found'; end if;
  if exists (select 1 from steward_shift_commitments where shift_id = p_shift_id and member_id = p_member_id
             and status in ('pending_approval', 'active')) then
    return 'duplicate';
  end if;
  select count(*) into v_taken from steward_shift_commitments
    where shift_id = p_shift_id and status in ('pending_approval', 'active');
  if v_taken >= v_shift.max_holders then return 'full'; end if;
  insert into steward_shift_commitments (shift_id, member_id, note)
    values (p_shift_id, p_member_id, nullif(trim(coalesce(p_note, '')), ''));
  return 'ok';
end $$;

-- An admin confirms an asked commitment; the credit starts now. Under the same lock: held places never pass
-- max_holders (an admin who lowered it ends someone first). Returns 'ok', 'not_found' (not waiting) or 'full'.
create function steward_shift_approve(p_commitment_id bigint, p_admin_id integer) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_c steward_shift_commitments%rowtype;
  v_max integer;
  v_active integer;
begin
  select shift_id into v_c.shift_id from steward_shift_commitments where id = p_commitment_id;
  if not found then return 'not_found'; end if;
  select max_holders into v_max from steward_shifts where id = v_c.shift_id and active for update;
  if not found then return 'not_found'; end if;
  select * into v_c from steward_shift_commitments where id = p_commitment_id for update;
  if v_c.status <> 'pending_approval' then return 'not_found'; end if;
  select count(*) into v_active from steward_shift_commitments where shift_id = v_c.shift_id and status = 'active';
  if v_active >= v_max then return 'full'; end if;
  update steward_shift_commitments
    set status = 'active', started_at = now(), approved_by_member_id = p_admin_id
    where id = p_commitment_id;
  return 'ok';
end $$;

revoke all on function steward_shift_commit(bigint, integer, text) from public, anon, authenticated;
revoke all on function steward_shift_approve(bigint, integer) from public, anon, authenticated;
grant execute on function steward_shift_commit(bigint, integer, text) to service_role;
grant execute on function steward_shift_approve(bigint, integer) to service_role;
