-- Migration 082: SES newsletter claim expiry & explicit admin recovery (T-660).
--
-- Amazon SES has no provider-side 24h idempotency window (unlike Resend): an already-dispatched `sending` row whose
-- 15-minute claim expired cannot be safely replayed. Update `newsletter_claim_recipient` and
-- `newsletter_dispatch_recipient` with `p_idempotent boolean default true` so SES (`p_idempotent => false`) moves
-- stale dispatched `sending` rows straight to `needs_review` after 15 minutes instead of waiting 23 hours, while
-- Resend (`p_idempotent => true`, the default) keeps its existing 23-hour idempotency replay window unchanged.
--
-- Also adds `newsletter_recover_sends(p_issue, p_action, p_send_ids, p_actor)` so an admin can explicitly Skip (mark
-- `skipped` and finalize `newsletter_issues.status = 'sent'` when drained) or Retry (reset `needs_review` /
-- `unknown` rows, and stale `sending` rows that were never dispatched, back to `pending`, clearing claim & dispatch
-- provenance under a transaction-local guard). A stale `sending` row that was dispatched may still be in flight, so it
-- can only be skipped (or the next Send moves it to `needs_review`). Only an issue that has started sending
-- (`delivery_snapshot` set) can be recovered, and the `admin_actions` row is written in the same transaction.
--
-- Service-role only. Idempotent (`drop function if exists` + `create or replace function`).

set local lock_timeout = '5s';

drop function if exists public.newsletter_claim_recipient(integer, bigint, uuid, jsonb);
create or replace function public.newsletter_claim_recipient(
  p_issue integer,
  p_id bigint,
  p_token uuid,
  p_payload jsonb,
  p_idempotent boolean default true
)
returns setof public.newsletter_sends
language plpgsql security definer set search_path = public as $$
begin
  -- Issue lock also fences a worker whose issue lease was replaced.
  perform 1 from newsletter_issues where id = p_issue and run_token = p_token
    and run_claimed_at > clock_timestamp() - interval '15 minutes' for update;
  if not found then return; end if;
  update newsletter_issues set run_claimed_at = clock_timestamp() where id = p_issue;

  update newsletter_sends set status = 'skipped', last_error = 'Unsubscribed'
    where id = p_id and issue_id = p_issue and status in ('pending','sending') and first_attempt_at is null
      and exists (select 1 from email_unsubscribes u where lower(u.email) = newsletter_sends.email);

  if p_idempotent then
    -- Idempotent provider (Resend): assume 24h retention; leave one hour of margin for bounded dispatch retries.
    update newsletter_sends set status = 'needs_review', last_error = 'Provider idempotency window expired; reconcile manually'
      where id = p_id and issue_id = p_issue and status in ('pending','sending','failed')
        and first_attempt_at <= clock_timestamp() - interval '23 hours';
  else
    -- Non-idempotent provider (SES): a dispatched `sending` row whose 15-minute claim expired cannot be safely
    -- replayed. Move it straight to `needs_review` for explicit admin recovery instead of waiting 23 hours.
    update newsletter_sends
      set status = 'needs_review',
          last_error = coalesce(
            nullif(last_error, ''),
            'Not confirmed by the mail service, which can''t dedupe a resend; check its delivery events before sending again'
          )
      where id = p_id and issue_id = p_issue
        and status = 'sending'
        and first_attempt_at is not null
        and claimed_at <= clock_timestamp() - interval '15 minutes';
  end if;

  return query update newsletter_sends set status = 'sending', claim_token = p_token,
    claimed_at = clock_timestamp(), payload = coalesce(payload, p_payload)
    where id = p_id and issue_id = p_issue
      and not exists (select 1 from email_unsubscribes u where lower(u.email) = newsletter_sends.email)
      and (
        status = 'pending'
        or (
          status = 'sending'
          and claimed_at <= clock_timestamp() - interval '15 minutes'
          and (
            first_attempt_at is null
            or (p_idempotent and first_attempt_at > clock_timestamp() - interval '23 hours')
          )
        )
      )
    returning *;
end $$;

-- Fence immediately before provider I/O; both leases must still be live.
-- Wall-clock time also covers time spent waiting for the issue row lock.
drop function if exists public.newsletter_dispatch_recipient(integer, bigint, uuid);
create or replace function public.newsletter_dispatch_recipient(
  p_issue integer,
  p_id bigint,
  p_token uuid,
  p_idempotent boolean default true
)
returns setof public.newsletter_sends
language plpgsql security definer set search_path = public as $$
begin
  perform 1 from newsletter_issues where id = p_issue and run_token = p_token
    and run_claimed_at > clock_timestamp() - interval '15 minutes' for update;
  if not found then return; end if;

  if p_idempotent then
    update newsletter_sends set status = 'needs_review', last_error = 'Provider idempotency window expired; reconcile manually'
      where id = p_id and issue_id = p_issue and claim_token = p_token and status = 'sending'
        and first_attempt_at <= clock_timestamp() - interval '23 hours';
  else
    update newsletter_sends
      set status = 'needs_review',
          last_error = coalesce(
            nullif(last_error, ''),
            'Not confirmed by the mail service, which can''t dedupe a resend; check its delivery events before sending again'
          )
      where id = p_id and issue_id = p_issue and claim_token = p_token and status = 'sending'
        and first_attempt_at is not null
        and claimed_at <= clock_timestamp() - interval '15 minutes';
  end if;

  update newsletter_issues set run_claimed_at = clock_timestamp() where id = p_issue;
  return query update newsletter_sends set dispatched_at = clock_timestamp(), claimed_at = clock_timestamp(),
    first_attempt_at = coalesce(first_attempt_at, clock_timestamp())
    where id = p_id and issue_id = p_issue and claim_token = p_token and status = 'sending'
      and claimed_at > clock_timestamp() - interval '15 minutes'
      and (not p_idempotent or first_attempt_at is null or first_attempt_at > clock_timestamp() - interval '23 hours')
      and not exists (select 1 from email_unsubscribes u where lower(u.email) = newsletter_sends.email)
    returning *;
end $$;

-- Provenance and exact provider payload/key remain immutable once dispatched, EXCEPT when `newsletter_recover_sends`
-- explicitly resets a `needs_review` or `unknown` row back to `pending` on admin command.
create or replace function public.newsletter_dispatch_guard() returns trigger
language plpgsql set search_path = public as $$
begin
  if old.first_attempt_at is not null and
    (new.first_attempt_at is distinct from old.first_attempt_at or new.payload is distinct from old.payload) then
    if current_setting('app.newsletter_admin_recover', true) = 'on'
       and new.status = 'pending'
       and new.first_attempt_at is null
       and new.claim_token is null
       and new.claimed_at is null
       and new.payload is not distinct from old.payload
       and old.status in ('needs_review', 'unknown') then
      return new;
    end if;
    raise exception 'Newsletter dispatch provenance is immutable' using errcode = '55000';
  end if;
  return new;
end $$;

-- Explicit admin recovery for `needs_review`, `unknown`, or stale `sending` (>15m) rows.
-- Never touches `sent`, `skipped`, `pending`, `failed`, or actively-leased `sending` rows; never retries a stale
-- `sending` row that was dispatched (it may still be in flight). Refuses a draft (no delivery snapshot).
create or replace function public.newsletter_recover_sends(
  p_issue integer,
  p_action text,
  p_send_ids bigint[] default null,
  p_actor integer default null
)
returns table (
  recovered_ids bigint[],
  recovered_emails text[],
  issue_status text
)
language plpgsql security definer set search_path = public as $$
declare
  v_issue newsletter_issues;
  v_ids bigint[] := '{}';
  v_emails text[] := '{}';
  v_status text;
begin
  if p_action is null or p_action not in ('skip', 'retry') then
    raise exception 'Invalid recovery action: %', p_action using errcode = '22023';
  end if;

  select * into v_issue from newsletter_issues where id = p_issue for update;
  if not found then
    return;
  end if;
  if v_issue.delivery_snapshot is null then
    raise exception 'Newsletter issue has not started sending' using errcode = '55000';
  end if;
  if v_issue.run_token is not null and v_issue.run_claimed_at > clock_timestamp() - interval '15 minutes' then
    raise exception 'Newsletter send run is currently active' using errcode = '55P03';
  end if;

  if p_action = 'skip' then
    with moved as (
      update newsletter_sends
        set status = 'skipped',
            claim_token = null,
            claimed_at = null,
            last_error = 'Skipped by admin during delivery recovery'
        where issue_id = p_issue
          and (p_send_ids is null or id = any(p_send_ids))
          and (
            status in ('needs_review', 'unknown')
            or (status = 'sending' and claimed_at <= clock_timestamp() - interval '15 minutes')
          )
        returning id, email
    )
    select coalesce(array_agg(id order by id), '{}'), coalesce(array_agg(email order by id), '{}')
      into v_ids, v_emails from moved;
  else
    perform set_config('app.newsletter_admin_recover', 'on', true);
    with moved as (
      update newsletter_sends
        set status = 'pending',
            claim_token = null,
            claimed_at = null,
            first_attempt_at = null,
            dispatched_at = null,
            last_error = null
        where issue_id = p_issue
          and (p_send_ids is null or id = any(p_send_ids))
          and (
            status in ('needs_review', 'unknown')
            or (status = 'sending' and first_attempt_at is null
                and claimed_at <= clock_timestamp() - interval '15 minutes')
          )
        returning id, email
    )
    select coalesce(array_agg(id order by id), '{}'), coalesce(array_agg(email order by id), '{}')
      into v_ids, v_emails from moved;
    perform set_config('app.newsletter_admin_recover', '', true);
  end if;

  update newsletter_issues
    set run_token = case when run_claimed_at <= clock_timestamp() - interval '15 minutes' then null else run_token end,
        run_claimed_at = case when run_claimed_at <= clock_timestamp() - interval '15 minutes' then null else run_claimed_at end,
        status = case
          when exists (select 1 from newsletter_sends where issue_id = p_issue and status in ('pending','sending','unknown','needs_review'))
            then 'sending'
          when exists (select 1 from newsletter_sends where issue_id = p_issue)
            then 'sent'
          else status
        end,
        recipients_count = (select count(*) from newsletter_sends where issue_id = p_issue and status <> 'skipped'),
        sent_count = (select count(*) from newsletter_sends where issue_id = p_issue and status = 'sent')
    where id = p_issue
    returning status into v_status;

  if cardinality(v_ids) > 0 then
    insert into admin_actions (actor_member_id, action, target_table, target_id, payload)
    values (
      p_actor,
      case when p_action = 'skip' then 'newsletter_sends_skipped' else 'newsletter_sends_retried' end,
      'newsletter_issues',
      p_issue::text,
      jsonb_build_object('issue_key', v_issue.issue_key, 'action', p_action, 'send_ids', to_jsonb(v_ids),
        'emails', to_jsonb(v_emails), 'count', cardinality(v_ids), 'issue_status', v_status)
    );
  end if;

  return query select v_ids, v_emails, v_status;
end $$;

revoke all on function
  public.newsletter_claim_recipient(integer, bigint, uuid, jsonb, boolean),
  public.newsletter_dispatch_recipient(integer, bigint, uuid, boolean),
  public.newsletter_recover_sends(integer, text, bigint[], integer)
  from public, anon, authenticated;
grant execute on function
  public.newsletter_claim_recipient(integer, bigint, uuid, jsonb, boolean),
  public.newsletter_dispatch_recipient(integer, bigint, uuid, boolean),
  public.newsletter_recover_sends(integer, text, bigint[], integer)
  to service_role;

notify pgrst, 'reload schema';
