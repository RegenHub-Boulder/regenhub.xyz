-- Migration 083: subsidized ($0) memberships, a third rail on the one subscriptions ledger (T-1416).
--
-- The hub pays a member's desk (a facilities manager, a steward). It is a subscription row like the card and
-- USDC ones, so everything that asks "who holds a desk" keeps one answer (046: "do not create a parallel table"):
-- payment_rail 'subsidized', monthly_cents 0, a reason, and an optional date to look at it again. No provider,
-- no invoices, never past due: it is 'active' until a steward ends it ('canceled'). Nothing ends it by date.
--
-- Additive and safe before the code: existing rows keep their shape, and the code refuses a subsidy (503) until the
-- functions below exist.

alter table subscriptions
  add column subsidy_reason text,
  add column subsidy_review_on date;

comment on column subscriptions.subsidy_reason is
  'Subsidized rail only: why the hub pays this membership (required, shown to admins and in the audit row).';
comment on column subscriptions.subsidy_review_on is
  'Subsidized rail only: optional date to look at the subsidy again. A reminder, never an automatic end.';

-- 046's inline check on the column is named subscriptions_payment_rail_check by Postgres.
alter table subscriptions drop constraint subscriptions_payment_rail_check;
alter table subscriptions add constraint subscriptions_payment_rail_check
  check (payment_rail in ('stripe', 'onchain', 'subsidized'));

alter table subscriptions drop constraint subscriptions_payment_rail_shape;
alter table subscriptions add constraint subscriptions_payment_rail_shape check (
  (payment_rail = 'stripe'
    and stripe_subscription_id is not null
    and stripe_customer_id is not null
    and stripe_price_id is not null
    and wallet_id is null
    and subsidy_reason is null
    and subsidy_review_on is null)
  or
  (payment_rail = 'onchain'
    and stripe_subscription_id is null
    and stripe_customer_id is null
    and stripe_price_id is null
    and wallet_id is not null
    and subsidy_reason is null
    and subsidy_review_on is null)
  or
  (payment_rail = 'subsidized'
    and stripe_subscription_id is null
    and stripe_customer_id is null
    and stripe_price_id is null
    and wallet_id is null
    and monthly_cents = 0
    and coalesce(net_cents, 0) = 0
    and discount_cents is null
    and pending_plan_key is null
    and status in ('active', 'canceled')
    and nullif(btrim(subsidy_reason), '') is not null)
);

-- One live subsidy per member: changing it updates the row, it never stacks a second.
create unique index subscriptions_one_live_subsidized_per_member
  on subscriptions(member_id)
  where payment_rail = 'subsidized' and status = 'active';

comment on column subscriptions.payment_rail is
  'Billing adapter: stripe, direct native-USDC on OP Mainnet, or subsidized ($0, the hub pays; migration 083). All drive the same membership lifecycle.';

-- =====================================================
-- set_subsidized_membership: start the member's subsidy, or change its plan, reason or review date, and approve
-- them (desk access for a desk plan) in one transaction with its audit row. Plan keys are checked by the caller
-- (lib/plans.ts is the catalog); the door code is the caller's step (membershipLifecycle, under the PIN writer).
-- =====================================================
create or replace function set_subsidized_membership(
  p_member_id integer,
  p_plan_key text,
  p_reason text,
  p_review_on date,
  p_actor integer,
  p_desk boolean
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  m members%rowtype;
  s subscriptions%rowtype;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_outcome text;
  v_from text;
  v_audit bigint;
  v_previous jsonb;
begin
  if v_reason is null then raise exception 'A subsidy needs a reason' using errcode = '22023'; end if;
  if nullif(btrim(coalesce(p_plan_key, '')), '') is null then raise exception 'A subsidy needs a plan' using errcode = '22023'; end if;
  if p_actor is null then raise exception 'A subsidy needs the admin who set it' using errcode = '22023'; end if;

  select * into m from members where id = p_member_id for update;
  if not found then raise exception 'Member % not found', p_member_id using errcode = 'P0002'; end if;
  if m.disabled then raise exception 'This member is disabled' using errcode = '22023'; end if;
  -- What approval looked like before, so an undo can put it back exactly.
  v_previous := jsonb_build_object(
    'member_approved', m.member_approved, 'member_approved_at', m.member_approved_at, 'member_approved_by', m.member_approved_by,
    'desk_access', m.desk_access, 'desk_access_at', m.desk_access_at, 'desk_access_by', m.desk_access_by);

  select * into s from subscriptions
    where member_id = p_member_id and payment_rail = 'subsidized' and status = 'active'
    for update;
  if found then
    v_from := s.plan_key;
    update subscriptions
      set plan_key = p_plan_key, subsidy_reason = v_reason, subsidy_review_on = p_review_on
      where id = s.id
      returning * into s;
    v_outcome := 'changed';
  else
    insert into subscriptions (member_id, payment_rail, plan_key, monthly_cents, net_cents, status, subsidy_reason, subsidy_review_on)
      values (p_member_id, 'subsidized', p_plan_key, 0, 0, 'active', v_reason, p_review_on)
      returning * into s;
    v_outcome := 'started';
  end if;

  update members set
    member_approved = true,
    member_approved_at = coalesce(member_approved_at, now()),
    member_approved_by = coalesce(member_approved_by, p_actor),
    desk_access = desk_access or coalesce(p_desk, false),
    desk_access_at = case when coalesce(p_desk, false) and not desk_access then now() else desk_access_at end,
    desk_access_by = case when coalesce(p_desk, false) and not desk_access then p_actor else desk_access_by end
  where id = p_member_id;

  insert into admin_actions (actor_member_id, action, target_table, target_id, payload)
    values (p_actor, 'subsidized_membership_set', 'members', p_member_id::text, jsonb_build_object(
      'subscription_id', s.id, 'outcome', v_outcome, 'plan_key', p_plan_key, 'from_plan_key', v_from,
      'reason', v_reason, 'review_on', p_review_on))
    returning id into v_audit;

  return jsonb_build_object('subscription_id', s.id, 'outcome', v_outcome, 'from_plan_key', v_from, 'audit_id', v_audit,
    'previous', v_previous);
end $$;

-- =====================================================
-- end_subsidized_membership: a steward ends the subsidy. The row stays (canceled), with its audit row. The door
-- step is the caller's (membershipLifecycle), as for any membership that ends.
-- =====================================================
create or replace function end_subsidized_membership(
  p_subscription_id integer,
  p_actor integer,
  p_reason text
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  s subscriptions%rowtype;
begin
  if p_actor is null then raise exception 'Ending a subsidy needs the admin who ended it' using errcode = '22023'; end if;
  select * into s from subscriptions where id = p_subscription_id for update;
  if not found or s.payment_rail <> 'subsidized' then
    raise exception 'Subscription % is not a subsidized membership', p_subscription_id using errcode = 'P0002';
  end if;
  if s.status <> 'active' then
    return jsonb_build_object('outcome', 'already_ended', 'member_id', s.member_id, 'plan_key', s.plan_key);
  end if;
  update subscriptions set status = 'canceled', canceled_at = now() where id = s.id;
  insert into admin_actions (actor_member_id, action, target_table, target_id, payload)
    values (p_actor, 'subsidized_membership_ended', 'members', s.member_id::text, jsonb_build_object(
      'subscription_id', s.id, 'plan_key', s.plan_key, 'reason', nullif(btrim(coalesce(p_reason, '')), ''),
      'subsidy_reason', s.subsidy_reason));
  return jsonb_build_object('outcome', 'ended', 'member_id', s.member_id, 'plan_key', s.plan_key);
end $$;

-- =====================================================
-- undo_subsidized_membership: take back a subsidy this request just started, when the paid membership it was to
-- replace couldn't be ended (Stripe refused). The row never really ran, so it goes; the audit row says why.
-- p_previous (set_subsidized_membership's 'previous') puts the member's approval and desk access back as they were.
-- =====================================================
create or replace function undo_subsidized_membership(
  p_subscription_id integer,
  p_actor integer,
  p_why text,
  p_previous jsonb default null
) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  s subscriptions%rowtype;
begin
  select * into s from subscriptions where id = p_subscription_id and payment_rail = 'subsidized' for update;
  if not found then return false; end if;
  delete from subscriptions where id = s.id;
  if p_previous is not null then
    update members set
      member_approved = coalesce((p_previous->>'member_approved')::boolean, false),
      member_approved_at = (p_previous->>'member_approved_at')::timestamptz,
      member_approved_by = (p_previous->>'member_approved_by')::integer,
      desk_access = coalesce((p_previous->>'desk_access')::boolean, false),
      desk_access_at = (p_previous->>'desk_access_at')::timestamptz,
      desk_access_by = (p_previous->>'desk_access_by')::integer
    where id = s.member_id;
  end if;
  insert into admin_actions (actor_member_id, action, target_table, target_id, payload)
    values (p_actor, 'subsidized_membership_undone', 'members', s.member_id::text, jsonb_build_object(
      'subscription_id', s.id, 'plan_key', s.plan_key, 'why', p_why));
  return true;
end $$;

-- =====================================================
-- Referrals (079): a subsidy isn't joining. It never converts a referral, nor makes someone an active member of one.
-- Same signatures and bodies as 079, plus the rail check.
-- =====================================================
create or replace function referral_converting_sub(p_referral referrals, p_sub subscriptions) returns boolean
language sql stable set search_path = public as $$
  select p_sub.member_id = p_referral.referred_member_id
    and p_sub.payment_rail <> 'subsidized'
    and (p_referral.source = 'manual' or p_sub.created_at >= p_referral.attributed_at)
$$;

create or replace function referrals_stamp_conversion() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status in ('active', 'trialing') and new.payment_rail <> 'subsidized' then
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

revoke all on function
  public.set_subsidized_membership(integer, text, text, date, integer, boolean),
  public.end_subsidized_membership(integer, integer, text),
  public.undo_subsidized_membership(integer, integer, text, jsonb)
  from public, anon, authenticated;
grant execute on function
  public.set_subsidized_membership(integer, text, text, date, integer, boolean),
  public.end_subsidized_membership(integer, integer, text),
  public.undo_subsidized_membership(integer, integer, text, jsonb)
  to service_role;

notify pgrst, 'reload schema';
