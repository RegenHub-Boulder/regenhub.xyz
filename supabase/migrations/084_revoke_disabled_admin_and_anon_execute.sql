-- Migration 084: a disabled admin is not an admin to the database either; anon can't call is_admin_user (T-1512).
--
-- Every admin RLS policy (22, listed from pg_policies after 001-083) asked only "is_admin = true", so a member
-- revoked with is_admin still set kept admin reads and writes through the anon-key client (the app's own checks,
-- requireAdminMember and portalViewer, already refuse a disabled admin). Now:
--   1. is_admin_user(uuid) also requires the member not be disabled;
--   2. every admin policy uses it (one definition, no inline copies) and applies to `authenticated` only: anon has
--      no auth.uid(), so for anon these policies could never pass; skipping them changes no answer;
--   3. EXECUTE on is_admin_user is revoked from public and anon (it answered "is this uuid an admin?" to anyone),
--      granted to authenticated and service_role. No policy for anon calls it after step 2.
--
-- Safe before and after the code: no column or table changes, and the app's service-role reads bypass RLS. Each
-- policy is dropped and created in the same transaction (the deploy runner runs each file in one), so there is no
-- moment without it. Idempotent: running it twice gives the same result.

set local lock_timeout = '5s';

create or replace function is_admin_user(user_uuid uuid)
returns boolean language sql stable security definer set search_path = public as
$$ select exists (select 1 from members where supabase_user_id = user_uuid and is_admin = true and not coalesce(disabled, false)) $$;

revoke execute on function public.is_admin_user(uuid) from public, anon;
grant execute on function public.is_admin_user(uuid) to authenticated, service_role;

drop policy if exists admins_read_logs on access_logs;
create policy admins_read_logs on access_logs for select to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_read_all_actions on admin_actions;
create policy admins_read_all_actions on admin_actions for select to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_all on applications;
create policy admins_all on applications for all to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_all_codes on day_codes;
create policy admins_all_codes on day_codes for all to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_all_passes on day_passes;
create policy admins_all_passes on day_passes for all to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_all_digest_notes on digest_notes;
create policy admins_all_digest_notes on digest_notes for all to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_read_door_holds on door_holds;
create policy admins_read_door_holds on door_holds for select to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_read_unsubscribes on email_unsubscribes;
create policy admins_read_unsubscribes on email_unsubscribes for select to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_all_free_day on free_day_claims;
create policy admins_all_free_day on free_day_claims for all to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_all on interests;
create policy admins_all on interests for all to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_read_lock_sync_runs on lock_sync_runs;
create policy admins_read_lock_sync_runs on lock_sync_runs for select to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_all_member_wallets on member_wallets;
create policy admins_all_member_wallets on member_wallets for all to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_all_members on members;
create policy admins_all_members on members for all to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_read_newsletter_issues on newsletter_issues;
create policy admins_read_newsletter_issues on newsletter_issues for select to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_read_newsletter_sends on newsletter_sends;
create policy admins_read_newsletter_sends on newsletter_sends for select to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_all_onchain_invoices on onchain_invoices;
create policy admins_all_onchain_invoices on onchain_invoices for all to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_all_onchain_payments on onchain_payments;
create policy admins_all_onchain_payments on onchain_payments for all to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_all_pass_grants on pass_grants;
create policy admins_all_pass_grants on pass_grants for all to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_all_purchases on purchases;
create policy admins_all_purchases on purchases for all to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_all_subscriptions on subscriptions;
create policy admins_all_subscriptions on subscriptions for all to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_all_wallet_challenges on wallet_verification_challenges;
create policy admins_all_wallet_challenges on wallet_verification_challenges for all to authenticated using (is_admin_user(auth.uid()));
drop policy if exists admins_read_webhook_events on webhook_events;
create policy admins_read_webhook_events on webhook_events for select to authenticated using (is_admin_user(auth.uid()));
