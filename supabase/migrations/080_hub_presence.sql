-- 080: Who's in the hub (T-663, RegenHub family meeting 2026-12-09).
--
-- Members check in for the day with a line about what they're working on; the hub wall (/wall) and the portal show
-- who's in. Additive: the code runs before this does (no table = the check-in strip and the wall say "starts once
-- migration 080 runs").
--
-- members.show_on_hub_wall: the opt-in to appear on the wall after unlocking the door, with no check-in. Off for
-- everyone until they turn it on (a manual check-in shows them for that day either way).
--
-- hub_checkins: one row per member per Boulder (America/Denver) day. A manual check-in writes it (source 'manual');
-- checking out stamps checked_out_at, which also hides a member the door would show (a row with source 'door' is
-- written when someone shown by the door checks out without having checked in). Service role only: every read and
-- write goes through the server, which returns names and blurbs, never contact details or codes.

alter table members add column if not exists show_on_hub_wall boolean not null default false;

create table if not exists hub_checkins (
  id bigserial primary key,
  member_id integer not null references members(id) on delete cascade,
  checked_in_date date not null,
  working_on text check (working_on is null or char_length(working_on) <= 160),
  checked_in_at timestamptz not null default now(),
  checked_out_at timestamptz,
  source text not null default 'manual' check (source in ('manual', 'door')),
  unique (member_id, checked_in_date)
);

create index if not exists hub_checkins_date_idx on hub_checkins (checked_in_date);

alter table hub_checkins enable row level security;
revoke all on hub_checkins from public, anon, authenticated;
grant all on hub_checkins to service_role;
grant usage, select on sequence hub_checkins_id_seq to service_role;
