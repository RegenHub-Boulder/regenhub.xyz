/**
 * Amazon SES v2 sending (packages/shared/src/ses.ts) through the web app's one send function, EMAIL_PROVIDER=ses
 * (T-651). SES itself is faked at the network edge (fetch); everything of ours is real.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifySesError, sesConfigFromEnv, sesSendEmail, signAwsRequest } from "@regenhub/shared";
import { emailProvider, isEmailConfigured, providerIsIdempotent, sendEmailDetailed } from "@/lib/email";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("SigV4 matches AWS's published test vectors (sig-v4-test-suite)", () => {
  const base = {
    service: "service", region: "us-east-1", accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", now: new Date("2015-08-30T12:36:00Z"), body: "", headers: {},
  };
  it.each([
    ["get-vanilla", "GET", "https://example.amazonaws.com/", "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"],
    ["post-vanilla", "POST", "https://example.amazonaws.com/", "5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b"],
    ["get-vanilla-query-order-key-case", "GET", "https://example.amazonaws.com/?Param2=value2&Param1=value1",
      "b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500"],
  ])("%s", async (_name, method, url, signature) => {
    const h = await signAwsRequest({ ...base, method, url });
    expect(h.authorization).toBe(
      `AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=${signature}`);
    expect(h["x-amz-date"]).toBe("20150830T123600Z");
  });
});

function sesEnv(extra: Record<string, string> = {}) {
  vi.stubEnv("EMAIL_PROVIDER", "ses");
  vi.stubEnv("EMAIL_FROM", "RegenHub <hello@regenhub.test>");
  vi.stubEnv("EMAIL_REPLY_TO", "reply@regenhub.test");
  vi.stubEnv("AWS_SES_ACCESS_KEY_ID", "AKIATESTONLY");
  vi.stubEnv("AWS_SES_SECRET_ACCESS_KEY", "test-only-secret");
  vi.stubEnv("AWS_SES_REGION", "us-east-2");
  vi.stubEnv("AWS_SES_CONFIGURATION_SET", "ses-bounces-regenhub_xyz");
  for (const [k, v] of Object.entries(extra)) vi.stubEnv(k, v);
}

const sesAnswer = (status: number, body: unknown, type?: string) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...(type ? { "x-amzn-ErrorType": `${type}:http://internal.amazon.com/coral/com.amazon.coral.service/` } : {}) } });

const mail = { kind: "night_followup" as const, to: "Ana@Example.test", subject: "Thanks for coming", html: "<p>Hi <b>Ana</b></p>", text: "Hi Ana" };

describe("EMAIL_PROVIDER=ses", () => {
  it("sends a signed SES v2 request with both bodies, reply-to, the configuration set and the kind tag", async () => {
    sesEnv();
    const net = vi.fn(async (_url: string, _init: RequestInit) => sesAnswer(200, { MessageId: "0100018c-ses-id" }));
    vi.stubGlobal("fetch", net);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    expect(emailProvider()?.name).toBe("ses");
    expect(isEmailConfigured()).toBe(true);
    expect(providerIsIdempotent()).toBe(false);

    expect(await sendEmailDetailed(mail)).toEqual({ ok: true, id: "0100018c-ses-id", rateLimited: false, quotaExceeded: false });
    expect(net).toHaveBeenCalledTimes(1);
    const [url, init] = net.mock.calls[0];
    expect(url).toBe("https://email.us-east-2.amazonaws.com/v2/email/outbound-emails");
    expect(init.method).toBe("POST");
    expect(timeout).toHaveBeenCalledWith(30_000);
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIATESTONLY\/\d{8}\/us-east-2\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/);
    // The signature is over this exact body: re-signing it at the same instant gives the same header.
    const again = await signAwsRequest({
      method: "POST", url, body: init.body as string, service: "ses", region: "us-east-2", accessKeyId: "AKIATESTONLY",
      secretAccessKey: "test-only-secret", headers: { "content-type": "application/json" },
      now: new Date(headers["x-amz-date"].replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z")),
    });
    expect(again.authorization).toBe(headers.authorization);
    expect(JSON.parse(init.body as string)).toEqual({
      FromEmailAddress: "RegenHub <hello@regenhub.test>",
      Destination: { ToAddresses: ["Ana@Example.test"] },
      ReplyToAddresses: ["reply@regenhub.test"],
      Content: { Simple: {
        Subject: { Data: "Thanks for coming", Charset: "UTF-8" },
        Body: { Html: { Data: "<p>Hi <b>Ana</b></p>", Charset: "UTF-8" }, Text: { Data: "Hi Ana", Charset: "UTF-8" } },
      } },
      EmailTags: [{ Name: "kind", Value: "night_followup" }],
      ConfigurationSetName: "ses-bounces-regenhub_xyz",
    });
  });

  it("leaves the configuration set out when it isn't set", async () => {
    sesEnv({ AWS_SES_CONFIGURATION_SET: "" });
    const net = vi.fn(async (_u: string, _i: RequestInit) => sesAnswer(200, { MessageId: "m" }));
    vi.stubGlobal("fetch", net);
    await sendEmailDetailed(mail);
    expect(JSON.parse(net.mock.calls[0][1].body as string)).not.toHaveProperty("ConfigurationSetName");
  });

  it.each([
    ["a per-second throttle is a rate limit", 429, "TooManyRequestsException", "Maximum sending rate exceeded.", { rateLimited: true, quotaExceeded: false, ambiguous: false }],
    ["the daily quota stops the run", 400, "LimitExceededException", "Daily message quota exceeded.", { rateLimited: false, quotaExceeded: true, ambiguous: false }],
    ["a daily quota throttle is the quota, not a rate limit", 429, "TooManyRequestsException", "Daily message quota exceeded", { rateLimited: false, quotaExceeded: true }],
    ["paused sending stops the run", 400, "SendingPausedException", "Sending is paused for this account", { quotaExceeded: true }],
    ["a rejected message is a definite failure", 400, "MessageRejected", "Email address is not verified.", { rateLimited: false, quotaExceeded: false, ambiguous: false }],
    ["a 5xx may have been taken", 503, "InternalFailure", "Service unavailable", { rateLimited: false, quotaExceeded: false, ambiguous: true }],
  ])("%s", async (_name, status, type, message, expected) => {
    sesEnv();
    vi.stubGlobal("fetch", vi.fn(async () => sesAnswer(status, { message }, type)));
    const r = await sendEmailDetailed(mail);
    expect(r).toMatchObject({ ok: false, ...expected });
    expect(r.error).toContain(type);
    expect(r.id).toBeUndefined();
  });

  it("a timeout or dropped connection is ambiguous (SES may have it)", async () => {
    sesEnv();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }));
    expect(await sendEmailDetailed(mail)).toMatchObject({ ok: false, ambiguous: true, rateLimited: false, quotaExceeded: false, error: expect.stringContaining("TimeoutError") });
  });

  it("a 200 without a MessageId is ambiguous, never a success", async () => {
    sesEnv();
    vi.stubGlobal("fetch", vi.fn(async () => sesAnswer(200, {})));
    expect(await sendEmailDetailed(mail)).toMatchObject({ ok: false, ambiguous: true });
  });

  it("missing keys or a malformed region: not configured, nothing sent", async () => {
    const net = vi.fn();
    vi.stubGlobal("fetch", net);
    sesEnv({ AWS_SES_SECRET_ACCESS_KEY: "" });
    expect(isEmailConfigured()).toBe(false);
    expect(await sendEmailDetailed(mail)).toMatchObject({ ok: false, error: "email not configured" });
    sesEnv({ AWS_SES_REGION: "us-east-2/../evil" });
    expect(sesConfigFromEnv()).toBeNull();
    expect(await sendEmailDetailed(mail)).toMatchObject({ ok: false, error: "email not configured" });
    expect(net).not.toHaveBeenCalled();
  });

  it("defaults the region to us-east-2", () => {
    expect(sesConfigFromEnv({ AWS_SES_ACCESS_KEY_ID: "a", AWS_SES_SECRET_ACCESS_KEY: "b" })?.region).toBe("us-east-2");
  });

  it("classifies the error text SES v1-style throttles use too", () => {
    expect(classifySesError(400, "Throttling", "Rate exceeded")).toMatchObject({ rateLimited: true, quotaExceeded: false });
  });
});

describe("extra headers (List-Unsubscribe)", () => {
  const headers = { "List-Unsubscribe": "<https://regenhub.test/u?email=a%40b.test&token=1>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };

  it("SES gets them as Content.Simple.Headers", async () => {
    sesEnv();
    const net = vi.fn(async (_u: string, _i: RequestInit) => sesAnswer(200, { MessageId: "m" }));
    vi.stubGlobal("fetch", net);
    expect((await sendEmailDetailed({ ...mail, headers })).ok).toBe(true);
    expect(JSON.parse(net.mock.calls[0][1].body as string).Content.Simple.Headers).toEqual([
      { Name: "List-Unsubscribe", Value: headers["List-Unsubscribe"] },
      { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
    ]);
  });

  it("Resend gets them as headers", async () => {
    vi.stubEnv("EMAIL_PROVIDER", "resend");
    vi.stubEnv("RESEND_API_KEY", "re_test_only");
    const net = vi.fn(async (_u: string, _i: RequestInit) => new Response(JSON.stringify({ id: "r1" }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", net);
    expect((await sendEmailDetailed({ ...mail, headers })).ok).toBe(true);
    expect(JSON.parse(net.mock.calls[0][1].body as string).headers).toEqual(headers);
  });

  it.each([
    ["a CRLF in a value", { "List-Unsubscribe": "<https://x.test>\r\nBcc: everyone@example.test" }],
    ["a bare LF in a value", { "X-Note": "a\nb" }],
    ["a CRLF in a name", { "X-Note\r\nBcc": "a" }],
    ["a colon in a name", { "Bcc: x": "a" }],
    ["a non-ASCII value", { "X-Note": "café" }],
  ])("%s refuses the send outright (never sent, never 'maybe sent')", async (_name, bad) => {
    sesEnv();
    const net = vi.fn();
    vi.stubGlobal("fetch", net);
    const viaApp = await sendEmailDetailed({ ...mail, headers: bad as Record<string, string> });
    const direct = await sesSendEmail(sesConfigFromEnv()!, { from: "a@x.test", to: "b@x.test", subject: "s", html: "h", text: "t", headers: bad as Record<string, string> }, net);
    for (const r of [viaApp, direct]) {
      expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/header/) });
      expect(r.ambiguous).toBeFalsy();
    }
    expect(net).not.toHaveBeenCalled();
  });
});
