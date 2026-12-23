-- 085: waive one open USDC invoice (T-1513).
--
-- An admin forgives one stray or overdue open on-chain invoice without cancelling or subsidizing the membership.
-- The per-invoice void guard of void_admin_canceled_invoices (059) moves into void_onchain_invoice_core, which both
-- that loop and the new waive_onchain_invoice call: one guard, no second copy.
--
-- What a waive decides, in the same transaction as the void and its audit row:
--   * the period: voiding the renewal for the period the subscription is in (period_start = current_period_end)
--     forgives that period, so current_period_end moves to its end and the billing cron issues the next one. Without
--     this, the generator never re-issues a period that already has an invoice and billing stops for good (audit
--     T-1506 B-03). A stray invoice (behind current_period_end, or for a period another invoice already paid) is
--     voided and the period left alone.
--   * past due: when no other due unpaid membership invoice remains, the row goes back to active and the grace clock
--     stops, so the past-due sweep doesn't take the door over a forgiven debt. If the sweep already took it
--     (access_disabled_at), access_was_disabled tells the caller to give it back under the PIN writer
--     (lib/invoiceWaive.ts), which then clears access_disabled_at.
--   * payments in flight: refused while a transaction is submitted/detected or a relay job is submitting/submitted;
--     a prepared or signed gasless authorization is expired first (as 059 does). A signed EIP-3009 authorization
--     stays valid on chain until its validBefore; if it is broadcast anyway, the transfer lands on a void invoice:
--     credit_onchain_invoice raises, and the member's own submit records onchain_payment_after_void for a refund.
--   * interlocks: refused while an admin cancel owns the subscription (admin_cancel_mode on a live row, or an
--     unfinished admin_cancel_operations row), and for a USDC day pass (it expires within the hour on its own).
-- Already void answers already_void and writes nothing (idempotent).
--
-- Rollback: create or replace void_admin_canceled_invoices with 059's body;
--   drop function waive_onchain_invoice(bigint, integer, text); drop function void_onchain_invoice_core(bigint, text);

-- =====================================================
-- void_onchain_invoice_core: void one payable invoice, unless a payment for it is on its way.
-- 'voided' | 'in_flight' | 'already_void' | 'not_payable'. Caller holds the subscription lock (if any); the invoice
-- is locked here. p_note is the relay job's last_error when an unsent authorization is expired.
-- =====================================================
create function void_onchain_invoice_core(p_invoice_id bigint, p_note text default 'invoice voided by an admin')
returns text
language plpgsql set search_path = public as $$
declare
  v_status text;
begin
  select status into v_status from onchain_invoices where id = p_invoice_id for update;
  if not found then return 'not_payable'; end if;
  if v_status = 'void' then return 'already_void'; end if;
  if v_status in ('submitted', 'detected') then return 'in_flight'; end if;
  if v_status not in ('open', 'exception') then return 'not_payable'; end if;
  -- A gasless authorization not yet sent is expired first: the relayer claims a job only from the status it read,
  -- so either it claimed the job already (and the invoice counts as being relayed below) or it can no longer claim it.
  update onchain_relay_jobs set status = 'expired', last_error = p_note
    where invoice_id = p_invoice_id and status in ('prepared', 'signed');
  if exists (select 1 from onchain_relay_jobs j
             where j.invoice_id = p_invoice_id and j.status in ('submitting', 'submitted')) then
    return 'in_flight';
  end if;
  update onchain_invoices set status = 'void' where id = p_invoice_id;
  return 'voided';
end;
$$;

-- 059's loop, now over the core. Same signature, same results.
create or replace function void_admin_canceled_invoices(p_subscription_id integer, p_from timestamptz,
  out voided bigint[], out in_flight bigint[])
language plpgsql set search_path = public as $$
declare
  inv record;
begin
  voided := '{}';
  in_flight := '{}';
  for inv in
    select i.id from onchain_invoices i
    where i.subscription_id = p_subscription_id
      and i.status in ('open', 'exception', 'submitted', 'detected')
      and (p_from is null or i.period_start >= p_from)
    order by i.id
    for update of i
  loop
    if void_onchain_invoice_core(inv.id, 'membership canceled by an admin') = 'voided' then
      voided := voided || inv.id;
    else
      in_flight := in_flight || inv.id;
    end if;
  end loop;
end;
$$;

-- =====================================================
-- waive_onchain_invoice: forgive one open USDC membership invoice, with its audit row (invoice_waived).
-- Returns { outcome, invoice_id, member_id, subscription_id, amount_cents, period_advanced, past_due_cleared,
-- access_was_disabled, other_overdue, audit_id }. outcome: voided | already_void | in_flight | cancel_running |
-- not_payable | not_membership | not_found.
-- =====================================================
create function waive_onchain_invoice(p_invoice_id bigint, p_actor integer, p_reason text)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_sub subscriptions%rowtype;
  v_inv onchain_invoices%rowtype;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_outcome text;
  v_advanced boolean := false;
  v_cleared boolean := false;
  v_disabled boolean := false;
  v_other_overdue boolean := false;
  v_audit bigint;
begin
  if char_length(v_reason) < 3 or char_length(v_reason) > 400 then
    raise exception 'A waive needs a reason of 3 to 400 characters' using errcode = '22023';
  end if;
  if p_actor is null then raise exception 'A waive needs the admin who made it' using errcode = '22023'; end if;

  -- credit_onchain_invoice's lock order: the subscription, then the invoice.
  select * into v_sub from subscriptions where id =
    (select oi.subscription_id from onchain_invoices oi where oi.id = p_invoice_id) for update;
  select * into v_inv from onchain_invoices where id = p_invoice_id for update;
  if not found then return jsonb_build_object('outcome', 'not_found', 'invoice_id', p_invoice_id); end if;

  if v_inv.kind = 'day_pass' or v_sub.id is null or v_sub.payment_rail <> 'onchain' then
    return jsonb_build_object('outcome', 'not_membership', 'invoice_id', v_inv.id, 'member_id', v_inv.member_id);
  end if;
  if v_inv.status = 'void' then
    return jsonb_build_object('outcome', 'already_void', 'invoice_id', v_inv.id, 'member_id', v_inv.member_id,
      'subscription_id', v_sub.id, 'amount_cents', v_inv.amount_cents);
  end if;
  -- A cancel owns its own voids: refused while one is unfinished, or set on a row that is still live.
  if (v_sub.admin_cancel_mode is not null and subscription_is_live(v_sub.status)) or exists (
      select 1 from admin_cancel_operations o where o.subscription_id = v_sub.id and o.finished_at is null) then
    return jsonb_build_object('outcome', 'cancel_running', 'invoice_id', v_inv.id, 'member_id', v_inv.member_id,
      'subscription_id', v_sub.id);
  end if;

  v_outcome := void_onchain_invoice_core(v_inv.id, 'invoice waived by an admin');
  if v_outcome <> 'voided' then
    return jsonb_build_object('outcome', v_outcome, 'invoice_id', v_inv.id, 'member_id', v_inv.member_id,
      'subscription_id', v_sub.id, 'invoice_status', v_inv.status);
  end if;

  -- The period: forgiving the period the subscription is in moves it on, so the next one is billed.
  if v_inv.period_start = v_sub.current_period_end then
    update subscriptions set current_period_end = v_inv.period_end where id = v_sub.id;
    v_advanced := true;
  end if;

  -- Past due: only when nothing else due is still unpaid (the same statuses markDueOnchainSubscriptionsPastDue
  -- counts, plus exception).
  v_other_overdue := exists (
    select 1 from onchain_invoices i
    where i.subscription_id = v_sub.id and i.id <> v_inv.id and i.kind = 'membership'
      and i.status in ('open', 'exception', 'submitted', 'detected') and i.due_at <= now());
  if subscription_is_live(v_sub.status) and (v_sub.status = 'past_due' or v_sub.past_due_since is not null)
     and not v_other_overdue then
    update subscriptions set status = 'active', past_due_since = null where id = v_sub.id;
    v_cleared := true;
    v_disabled := v_sub.access_disabled_at is not null;
  end if;

  insert into admin_actions (actor_member_id, action, target_table, target_id, payload)
    values (p_actor, 'invoice_waived', 'members', v_inv.member_id::text, jsonb_build_object(
      'rail', 'onchain', 'invoice_id', v_inv.id, 'subscription_id', v_sub.id, 'amount_cents', v_inv.amount_cents,
      'period_start', v_inv.period_start, 'period_end', v_inv.period_end, 'reason', v_reason,
      'period_advanced', v_advanced, 'past_due_cleared', v_cleared, 'other_overdue', v_other_overdue,
      'access_was_disabled', v_disabled))
    returning id into v_audit;

  return jsonb_build_object('outcome', 'voided', 'invoice_id', v_inv.id, 'member_id', v_inv.member_id,
    'subscription_id', v_sub.id, 'amount_cents', v_inv.amount_cents, 'period_advanced', v_advanced,
    'past_due_cleared', v_cleared, 'access_was_disabled', v_disabled, 'other_overdue', v_other_overdue,
    'audit_id', v_audit);
end;
$$;

revoke all on function
  public.void_onchain_invoice_core(bigint, text),
  public.waive_onchain_invoice(bigint, integer, text)
  from public, anon, authenticated;
grant execute on function public.waive_onchain_invoice(bigint, integer, text) to service_role;

notify pgrst, 'reload schema';
