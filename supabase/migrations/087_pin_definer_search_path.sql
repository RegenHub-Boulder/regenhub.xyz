-- Migration 087: pin search_path = public, pg_temp (pg_temp last) on every SECURITY DEFINER function
-- and every search_path-pinned public helper/trigger, and schema-qualify public.members in
-- public.is_admin_user(uuid) (T-1602, follow-up to PR #181).
--
-- Without pg_temp explicitly listed last in search_path, PostgreSQL searches pg_temp before public for tables,
-- views, types, and sequences. A database session running as `authenticated` that can run its own SQL (not
-- something the REST API offers) could create a temp table named `members` with a forged row (is_admin = true,
-- disabled = false), causing is_admin_user(auth.uid()) to return true and granting admin RLS access across all 22
-- guarded tables. Likewise, a SECURITY DEFINER function that calls a SECURITY INVOKER
-- helper pinned to `search_path = public` (such as approve_free_day -> member_can_approve) resets search_path
-- back to pg_temp-first while still running with definer privileges.
--
-- The 11 lock-writer/quarantine SECURITY DEFINER functions from migrations 053, 054, and 070 already set
-- `search_path = public, pg_temp`. This migration updates public.is_admin_user(uuid) (preserving its grants
-- from migration 084) and sets `search_path = public, pg_temp` on the remaining 81 SECURITY DEFINER functions
-- and all 20 search_path-pinned SECURITY INVOKER helpers/triggers via ALTER FUNCTION (preserving their bodies,
-- owners, and existing grants/revokes, including migration 086).
--
-- Safe before and after code deploy: no table, column, trigger, or grant changes. Idempotent: running it twice
-- gives the same result.

set local lock_timeout = '5s';

create or replace function public.is_admin_user(user_uuid uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as
$$ select exists (select 1 from public.members where supabase_user_id = user_uuid and is_admin = true and not coalesce(disabled, false)) $$;

-- Remaining 81 SECURITY DEFINER functions
alter function public.abandon_admin_cancel(p_operation_id bigint) set search_path = public, pg_temp;
alter function public.admin_cancel_door_due(p_operation_id bigint) set search_path = public, pg_temp;
alter function public.admin_cancel_due(p_subscription_id integer) set search_path = public, pg_temp;
alter function public.admin_cancel_stripe_done(p_operation_id bigint) set search_path = public, pg_temp;
alter function public.admin_cancel_stripe_void(p_operation_id bigint, p_invoice_id text, p_outcome text) set search_path = public, pg_temp;
alter function public.annotate_lead_outreach(p_email text, p_member_id integer, p_status text, p_location_note text, p_clear_location boolean, p_next_followup_at timestamp with time zone, p_clear_followup boolean, p_note text) set search_path = public, pg_temp;
alter function public.approve_application(p_application integer, p_approver integer, p_via text) set search_path = public, pg_temp;
alter function public.approve_application_core(p_application integer, p_approver integer, p_telegram_id bigint, p_telegram_username text, p_via text, p_site boolean) set search_path = public, pg_temp;
alter function public.approve_free_day(p_claim integer, p_member integer) set search_path = public, pg_temp;
alter function public.assert_active_member_wallet() set search_path = public, pg_temp;
alter function public.assert_invoice_wallet_active() set search_path = public, pg_temp;
alter function public.assert_pass_invoice_wallet_active() set search_path = public, pg_temp;
alter function public.begin_admin_cancel(p_subscription_id integer, p_mode text, p_actor integer, p_reason text, p_void_open boolean) set search_path = public, pg_temp;
alter function public.begin_plan_switch(p_subscription_id integer, p_actor integer, p_from text, p_to text) set search_path = public, pg_temp;
alter function public.begin_techne_link(p_did text, p_email text, p_code_hash text) set search_path = public, pg_temp;
alter function public.bind_member_wallet(p_member_id integer, p_address text, p_verification_method text, p_verified_by integer) set search_path = public, pg_temp;
alter function public.chat_approve_application(p_application integer, p_telegram_id bigint, p_telegram_username text, p_member integer) set search_path = public, pg_temp;
alter function public.chat_approve_free_day(p_claim integer, p_telegram_id bigint, p_telegram_username text, p_member integer) set search_path = public, pg_temp;
alter function public.chat_vouch_for_application(p_application integer, p_telegram_id bigint, p_telegram_username text, p_member integer) set search_path = public, pg_temp;
alter function public.claim_lead_outreach(p_email text, p_member_id integer, p_action text, p_override boolean) set search_path = public, pg_temp;
alter function public.complete_plan_switch(p_subscription_id integer, p_member_id integer, p_rail text, p_from text, p_to text, p_door jsonb) set search_path = public, pg_temp;
alter function public.confirm_techne_link(p_code_hash text, p_did text) set search_path = public, pg_temp;
alter function public.create_day_pass_member_on_approval() set search_path = public, pg_temp;
alter function public.credit_onchain_invoice(p_invoice_id bigint, p_tx_hash text, p_log_index integer, p_block_number bigint, p_block_hash text, p_from_address text, p_to_address text, p_token_contract text, p_amount_micros bigint, p_chain_status text, p_raw_log jsonb) set search_path = public, pg_temp;
alter function public.current_auth_user_for_email(target_email text) set search_path = public, pg_temp;
alter function public.decide_night_followups(p_event_uri text, p_event_name text, p_event_start timestamp with time zone, p_decision text, p_actor_did text, p_people jsonb) set search_path = public, pg_temp;
alter function public.decide_plan_switch(p_operation_id bigint, p_outcome text) set search_path = public, pg_temp;
alter function public.decline_techne_newsletter(p_did text) set search_path = public, pg_temp;
alter function public.decrement_day_pass_balance(p_member_id integer, p_amount integer) set search_path = public, pg_temp;
alter function public.drop_pass_purchases_on_wallet_revoke() set search_path = public, pg_temp;
alter function public.end_admin_cancel_period(p_subscription_id integer, p_door jsonb) set search_path = public, pg_temp;
alter function public.end_subsidized_membership(p_subscription_id integer, p_actor integer, p_reason text) set search_path = public, pg_temp;
alter function public.expire_onchain_pass_invoices(p_now timestamp with time zone, p_member_id integer, p_wallet_id bigint) set search_path = public, pg_temp;
alter function public.find_stale_member_links() set search_path = public, pg_temp;
alter function public.finish_admin_cancel(p_operation_id bigint, p_door jsonb) set search_path = public, pg_temp;
alter function public.finish_plan_switch(p_operation_id bigint) set search_path = public, pg_temp;
alter function public.free_day_approve_core(p_claim integer, p_member integer, p_telegram_id bigint, p_telegram_username text, p_via text) set search_path = public, pg_temp;
alter function public.increment_day_pass_balance(p_member_id integer, p_amount integer) set search_path = public, pg_temp;
alter function public.link_application_on_auth() set search_path = public, pg_temp;
alter function public.link_free_day_on_auth() set search_path = public, pg_temp;
alter function public.link_member_on_auth() set search_path = public, pg_temp;
alter function public.link_member_to_auth() set search_path = public, pg_temp;
alter function public.mark_member_person(p_member_id integer, p_email text, p_note text, p_threshold integer, p_counted integer[]) set search_path = public, pg_temp;
alter function public.member_payment_blocker(p_member_id integer) set search_path = public, pg_temp;
alter function public.move_member_wallet(p_member_id integer, p_address text, p_from_wallet_id bigint) set search_path = public, pg_temp;
alter function public.newsletter_begin_run(p_issue integer, p_token uuid, p_site text) set search_path = public, pg_temp;
alter function public.newsletter_claim_recipient(p_issue integer, p_id bigint, p_token uuid, p_payload jsonb, p_idempotent boolean) set search_path = public, pg_temp;
alter function public.newsletter_confirm_send(p_issue integer, p_key text, p_audience text, p_rows jsonb, p_site text) set search_path = public, pg_temp;
alter function public.newsletter_dispatch_recipient(p_issue integer, p_id bigint, p_token uuid, p_idempotent boolean) set search_path = public, pg_temp;
alter function public.newsletter_end_run(p_issue integer, p_token uuid) set search_path = public, pg_temp;
alter function public.newsletter_prepare(p_issue integer, p_rows jsonb) set search_path = public, pg_temp;
alter function public.newsletter_recover_sends(p_issue integer, p_action text, p_send_ids bigint[], p_actor integer) set search_path = public, pg_temp;
alter function public.newsletter_retry(p_issue integer) set search_path = public, pg_temp;
alter function public.night_followup_hold(p_email text, p_except bigint) set search_path = public, pg_temp;
alter function public.night_followup_holds(p_emails jsonb) set search_path = public, pg_temp;
alter function public.plan_switch_create_started(p_operation_id bigint) set search_path = public, pg_temp;
alter function public.plan_switch_note_cancel(p_operation_id bigint, p_cancel_at_period_end boolean) set search_path = public, pg_temp;
alter function public.plan_switch_schedule_made(p_operation_id bigint, p_schedule_id text) set search_path = public, pg_temp;
alter function public.prune_techne_sessions() set search_path = public, pg_temp;
alter function public.reassign_referral(p_id bigint, p_referrer integer, p_admin integer, p_note text) set search_path = public, pg_temp;
alter function public.record_admin_cancel(p_operation_id bigint, p_stripe jsonb) set search_path = public, pg_temp;
alter function public.record_plan_switch(p_operation_id bigint, p_effective_at timestamp with time zone) set search_path = public, pg_temp;
alter function public.record_referral(p_code text, p_email text, p_name text, p_source text, p_visited_at timestamp with time zone) set search_path = public, pg_temp;
alter function public.record_ses_event(p_sns_message_id text, p_provider_id text, p_event_type text, p_recipient text, p_kind text, p_occurred_at timestamp with time zone, p_link_url text, p_bounce_type text, p_summary jsonb, p_suppress text[], p_suppress_reason text, p_detail text) set search_path = public, pg_temp;
alter function public.record_techne_sign_in(p_did text, p_handle text, p_name text, p_email text, p_email_confirmed boolean, p_home_pds boolean, p_join_list boolean) set search_path = public, pg_temp;
alter function public.referrals_stamp_conversion() set search_path = public, pg_temp;
alter function public.refresh_referrals() set search_path = public, pg_temp;
alter function public.release_member_mark_alert(p_email text) set search_path = public, pg_temp;
alter function public.reprice_open_onchain_invoices(p_subscription_id integer, p_keep_coupon boolean, p_coupon jsonb, p_coupon_start timestamp with time zone) set search_path = public, pg_temp;
alter function public.retry_night_followups(p_event_uri text, p_actor_did text) set search_path = public, pg_temp;
alter function public.set_subsidized_membership(p_member_id integer, p_plan_key text, p_reason text, p_review_on date, p_actor integer, p_desk boolean) set search_path = public, pg_temp;
alter function public.set_warm_invite_status(p_id bigint, p_member integer, p_status text) set search_path = public, pg_temp;
alter function public.steward_shift_approve(p_commitment_id bigint, p_admin_id integer) set search_path = public, pg_temp;
alter function public.steward_shift_commit(p_shift_id bigint, p_member_id integer, p_note text) set search_path = public, pg_temp;
alter function public.techne_rate_ok(p_bucket text, p_limit integer, p_window_seconds integer) set search_path = public, pg_temp;
alter function public.undo_subsidized_membership(p_subscription_id integer, p_actor integer, p_why text, p_previous jsonb) set search_path = public, pg_temp;
alter function public.unlink_member_wallet(p_member_id integer, p_wallet_id bigint) set search_path = public, pg_temp;
alter function public.unlink_techne(p_member_id integer, p_actor_member_id integer, p_keep_session uuid) set search_path = public, pg_temp;
alter function public.vouch_for_application(p_application integer, p_member integer) set search_path = public, pg_temp;
alter function public.waive_onchain_invoice(p_invoice_id bigint, p_actor integer, p_reason text) set search_path = public, pg_temp;
alter function public.wallet_release_blocker(p_wallet_id bigint) set search_path = public, pg_temp;

-- 20 search_path-pinned SECURITY INVOKER helpers and triggers (some called by SECURITY DEFINER functions)
alter function public.admin_cancel_in_progress(p_subscription_id integer) set search_path = public, pg_temp;
alter function public.application_is_own(p_application integer, p_member integer, p_telegram_username text, p_telegram_id bigint) set search_path = public, pg_temp;
alter function public.keep_canceled_subscription_canceled() set search_path = public, pg_temp;
alter function public.keep_void_invoice_void() set search_path = public, pg_temp;
alter function public.member_can_approve(p_member integer) set search_path = public, pg_temp;
alter function public.member_can_vouch(p_member integer) set search_path = public, pg_temp;
alter function public.mirror_member_approval() set search_path = public, pg_temp;
alter function public.newsletter_dispatch_guard() set search_path = public, pg_temp;
alter function public.newsletter_freeze_guard() set search_path = public, pg_temp;
alter function public.onchain_invoice_price(s public.subscriptions, p_period_start timestamp with time zone, p_discount_bps integer) set search_path = public, pg_temp;
alter function public.plan_switch_yields_to_cancel() set search_path = public, pg_temp;
alter function public.preserve_onchain_invoice_plan() set search_path = public, pg_temp;
alter function public.price_onchain_invoice() set search_path = public, pg_temp;
alter function public.referral_converting_sub(p_referral public.referrals, p_sub public.subscriptions) set search_path = public, pg_temp;
alter function public.referrals_guard() set search_path = public, pg_temp;
alter function public.reprice_on_onchain_plan_change() set search_path = public, pg_temp;
alter function public.skip_invoice_after_admin_cancel() set search_path = public, pg_temp;
alter function public.stamp_free_day_approved_at() set search_path = public, pg_temp;
alter function public.void_admin_canceled_invoices(p_subscription_id integer, p_from timestamp with time zone) set search_path = public, pg_temp;
alter function public.void_onchain_invoice_core(p_invoice_id bigint, p_note text) set search_path = public, pg_temp;
