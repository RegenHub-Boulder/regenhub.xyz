import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { botEmailProvider, sendEmail } from "./email.js";

// The bot's send with EMAIL_PROVIDER=ses (T-651): the shared SES v2 sender, faked only at the network edge, and the
// email_log row naming the provider that actually sent it.

const ENV = ["EMAIL_PROVIDER", "AWS_SES_ACCESS_KEY_ID", "AWS_SES_SECRET_ACCESS_KEY", "AWS_SES_REGION", "AWS_SES_CONFIGURATION_SET", "EMAIL_FROM", "RESEND_API_KEY"];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
afterEach(() => { for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

function ses() {
  process.env.EMAIL_PROVIDER = "ses";
  process.env.AWS_SES_ACCESS_KEY_ID = "AKIATESTONLY";
  process.env.AWS_SES_SECRET_ACCESS_KEY = "test-only-secret";
  process.env.AWS_SES_REGION = "us-east-2";
  process.env.AWS_SES_CONFIGURATION_SET = "ses-bounces-regenhub_xyz";
  process.env.EMAIL_FROM = "RegenHub <hello@regenhub.test>";
}

const input = { kind: "free_day_approved" as const, to: "sam@example.test", subject: "Your free day", html: "<p>See you</p>" };

test("EMAIL_PROVIDER=ses sends through SES v2 and logs provider ses with SES's message id", async () => {
  ses();
  const calls: { url: string; body: Record<string, unknown>; auth: string }[] = [];
  const logged: unknown[] = [];
  const ok = await sendEmail(input, {
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)), auth: (init.headers as Record<string, string>).authorization });
      return new Response(JSON.stringify({ MessageId: "ses-bot-1" }), { status: 200 });
    }) as typeof fetch,
    log: async (i, provider, result) => { logged.push({ kind: i.kind, provider, ...result }); },
  });
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://email.us-east-2.amazonaws.com/v2/email/outbound-emails");
  assert.match(calls[0].auth, /^AWS4-HMAC-SHA256 Credential=AKIATESTONLY\/\d{8}\/us-east-2\/ses\/aws4_request/);
  assert.equal(calls[0].body.ConfigurationSetName, "ses-bounces-regenhub_xyz");
  assert.deepEqual(calls[0].body.EmailTags, [{ Name: "kind", Value: "free_day_approved" }]);
  assert.deepEqual(logged, [{ kind: "free_day_approved", provider: "ses", id: "ses-bot-1", error: null }]);
});

test("an SES refusal is a failed send, logged as ses with the reason", async () => {
  ses();
  const logged: { provider: string; error: string | null }[] = [];
  const ok = await sendEmail(input, {
    fetch: (async () => new Response(JSON.stringify({ message: "Email address is not verified." }),
      { status: 400, headers: { "x-amzn-ErrorType": "MessageRejected:http://internal.amazon.com/" } })) as unknown as typeof fetch,
    log: async (_i, provider, result) => { logged.push({ provider, error: result.error }); },
  });
  assert.equal(ok, false);
  assert.equal(logged[0].provider, "ses");
  assert.match(logged[0].error ?? "", /MessageRejected/);
});

test("ses without keys, or an unknown provider, sends nothing", async () => {
  ses();
  delete process.env.AWS_SES_SECRET_ACCESS_KEY;
  let fetched = false;
  const deps = { fetch: (async () => { fetched = true; return new Response("{}"); }) as unknown as typeof fetch, log: async () => {} };
  assert.equal(await sendEmail(input, deps), false);
  process.env.EMAIL_PROVIDER = "mailgun";
  assert.equal(botEmailProvider(), null);
  assert.equal(await sendEmail(input, deps), false);
  assert.equal(fetched, false);
});

test("resend stays the default", () => {
  delete process.env.EMAIL_PROVIDER;
  assert.equal(botEmailProvider(), "resend");
});

test("a Resend send gives up on its own: the request carries a timeout signal", async () => {
  delete process.env.EMAIL_PROVIDER;
  process.env.RESEND_API_KEY = "re_test_only";
  const realFetch = globalThis.fetch;
  let signal: AbortSignal | null | undefined;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    signal = init.signal;
    return new Response(JSON.stringify({ id: "re-1" }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  try {
    assert.equal(await sendEmail(input, { log: async () => {} }), true);
  } finally { globalThis.fetch = realFetch; }
  assert.ok(signal instanceof AbortSignal);
});

test("a suppressed address gets no bulk mail (logged as failed, with why) but still gets its approval", async () => {
  ses();
  let sent = 0;
  const logged: { error: string | null }[] = [];
  const asked: string[] = [];
  const deps = {
    fetch: (async () => { sent += 1; return new Response(JSON.stringify({ MessageId: "m" }), { status: 200 }); }) as unknown as typeof fetch,
    log: async (_i: unknown, _p: string, r: { error: string | null }) => { logged.push(r); },
    isSuppressed: async (email: string) => { asked.push(email); return true; },
  };
  // The bot sends no bulk kind today; this is the rule for the day it does.
  assert.equal(await sendEmail({ ...input, kind: "group_message" as never }, deps), false);
  assert.equal(sent, 0);
  assert.match(logged[0].error ?? "", /bounced or marked our mail as spam/);
  assert.equal(await sendEmail(input, deps), true);
  assert.equal(sent, 1);
  assert.deepEqual(asked, ["sam@example.test"]);
});
