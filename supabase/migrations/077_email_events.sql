-- Migration 077: Amazon SES events and suppressions (T-651).
--
-- With EMAIL_PROVIDER=ses and AWS_SES_CONFIGURATION_SET set, SES reports every message's life (sent, delivered,
-- opened, clicked, bounced, complained, rejected) to an SNS topic, which posts to /api/webhooks/ses-sns. The route
-- checks the SNS signature, then calls record_ses_event: one row per SNS message (its MessageId, so a redelivery is a
-- no-op), and a permanent bounce or a complaint puts the address on email_suppressions, which holds back bulk and
-- nudge mail to it (lib/emailSuppressions.ts).
--
-- An event links to what was sent by provider_id (SES's MessageId): email_log.provider_id for one-at-a-time mail,
-- newsletter_sends.resend_id for newsletter issues (the column predates SES; it holds whichever provider's id).
--
-- Metadata only: never a body, subject line, sign-in link, door code or token. raw_summary keeps the event's few
-- facts (bounce subtype, diagnostic code, complaint type, user agent), chosen by the route.
--
-- Server-only: RLS on, no policies, nothing granted to anon or authenticated. Additive; the code works before this
-- runs (the webhook answers 503 so SNS retries, sends skip the suppression check, /admin/mail says so).
-- Reverse: drop function record_ses_event; drop table email_events, email_suppressions;
--          drop index email_log_provider_idx, newsletter_sends_resend_id_idx;
set local lock_timeout = '5s';

create table if not exists email_events (
  id              bigserial primary key,
  sns_message_id  text not null unique,
  provider_id     text,
  event_type      text not null check (event_type in
    ('send', 'delivery', 'open', 'click', 'bounce', 'complaint', 'reject', 'rendering_failure', 'delivery_delay',
     'subscription')),
  recipient_email text check (recipient_email is null or recipient_email = lower(recipient_email)),
  -- the email_log kind the sender tagged the message with (SES mail.tags.kind)
  kind            text,
  occurred_at     timestamptz not null,
  link_url        text check (link_url is null or length(link_url) <= 1000),
  bounce_type     text,
  raw_summary     jsonb not null default '{}'::jsonb,
  received_at     timestamptz not null default now()
);
create index if not exists email_events_provider_idx on email_events (provider_id);
create index if not exists email_events_occurred_idx on email_events (occurred_at desc);
create index if not exists email_events_type_idx on email_events (event_type, occurred_at desc);
alter table email_events enable row level security;
revoke all on email_events from public, anon, authenticated;

create table if not exists email_suppressions (
  email              text primary key check (email = lower(email) and email <> ''),
  reason             text not null check (reason in ('bounce', 'complaint')),
  source_provider_id text,
  detail             text check (detail is null or length(detail) <= 200),
  created_at         timestamptz not null default now()
);
alter table email_suppressions enable row level security;
revoke all on email_suppressions from public, anon, authenticated;

-- Events are joined to sends by the provider's message id.
create index if not exists email_log_provider_idx on email_log (provider_id) where provider_id is not null;
create index if not exists newsletter_sends_resend_id_idx on newsletter_sends (resend_id) where resend_id is not null;

-- One SNS message, once. Returns true when it was new. p_suppress lists the addresses to stop mailing (a permanent
-- bounce's recipients, or a complaint's); an address already suppressed keeps its first reason.
create or replace function record_ses_event(
  p_sns_message_id text, p_provider_id text, p_event_type text, p_recipient text, p_kind text,
  p_occurred_at timestamptz, p_link_url text, p_bounce_type text, p_summary jsonb,
  p_suppress text[], p_suppress_reason text, p_detail text
) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  inserted boolean;
begin
  insert into email_events (sns_message_id, provider_id, event_type, recipient_email, kind, occurred_at, link_url,
                            bounce_type, raw_summary)
  values (p_sns_message_id, p_provider_id, p_event_type, lower(p_recipient), p_kind, p_occurred_at,
          left(p_link_url, 1000), p_bounce_type, coalesce(p_summary, '{}'::jsonb))
  on conflict (sns_message_id) do nothing;
  inserted := found;
  if inserted and coalesce(array_length(p_suppress, 1), 0) > 0 then
    insert into email_suppressions (email, reason, source_provider_id, detail)
    select distinct lower(trim(e)), p_suppress_reason, p_provider_id, left(p_detail, 200)
    from unnest(p_suppress) as e
    where trim(coalesce(e, '')) <> ''
    on conflict (email) do nothing;
  end if;
  return inserted;
end $$;

revoke all on function record_ses_event(text, text, text, text, text, timestamptz, text, text, jsonb, text[], text, text)
  from public, anon, authenticated;
grant execute on function record_ses_event(text, text, text, text, text, timestamptz, text, text, jsonb, text[], text, text)
  to service_role;
