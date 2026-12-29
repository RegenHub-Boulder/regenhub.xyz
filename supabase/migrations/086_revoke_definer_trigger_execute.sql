-- Migration 086: revoke EXECUTE on six SECURITY DEFINER trigger functions from public, anon, and authenticated (T-1602).
--
-- Postgres grants EXECUTE on new functions to PUBLIC by default, so any database login (including anon, authenticated,
-- or a read-only books login) could attach one of these SECURITY DEFINER trigger functions to its own temp table and
-- run it with owner privileges. Postgres checks EXECUTE at CREATE TRIGGER time, not when an existing trigger fires, so
-- all six triggers keep running unchanged on auth.users, members, free_day_claims, and subscriptions.
--
-- Safe before and after code deploy: no table, column, or trigger definitions change. Idempotent: running it twice
-- gives the same result.

set local lock_timeout = '5s';

revoke all on function
  public.link_member_on_auth(),
  public.link_application_on_auth(),
  public.link_free_day_on_auth(),
  public.link_member_to_auth(),
  public.create_day_pass_member_on_approval(),
  public.referrals_stamp_conversion()
  from public, anon, authenticated;
