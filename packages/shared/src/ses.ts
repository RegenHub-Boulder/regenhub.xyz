/**
 * Amazon SES v2 sending, shared by the web app (lib/email.ts, the `ses` provider) and the bot (apps/bot/src/email.ts).
 * No AWS SDK: one signed `POST /v2/email/outbound-emails` with fetch, signed with AWS Signature Version 4 through
 * WebCrypto (Node 20+ and every Next runtime have it), so nothing new to install.
 *
 * Env (both apps read the same names):
 *   AWS_SES_ACCESS_KEY_ID, AWS_SES_SECRET_ACCESS_KEY  the IAM user's key (ses:SendEmail only)
 *   AWS_SES_REGION                                    default us-east-2
 *   AWS_SES_CONFIGURATION_SET                         optional; set, every send names it, so SES reports delivery,
 *                                                     open, click, bounce and complaint events to SNS
 */

export interface SesConfig {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  configurationSet?: string;
  sessionToken?: string;
}

const warnedRegions = new Set<string>();

/** The SES settings from env, or null when the key isn't set (a malformed region warns once). */
export function sesConfigFromEnv(env: Record<string, string | undefined> = process.env): SesConfig | null {
  const accessKeyId = env.AWS_SES_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.AWS_SES_SECRET_ACCESS_KEY?.trim();
  if (!accessKeyId || !secretAccessKey) return null;
  const region = env.AWS_SES_REGION?.trim() || "us-east-2";
  if (!/^[a-z]{2}(-[a-z]+)+-\d+$/.test(region)) {
    if (warnedRegions.has(region)) return null;
    warnedRegions.add(region);
    console.warn(`[email] AWS_SES_REGION "${region.slice(0, 40)}" isn't a region name (like us-east-2); SES is off`);
    return null;
  }
  warnedRegions.clear(); // a region that goes bad again warns again
  return { accessKeyId, secretAccessKey, region, configurationSet: env.AWS_SES_CONFIGURATION_SET?.trim() || undefined };
}

export interface SesMail {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
  /** Message tags, reported back on every SES event (`mail.tags`). Names and values are cut to SES's charset. */
  tags?: Record<string, string | null | undefined>;
  /** Extra message headers, e.g. List-Unsubscribe. Checked by badEmailHeader. */
  headers?: Record<string, string>;
}

/**
 * Why these extra headers can't be sent, or null when they can. SES's own limits (name 1-126 visible ASCII without a
 * colon, value 1-995 printable ASCII, 15 headers), which also shut out CR/LF: a value can't start a header of its own.
 */
export function badEmailHeader(headers: Record<string, string> | undefined): string | null {
  const entries = Object.entries(headers ?? {});
  if (entries.length > 15) return "too many email headers";
  for (const [name, value] of entries) {
    if (!/^[!-9;-~]{1,126}$/.test(name)) return "invalid email header name";
    if (typeof value !== "string" || !/^[ -~]{1,995}$/.test(value)) return `invalid value for email header ${name}`;
  }
  return null;
}

/** The same shape as the web app's SendResult (lib/email.ts). */
export interface SesSendResult {
  ok: boolean;
  id?: string;
  rateLimited: boolean;
  quotaExceeded: boolean;
  /** SES may have taken the message (timeout, 5xx, no message id): SES has no idempotency key, so don't resend blind. */
  ambiguous?: boolean;
  error?: string;
}

const enc = new TextEncoder();
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function sha256Hex(data: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(data)));
}

async function hmac(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(data));
}

/** RFC 3986 encoding, as SigV4 wants each path segment and query part. */
const uriEncode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export interface SignInput {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  service: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  now?: Date;
}

/**
 * AWS Signature Version 4: the headers to send (the caller's, plus x-amz-date, x-amz-security-token when a session
 * token is given, and Authorization; host is signed but left for fetch to send). Every header passed is signed.
 * Enough for SES; S3 would also need x-amz-content-sha256.
 */
export async function signAwsRequest(input: SignInput): Promise<Record<string, string>> {
  const url = new URL(input.url);
  const now = input.now ?? new Date();
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers)) headers[k.toLowerCase()] = v;
  headers.host = url.host;
  headers["x-amz-date"] = amzDate;
  if (input.sessionToken) headers["x-amz-security-token"] = input.sessionToken;

  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n].trim().replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = names.join(";");
  const path = url.pathname.split("/").map((seg) => uriEncode(decodeURIComponent(seg))).join("/") || "/";
  const query = [...url.searchParams.entries()]
    .map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`).join("&");
  const payloadHash = await sha256Hex(input.body);
  const canonicalRequest = [input.method.toUpperCase(), path, query, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${day}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonicalRequest)].join("\n");

  const kDate = await hmac(enc.encode(`AWS4${input.secretAccessKey}`), day);
  const kRegion = await hmac(kDate, input.region);
  const kService = await hmac(kRegion, input.service);
  const kSigning = await hmac(kService, "aws4_request");
  const signature = hex(await hmac(kSigning, stringToSign));

  const out: Record<string, string> = {};
  for (const n of names) if (n !== "host") out[n] = headers[n];
  out.authorization = `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return out;
}

/** SES tag names and values allow [A-Za-z0-9_-] (plus a few more we don't use); anything else becomes "_". */
export const sesTagValue = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 256);

/**
 * What an SES error means for the sender. Quota and paused sending are checked first: they won't clear for hours, so a
 * bulk sender must stop (not spend recipients' retries). A per-second throttle is a rate limit (back off and retry).
 * Any other 4xx is a definite refusal; 5xx is ambiguous (SES may have taken it).
 */
export function classifySesError(status: number, type: string, message: string): Omit<SesSendResult, "ok" | "id"> {
  const blob = `${type} ${message}`;
  const quotaExceeded = /LimitExceeded|daily (message )?quota|SendingPaused|AccountSuspended|sending (is )?paused/i.test(blob);
  const rateLimited = !quotaExceeded && (status === 429 || /TooManyRequests|Throttl|rate exceeded/i.test(blob));
  const ambiguous = !quotaExceeded && !rateLimited && status >= 500;
  return { rateLimited, quotaExceeded, ambiguous, error: `SES ${status} ${type || "error"}: ${message || "no message"}`.slice(0, 300) };
}

const TIMEOUT_MS = 30_000;

/** Send one message through SES v2. Never throws. */
export async function sesSendEmail(config: SesConfig, mail: SesMail, fetchImpl: typeof fetch = fetch): Promise<SesSendResult> {
  const badHeader = badEmailHeader(mail.headers);
  if (badHeader) return { ok: false, rateLimited: false, quotaExceeded: false, error: badHeader };
  const url = `https://email.${config.region}.amazonaws.com/v2/email/outbound-emails`;
  const extraHeaders = Object.entries(mail.headers ?? {}).map(([Name, Value]) => ({ Name, Value }));
  const tags = Object.entries(mail.tags ?? {})
    .filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== "")
    .map(([Name, Value]) => ({ Name: sesTagValue(Name), Value: sesTagValue(Value) }));
  const body = JSON.stringify({
    FromEmailAddress: mail.from,
    Destination: { ToAddresses: [mail.to] },
    ...(mail.replyTo ? { ReplyToAddresses: [mail.replyTo] } : {}),
    Content: {
      Simple: {
        Subject: { Data: mail.subject, Charset: "UTF-8" },
        Body: { Html: { Data: mail.html, Charset: "UTF-8" }, Text: { Data: mail.text, Charset: "UTF-8" } },
        ...(extraHeaders.length ? { Headers: extraHeaders } : {}),
      },
    },
    ...(tags.length ? { EmailTags: tags } : {}),
    ...(config.configurationSet ? { ConfigurationSetName: config.configurationSet } : {}),
  });
  let res: Response;
  try {
    const headers = await signAwsRequest({
      method: "POST", url, body, service: "ses", region: config.region,
      accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey, sessionToken: config.sessionToken,
      headers: { "content-type": "application/json" },
    });
    res = await fetchImpl(url, { method: "POST", headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    // A timeout or a dropped connection: the request may have reached SES.
    const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return { ok: false, rateLimited: false, quotaExceeded: false, ambiguous: true, error: `SES request failed: ${msg}` };
  }
  const raw = await res.text().catch(() => "");
  let json: Record<string, unknown> = {};
  try { json = raw ? JSON.parse(raw) : {}; } catch { /* non-JSON error page */ }
  if (res.ok) {
    const id = typeof json.MessageId === "string" ? json.MessageId : "";
    if (!id) return { ok: false, rateLimited: false, quotaExceeded: false, ambiguous: true, error: "SES returned no MessageId" };
    return { ok: true, id, rateLimited: false, quotaExceeded: false };
  }
  // x-amzn-ErrorType: "TooManyRequestsException:http://internal.amazon.com/..." ; the body may carry __type/code too.
  const type = (res.headers.get("x-amzn-errortype") ?? String(json.__type ?? json.code ?? json.Code ?? "")).split(":")[0].split("#").pop() ?? "";
  const message = String(json.message ?? json.Message ?? raw.slice(0, 200));
  return { ok: false, ...classifySesError(res.status, type, message) };
}
