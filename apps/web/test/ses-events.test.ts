/**
 * Amazon SES events end to end (T-651): a send through the one send function with EMAIL_PROVIDER=ses, SNS posting the
 * signed events to /api/webhooks/ses-sns, migration 077's SQL recording them on PGlite, suppressions holding back bulk
 * mail, and /admin/mail's analytics read counting them. Everything of ours is real (route, supabase-js, SQL); only
 * AWS is faked, at the network edge: SES's send endpoint, the SNS signing cert and SubscribeURL. The cert is a
 * throwaway one made with openssl for this run; the string SNS signs is built here from AWS's documentation, not
 * from lib/sns.ts, so a mistake there can't cancel out.
 */
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { createSign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migration } from "./onchainDb";
import { pglitePostgrest } from "./pglitePostgrest";
import { POST } from "@/app/api/webhooks/ses-sns/route";
import { sendEmailDetailed, SUPPRESSED_ERROR } from "@/lib/email";
import { clearSnsCertCache, FETCH_GLOBAL, ipKey } from "@/lib/sns";
import { readEmailAnalytics } from "@/lib/emailAnalyticsData";
import { createServiceClient } from "@/lib/supabase/admin";

const TOPIC = "arn:aws:sns:us-east-2:345591318504:ses-bounces-regenhub_xyz";
const CERT_URL = "https://sns.us-east-2.amazonaws.com/SimpleNotificationService-01d088a6f77103d0fe307c0069e40ed6.pem";
const SUBSCRIBE_URL = `https://sns.us-east-2.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${TOPIC}&Token=tok`;

let dir = "";
let certPem = "";
let keyPem = "";
let otherKeyPem = "";

function makeCert(name: string) {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=sns.amazonaws.com",
    "-keyout", join(dir, `${name}.key`), "-out", join(dir, `${name}.pem`)], { stdio: "ignore" });
  return { cert: readFileSync(join(dir, `${name}.pem`), "utf8"), key: readFileSync(join(dir, `${name}.key`), "utf8") };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "t651-sns-"));
  ({ cert: certPem, key: keyPem } = makeCert("sns"));
  otherKeyPem = makeCert("other").key;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Sns = Record<string, string>;

/** AWS's canonical form: https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message-verify-message-signature.html */
function canonical(m: Sns): string {
  const keys = m.Type === "Notification"
    ? ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"]
    : ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"];
  return keys.filter((k) => k in m).map((k) => `${k}\n${m[k]}\n`).join("");
}

function sign(m: Sns, opts: { version?: "1" | "2"; key?: string } = {}): Sns {
  const version = opts.version ?? "2";
  const out = { ...m, SignatureVersion: version, SigningCertURL: m.SigningCertURL ?? CERT_URL };
  const s = createSign(version === "1" ? "RSA-SHA1" : "RSA-SHA256");
  s.update(canonical(out));
  return { ...out, Signature: s.sign(opts.key ?? keyPem, "base64") };
}

let seq = 0;
function notification(event: unknown, extra: Partial<Sns> = {}): Sns {
  seq += 1;
  return {
    Type: "Notification", MessageId: `sns-${seq}`, TopicArn: TOPIC, Message: JSON.stringify(event),
    Subject: "Amazon SES Email Event Notification", Timestamp: "2026-12-08T17:00:00.000Z", ...extra,
  };
}

const post = (body: Sns | string) => POST(new Request("https://regenhub.test/api/webhooks/ses-sns", {
  method: "POST", headers: { "content-type": "text/plain; charset=UTF-8", "x-amz-sns-message-type": "Notification" },
  body: typeof body === "string" ? body : JSON.stringify(body),
}));

const sesEvent = (eventType: string, messageId: string, to: string, detail: Record<string, unknown>, kind = "night_followup") => ({
  eventType,
  mail: {
    timestamp: "2026-12-08T16:59:00.000Z", messageId, source: "RegenHub <hello@regenhub.test>", destination: [to],
    commonHeaders: { subject: "Do not store this subject" }, tags: { kind: [kind], "ses:configuration-set": ["ses-bounces-regenhub_xyz"] },
  },
  ...detail,
});

async function db(withEvents = true): Promise<PGlite> {
  const pg = new PGlite();
  await pg.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create table members (id serial primary key, name text, email text);
    create table admin_actions (id bigserial primary key, actor_member_id integer, action text not null, target_table text,
      target_id text, payload jsonb not null default '{}'::jsonb, created_at timestamptz not null default now());
    create table newsletter_issues (id serial primary key, issue_key text not null unique, subject text not null,
      status text not null default 'draft', delivery_snapshot jsonb, updated_at timestamptz not null default now());
    create table newsletter_sends (id bigserial primary key, issue_id integer not null references newsletter_issues(id),
      email text not null, status text not null default 'pending', resend_id text, sent_at timestamptz);`);
  await pg.exec(await migration("069_email_log.sql"));
  if (withEvents) await pg.exec(await migration("077_email_events.sql"));
  return pg;
}

describe("SES events through the SNS webhook (PGlite, AWS at the edge)", () => {
  let pg: PGlite;
  let sesCalls: { to: string; tags: unknown }[];
  let certFetches: string[];
  let confirmations: string[];
  const realFetch = globalThis.fetch;

  function edge(): typeof fetch {
    const postgrest = pglitePostgrest(pg, new Map());
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === "supabase.test") return postgrest(input, init);
      if (url.hostname === "email.us-east-2.amazonaws.com") {
        const body = JSON.parse(String(init?.body));
        sesCalls.push({ to: body.Destination.ToAddresses[0], tags: body.EmailTags });
        return new Response(JSON.stringify({ MessageId: `ses-msg-${sesCalls.length}` }), { status: 200 });
      }
      if (url.hostname.endsWith(".amazonaws.com") && url.pathname.endsWith(".pem")) {
        certFetches.push(url.href);
        if (url.pathname.includes("ffff")) return new Response("Not Found", { status: 404 });
        if (url.pathname.includes("eeee")) return new Response("busy", { status: 503 });
        if (url.pathname.includes("dddd")) return new Response("slow down", { status: 429 });
        return new Response(certPem, { status: 200 });
      }
      if (url.hostname === "sns.us-east-2.amazonaws.com" && url.searchParams.get("Action") === "ConfirmSubscription") {
        confirmations.push(url.href);
        return new Response("<ConfirmSubscriptionResponse/>", { status: 200 });
      }
      return realFetch(input, init);
    }) as typeof fetch;
  }

  beforeEach(async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://supabase.test");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");
    vi.stubEnv("EMAIL_PROVIDER", "ses");
    vi.stubEnv("EMAIL_FROM", "RegenHub <hello@regenhub.test>");
    vi.stubEnv("AWS_SES_ACCESS_KEY_ID", "AKIATESTONLY");
    vi.stubEnv("AWS_SES_SECRET_ACCESS_KEY", "test-only-secret");
    vi.stubEnv("AWS_SES_CONFIGURATION_SET", "ses-bounces-regenhub_xyz");
    vi.stubEnv("AWS_SES_SNS_TOPIC_ARN", TOPIC);
    sesCalls = []; certFetches = []; confirmations = [];
    clearSnsCertCache();
    pg = await db();
    vi.stubGlobal("fetch", edge());
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await pg.close();
  });

  it("confirms a signed subscription by fetching its SubscribeURL", async () => {
    const res = await post(sign({
      Type: "SubscriptionConfirmation", MessageId: "sub-1", Token: "tok", TopicArn: TOPIC,
      Message: "You have chosen to subscribe to the topic", SubscribeURL: SUBSCRIBE_URL, Timestamp: "2026-12-08T17:00:00.000Z",
    }));
    expect(res.status).toBe(200);
    expect(confirmations).toEqual([SUBSCRIBE_URL]);
  });

  it("records delivery, opens and clicks against the send, suppresses hard bounces and complaints, and the analytics count them", async () => {
    // A note after a night to Ana, through SES: logged with SES's message id and the kind tag.
    expect(await sendEmailDetailed({ kind: "night_followup", to: "ana@example.test", subject: "Thanks", html: "<p>Hi</p>" }))
      .toMatchObject({ ok: true, id: "ses-msg-1" });
    expect(sesCalls[0].tags).toEqual([{ Name: "kind", Value: "night_followup" }]);
    const log = (await pg.query("select provider, provider_id, status from email_log")).rows;
    expect(log).toEqual([{ provider: "ses", provider_id: "ses-msg-1", status: "sent" }]);

    const delivered = notification(sesEvent("Delivery", "ses-msg-1", "ana@example.test",
      { delivery: { timestamp: "2026-12-08T17:00:01.000Z", recipients: ["ana@example.test"], smtpResponse: "250 ok" } }));
    expect(await (await post(sign(delivered))).json()).toMatchObject({ ok: true, recorded: true, type: "delivery" });
    // SNS redelivers: the same MessageId records nothing new.
    expect(await (await post(sign(delivered))).json()).toMatchObject({ ok: true, recorded: false });
    for (let i = 0; i < 2; i++) {
      expect((await post(sign(notification(sesEvent("Open", "ses-msg-1", "ana@example.test",
        { open: { timestamp: "2026-12-08T17:05:00.000Z", userAgent: "Mail", ipAddress: "192.0.2.1" } }))))).status).toBe(200);
    }
    // Signature version 1 (SHA1) is still accepted.
    expect((await post(sign(notification(sesEvent("Click", "ses-msg-1", "ana@example.test", {
      click: { timestamp: "2026-12-08T17:06:00.000Z", link: "https://regenhub.xyz/auth/techne/link?code=SECRET123#x", userAgent: "Mail" },
    })), { version: "1" }))).status).toBe(200);

    const events = (await pg.query<{ event_type: string; provider_id: string; recipient_email: string; kind: string; link_url: string | null; raw_summary: unknown }>(
      "select event_type, provider_id, recipient_email, kind, link_url, raw_summary from email_events order by id")).rows;
    expect(events.map((e) => e.event_type)).toEqual(["delivery", "open", "open", "click"]);
    expect(events.every((e) => e.provider_id === "ses-msg-1" && e.recipient_email === "ana@example.test" && e.kind === "night_followup")).toBe(true);
    // The click keeps where it went, never the token in its query.
    expect(events[3].link_url).toBe("https://regenhub.xyz/auth/techne/link");
    expect(JSON.stringify(events)).not.toMatch(/SECRET123|Do not store this subject|192\.0\.2\.1/);

    // A newsletter issue to Bob (its send row holds SES's id), then a permanent bounce: Bob is suppressed.
    // Still `sending` (one row waits for review), so it must still be listed; a draft never is.
    await pg.exec(`insert into newsletter_issues (issue_key, subject, status, delivery_snapshot) values
      ('2026-W49', 'December at the hub', 'sending', '{}'), ('2026-W50', 'Draft', 'draft', null),
      ('2026-W51', 'Going out now', 'sending', '{}')`);
    expect(await sendEmailDetailed({ kind: "newsletter", to: "bob@example.test", subject: "December", html: "<p>News</p>" }))
      .toMatchObject({ ok: true, id: "ses-msg-2" });
    await pg.exec(`insert into newsletter_sends (issue_id, email, status, resend_id, sent_at) values (1, 'bob@example.test', 'sent', 'ses-msg-2', now())`);
    await post(sign(notification(sesEvent("Bounce", "ses-msg-2", "bob@example.test", {
      bounce: { bounceType: "Permanent", bounceSubType: "General", timestamp: "2026-12-08T17:01:00.000Z",
        bouncedRecipients: [{ emailAddress: "Bob@Example.test", diagnosticCode: "smtp; 550 5.1.1 user unknown" }] },
    }, "newsletter"))));
    // A soft bounce suppresses nobody.
    await post(sign(notification(sesEvent("Bounce", "ses-msg-1", "ana@example.test", {
      bounce: { bounceType: "Transient", bounceSubType: "MailboxFull", bouncedRecipients: [{ emailAddress: "ana@example.test" }] },
    }))));
    // Carol marks a group message as spam.
    expect(await sendEmailDetailed({ kind: "group_message", to: "carol@example.test", subject: "Hello", html: "<p>Hi</p>" })).toMatchObject({ ok: true });
    await post(sign(notification(sesEvent("Complaint", "ses-msg-3", "carol@example.test", {
      complaint: { complainedRecipients: [{ emailAddress: "carol@example.test" }], complaintFeedbackType: "abuse", timestamp: "2026-12-08T17:02:00.000Z" },
    }, "group_message"))));
    expect((await pg.query("select email, reason, source_provider_id from email_suppressions order by email")).rows).toEqual([
      { email: "bob@example.test", reason: "bounce", source_provider_id: "ses-msg-2" },
      { email: "carol@example.test", reason: "complaint", source_provider_id: "ses-msg-3" },
    ]);

    // Bulk mail to a suppressed address isn't sent (and the log says why); a sign-in link still goes.
    const before = sesCalls.length;
    expect(await sendEmailDetailed({ kind: "newsletter", to: "bob@example.test", subject: "January", html: "<p>x</p>" }))
      .toMatchObject({ ok: false, suppressed: true, error: SUPPRESSED_ERROR });
    expect(await sendEmailDetailed({ kind: "group_message", to: "Carol@example.test", subject: "Again", html: "<p>x</p>" }))
      .toMatchObject({ ok: false, suppressed: true });
    expect(sesCalls.length).toBe(before);
    expect(await sendEmailDetailed({ kind: "techne_link", to: "bob@example.test", subject: "Link", html: "<p>x</p>" })).toMatchObject({ ok: true });
    expect(sesCalls.length).toBe(before + 1);
    expect((await pg.query("select kind, status, error from email_log where email = 'carol@example.test' order by id")).rows)
      .toEqual([{ kind: "group_message", status: "sent", error: null }, { kind: "group_message", status: "failed", error: SUPPRESSED_ERROR }]);

    // The analytics: sent from our records, the rest from the events; Ana's two opens are one opened message.
    const a = await readEmailAnalytics(createServiceClient(), new Date("2026-12-09T00:00:00Z"));
    if (a.state !== "ok") throw new Error(`analytics: ${a.state}`);
    expect(a.summary).toMatchObject({ sent: 4, delivered: 1, opened: 1, clicked: 1, bounced: 1, complained: 1, openedPeople: 1, suppressed: 2, hasEvents: true });
    expect(Object.fromEntries(a.kinds.map((k) => [k.key, k.funnel]))).toMatchObject({
      newsletter: { sent: 1, bounced: 1 },
      night_followup: { sent: 1, delivered: 1, opened: 1, clicked: 1, bounced: 0 },
      member: { sent: 2, complained: 1 },
      free_day: { sent: 0 },
    });
    expect(Object.fromEntries(a.kinds.map((k) => [k.key, k.hasEvents]))).toEqual({ newsletter: true, night_followup: true, member: true, free_day: false });
    expect(a.issues).toEqual([expect.objectContaining({ issue_key: "2026-W49", hasEvents: true, funnel: expect.objectContaining({ sent: 1, bounced: 1 }) })]);
    expect(a.problems.map((p) => [p.email, p.type])).toEqual([["carol@example.test", "complaint"], ["bob@example.test", "bounce"]]);
    expect(a.problems[1].detail).toBe("smtp; 550 5.1.1 user unknown");
  });

  it("an event for a message id we never sent is still recorded (linked later, or never); no Subject is fine", async () => {
    const { Subject: _none, ...noSubject } = notification(sesEvent("Send", "unknown-id", "x@example.test", { send: {} }));
    expect((await post(sign(noSubject))).status).toBe(200);
    expect((await pg.query("select count(*)::int n from email_events")).rows[0]).toEqual({ n: 1 });
  });

  describe("refuses anything it can't verify, and records nothing", () => {
    const count = async () => (await pg.query<{ n: number }>("select count(*)::int n from email_events")).rows[0].n;
    const delivery = () => notification(sesEvent("Delivery", "ses-msg-9", "ana@example.test", { delivery: { recipients: ["ana@example.test"] } }));

    it("with no AWS_SES_SNS_TOPIC_ARN set (503, fail closed)", async () => {
      vi.stubEnv("AWS_SES_SNS_TOPIC_ARN", "");
      expect((await post(sign(delivery()))).status).toBe(503);
      expect(certFetches).toEqual([]);
      expect(await count()).toBe(0);
    });

    it("from another topic", async () => {
      expect((await post(sign({ ...delivery(), TopicArn: "arn:aws:sns:us-east-2:999999999999:someone-else" }))).status).toBe(403);
      expect(certFetches).toEqual([]);
    });

    it.each([
      "https://sns.us-east-2.amazonaws.com.evil.test/cert.pem",
      "http://sns.us-east-2.amazonaws.com/cert.pem",
      "https://evil.test/sns.us-east-2.amazonaws.com/cert.pem",
      "https://sns.us-east-2.amazonaws.com@evil.test/cert.pem",
      "https://s3.amazonaws.com/cert.pem",
      "https://sns.us-east-2.amazonaws.com/cert.txt",
      // On the real host, but not AWS's cert path:
      "https://sns.us-east-2.amazonaws.com/cert.pem",
      "https://sns.us-east-2.amazonaws.com/x/../SimpleNotificationService-abc123.pem",
      "https://sns.us-east-2.amazonaws.com/SimpleNotificationService-abc123.pem?x=1",
      "https://sns.us-east-2.amazonaws.com/SimpleNotificationService-nothex.pem",
    ])("with a signing cert off SNS: %s", async (url) => {
      expect((await post(sign({ ...delivery(), SigningCertURL: url }))).status).toBe(403);
      expect(certFetches).toEqual([]);
      expect(await count()).toBe(0);
    });

    it("a cert URL that just failed is not fetched again for a while (no repeated calls to AWS)", async () => {
      const bad = "https://sns.us-east-2.amazonaws.com/SimpleNotificationService-ffff0000.pem";
      expect((await post(sign({ ...delivery(), SigningCertURL: bad }))).status).toBe(503);
      expect((await post(sign({ ...delivery(), SigningCertURL: bad }))).status).toBe(503);
      expect(certFetches).toEqual([bad]);
    });

    it("at most 10 cert fetches a minute per caller; another caller (SNS) still verifies", async () => {
      const from = (ip: string, m: Sns) => POST(new Request("https://regenhub.test/api/webhooks/ses-sns", {
        method: "POST", headers: { "cf-connecting-ip": ip }, body: JSON.stringify(m),
      }));
      for (let i = 0; i < 12; i++) {
        const url = `https://sns.us-east-2.amazonaws.com/SimpleNotificationService-ffff${i.toString(16).padStart(4, "0")}.pem`;
        expect((await from("203.0.113.9", sign({ ...delivery(), SigningCertURL: url }))).status).toBe(503);
      }
      expect(certFetches.length).toBe(10);
      expect((await from("198.51.100.1", sign(delivery()))).status).toBe(200);
      expect(certFetches.length).toBe(11);
    });

    it("a ceiling on cert fetches a minute in all, however many addresses the junk claims", async () => {
      for (let i = 0; i < FETCH_GLOBAL + 10; i++) {
        const url = `https://sns.us-east-2.amazonaws.com/SimpleNotificationService-ffff${i.toString(16).padStart(4, "0")}.pem`;
        await POST(new Request("https://regenhub.test/api/webhooks/ses-sns", {
          method: "POST", headers: { "x-forwarded-for": `10.0.${i >> 8}.${i & 255}` }, body: JSON.stringify(sign({ ...delivery(), SigningCertURL: url })),
        }));
      }
      expect(certFetches.length).toBe(FETCH_GLOBAL);
    });

    it("a subscription whose SubscribeURL is in another region is never fetched", async () => {
      const res = await post(sign({
        Type: "SubscriptionConfirmation", MessageId: "sub-3", Token: "tok", TopicArn: TOPIC, Message: "subscribe",
        SubscribeURL: SUBSCRIBE_URL.replace("us-east-2", "eu-west-1"), Timestamp: "2026-12-08T17:00:00.000Z",
      }));
      expect(res.status).toBe(403);
      expect(confirmations).toEqual([]);
    });

    it("a cert in another region than the topic's is refused without a fetch", async () => {
      const url = "https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-01d088a6f77103d0fe307c0069e40ed6.pem";
      expect((await post(sign({ ...delivery(), SigningCertURL: url }))).status).toBe(403);
      expect(certFetches).toEqual([]);
    });

    it("a cert fetch AWS answered with a 5xx is tried again on the next message", async () => {
      const flaky = "https://sns.us-east-2.amazonaws.com/SimpleNotificationService-eeee0000.pem";
      expect((await post(sign({ ...delivery(), SigningCertURL: flaky }))).status).toBe(503);
      expect((await post(sign({ ...delivery(), SigningCertURL: flaky }))).status).toBe(503);
      expect(certFetches).toEqual([flaky, flaky]);
    });

    it("a throttled cert fetch (429) is not remembered either", async () => {
      const throttled = "https://sns.us-east-2.amazonaws.com/SimpleNotificationService-dddd0000.pem";
      expect((await post(sign({ ...delivery(), SigningCertURL: throttled }))).status).toBe(503);
      expect((await post(sign({ ...delivery(), SigningCertURL: throttled }))).status).toBe(503);
      expect(certFetches).toEqual([throttled, throttled]);
    });

    it("IPv6 callers share one budget per /64", async () => {
      expect(ipKey("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
      expect(ipKey("2001:0db8:0001:0002:aaaa::9")).toBe("2001:db8:1:2::/64");
      expect(ipKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
      expect(ipKey("203.0.113.9")).toBe("203.0.113.9");
      for (let i = 0; i < 12; i++) {
        const url = `https://sns.us-east-2.amazonaws.com/SimpleNotificationService-ffff${i.toString(16).padStart(4, "0")}.pem`;
        await POST(new Request("https://regenhub.test/api/webhooks/ses-sns", {
          method: "POST", headers: { "cf-connecting-ip": `2001:db8:1:2::${(i + 1).toString(16)}` },
          body: JSON.stringify(sign({ ...delivery(), SigningCertURL: url })),
        }));
      }
      expect(certFetches.length).toBe(10);
    });

    it("a body over 256 KB is refused with 413, by Content-Length or as it streams, without reading the rest", async () => {
      const declared = await POST(new Request("https://regenhub.test/api/webhooks/ses-sns", {
        method: "POST", headers: { "content-length": String(300 * 1024) }, body: "x",
      }));
      expect(declared.status).toBe(413);
      // No Content-Length: 64 KB chunks forever; the route must stop after just over 256 KB.
      let pulled = 0;
      const endless = new ReadableStream<Uint8Array>({
        pull(c) { pulled += 1; if (pulled > 1000) { c.close(); return; } c.enqueue(new Uint8Array(64 * 1024).fill(120)); },
      });
      const streamed = await POST(new Request("https://regenhub.test/api/webhooks/ses-sns", {
        method: "POST", body: endless, duplex: "half",
      } as RequestInit));
      expect(streamed.status).toBe(413);
      expect(pulled).toBeLessThan(10);
      expect(certFetches).toEqual([]);
    });

    it("with a message changed after signing", async () => {
      const signed = sign(delivery());
      const tampered = { ...signed, Message: signed.Message.replace("ana@example.test", "mallory@example.test") };
      expect((await post(tampered)).status).toBe(403);
      expect(await count()).toBe(0);
    });

    it("signed by a key that isn't the cert's", async () => {
      expect((await post(sign(delivery(), { key: otherKeyPem }))).status).toBe(403);
      expect(await count()).toBe(0);
    });

    it("with an unknown signature version, or none", async () => {
      const signed = sign(delivery());
      expect((await post({ ...signed, SignatureVersion: "3" })).status).toBe(403);
      expect((await post(JSON.stringify({ ...signed, Signature: undefined }))).status).toBe(400);
      expect((await post("not json")).status).toBe(400);
    });

    it("a subscription whose SubscribeURL isn't SNS is never fetched", async () => {
      const res = await post(sign({
        Type: "SubscriptionConfirmation", MessageId: "sub-2", Token: "tok", TopicArn: TOPIC, Message: "subscribe",
        SubscribeURL: "https://evil.test/confirm", Timestamp: "2026-12-08T17:00:00.000Z",
      }));
      expect(res.status).toBe(403);
      expect(confirmations).toEqual([]);
    });
  });

  it("before migration 077 runs: 503 so SNS retries, and sends skip the suppression check", async () => {
    await pg.close();
    pg = await db(false);
    vi.stubGlobal("fetch", edge());
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await post(sign(notification(sesEvent("Delivery", "m", "a@example.test", { delivery: {} }))))).status).toBe(503);
    expect(await sendEmailDetailed({ kind: "newsletter", to: "bob@example.test", subject: "s", html: "<p>x</p>" })).toMatchObject({ ok: true });
    expect(await readEmailAnalytics(createServiceClient())).toEqual({ state: "no_table" });
  });
});
