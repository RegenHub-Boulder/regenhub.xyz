-- Local-dev seed, applied automatically by `supabase start` / `supabase db reset`.
--
-- The hosted/self-hosted Supabase this app runs on grants the API roles access
-- to `public` tables at the platform level, so no migration ever states them.
-- A fresh local stack has no such grants: every RLS-scoped query (the portal's
-- member lookup, the admin routes' service-role reads) fails with 42501
-- "permission denied" before RLS is even consulted. Mirror the platform grants
-- here — RLS policies still decide which ROWS each role can see.
grant usage on schema public to anon, authenticated, service_role;
grant all on all tables in schema public to anon, authenticated, service_role;
grant all on all sequences in schema public to anon, authenticated, service_role;
-- Preserve what migrations revoked on existing functions (T-1602): only
-- service_role calls RPCs; authenticated needs is_admin_user for RLS policies.
grant all on all functions in schema public to service_role;
grant execute on function public.is_admin_user(uuid) to authenticated;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
-- Mirror the platform default for functions created after a reset so missing revokes show up locally too.
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
