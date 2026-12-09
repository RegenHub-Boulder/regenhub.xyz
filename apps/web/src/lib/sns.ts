import { createVerify, X509Certificate } from "node:crypto";

/**
 * Amazon SNS message verification (T-651), for /api/webhooks/ses-sns. Nothing in a message is trusted until:
 *   1. its TopicArn is the one we subscribed (AWS_SES_SNS_TOPIC_ARN; unset = refuse everything),
 *   2. its SigningCertURL is HTTPS on an SNS host (sns.<region>.amazonaws.com) and ends in .pem,
 *   3. the RSA signature (SignatureVersion 1 = SHA1, 2 = SHA256) over SNS's canonical string checks out against that
 *      certificate's key.
 * Following AWS's guide: https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html
 */

export interface SnsMessage {
  Type: "Notification" | "SubscriptionConfirmation" | "UnsubscribeConfirmation";
  MessageId: string;
  TopicArn: string;
  Message: string;
  Timestamp: string;
  SignatureVersion: string;
  Signature: string;
  SigningCertURL: string;
  Subject?: string;
  Token?: string;
  SubscribeURL?: string;
  UnsubscribeURL?: string;
}

export type SnsVerdict =
  | { ok: true; message: SnsMessage }
  | { ok: false; status: 400 | 403 | 503; reason: string };

const SNS_HOST = /^sns\.[a-z0-9-]+\.amazonaws\.com$/;
/** AWS's own form: https://sns.<region>.amazonaws.com/SimpleNotificationService-<hex>.pem, nothing else. */
const CERT_URL = /^https:\/\/sns\.[a-z0-9-]+\.amazonaws\.com\/SimpleNotificationService-[0-9a-f]+\.pem$/i;

/** An HTTPS URL on an SNS host: no credentials, no other port. Used for the cert and for SubscribeURL. */
export function isSnsUrl(raw: string | undefined, opts: { pem?: boolean } = {}): boolean {
  if (typeof raw !== "string") return false;
  if (opts.pem && !CERT_URL.test(raw)) return false;
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  return url.protocol === "https:" && !url.username && !url.password && (url.port === "" || url.port === "443")
    && SNS_HOST.test(url.hostname);
}

/** The exact string SNS signed: each present key's name and value, one per line, in this order. */
export function snsStringToSign(m: SnsMessage): string {
  const keys = m.Type === "Notification"
    ? ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"]
    : ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"];
  let out = "";
  for (const k of keys) {
    const v = (m as unknown as Record<string, unknown>)[k];
    if (typeof v === "string") out += `${k}\n${v}\n`;
  }
  return out;
}

const certCache = new Map<string, Promise<string>>();
const CERT_CACHE_MAX = 20;
const CERT_TIMEOUT_MS = 5000;
/** A cert URL that just failed isn't fetched again for a minute, so anyone posting junk can't make us call AWS
 *  over and over with the same URL. Bounded; the oldest entry goes first. */
const failedCerts = new Map<string, number>();
const FAILED_TTL_MS = 60_000;
const FAILED_MAX = 200;

async function signingCert(url: string, fetchImpl: typeof fetch): Promise<string> {
  const cached = certCache.get(url);
  if (cached) return cached;
  const failedAt = failedCerts.get(url);
  if (failedAt !== undefined) {
    if (Date.now() - failedAt < FAILED_TTL_MS) throw new Error("cert fetch failed recently");
    failedCerts.delete(url);
  }
  const p = (async () => {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(CERT_TIMEOUT_MS), redirect: "error" });
    if (!res.ok) throw new Error(`cert fetch ${res.status}`);
    const pem = await res.text();
    if (!pem.includes("-----BEGIN CERTIFICATE-----")) throw new Error("not a certificate");
    return pem;
  })();
  if (certCache.size >= CERT_CACHE_MAX) certCache.delete(certCache.keys().next().value as string);
  certCache.set(url, p);
  p.catch(() => {
    certCache.delete(url); // a failed fetch isn't kept as a cert...
    if (failedCerts.size >= FAILED_MAX) failedCerts.delete(failedCerts.keys().next().value as string);
    failedCerts.set(url, Date.now()); // ...but is remembered as failed for a minute
  });
  return p;
}

/** For tests: forget fetched and failed certificates. */
export function clearSnsCertCache() { certCache.clear(); failedCerts.clear(); }

/** The largest SNS message we read (SNS caps a message at 256 KB). */
export const SNS_MAX_BODY = 256 * 1024;

/**
 * The body as text, read no further than SNS_MAX_BODY bytes: a declared Content-Length over it, or a stream that passes
 * it, is refused at once (the rest is never read). Null = too large.
 */
export async function readCapped(request: Request, max = SNS_MAX_BODY): Promise<string | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await request.body?.cancel().catch(() => {});
    return null;
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** Parse and verify one SNS POST body. Never throws. */
export async function verifySnsMessage(body: string, opts: { topicArn: string | undefined; fetchImpl?: typeof fetch }): Promise<SnsVerdict> {
  const topicArn = opts.topicArn?.trim();
  if (!topicArn) return { ok: false, status: 503, reason: "AWS_SES_SNS_TOPIC_ARN is not set" };
  let m: SnsMessage;
  try { m = JSON.parse(body); } catch { return { ok: false, status: 400, reason: "not JSON" }; }
  if (!m || typeof m !== "object") return { ok: false, status: 400, reason: "not an SNS message" };
  if (!["Notification", "SubscriptionConfirmation", "UnsubscribeConfirmation"].includes(m.Type)) {
    return { ok: false, status: 400, reason: "unknown message type" };
  }
  if (![m.MessageId, m.TopicArn, m.Message, m.Timestamp, m.Signature, m.SigningCertURL].every(isStr)) {
    return { ok: false, status: 400, reason: "missing fields" };
  }
  if (m.TopicArn !== topicArn) return { ok: false, status: 403, reason: "wrong topic" };
  if (!isSnsUrl(m.SigningCertURL, { pem: true })) return { ok: false, status: 403, reason: "signing cert is not on an SNS host" };
  const algorithm = m.SignatureVersion === "1" ? "RSA-SHA1" : m.SignatureVersion === "2" ? "RSA-SHA256" : null;
  if (!algorithm) return { ok: false, status: 403, reason: "unknown signature version" };
  if (m.Type !== "Notification" && (!isStr(m.Token) || !isSnsUrl(m.SubscribeURL))) {
    return { ok: false, status: 403, reason: "subscribe URL is not on an SNS host" };
  }
  let pem: string;
  try { pem = await signingCert(m.SigningCertURL, opts.fetchImpl ?? fetch); } catch (err) {
    // SNS retries a failed delivery, so a cert we couldn't read now is a 503, not a refusal.
    return { ok: false, status: 503, reason: `couldn't read the signing cert: ${err instanceof Error ? err.message : err}` };
  }
  try {
    const cert = new X509Certificate(pem);
    const now = Date.now();
    if (Date.parse(cert.validFrom) > now || Date.parse(cert.validTo) < now) return { ok: false, status: 403, reason: "signing cert expired" };
    const verifier = createVerify(algorithm);
    verifier.update(snsStringToSign(m), "utf8");
    if (!verifier.verify(cert.publicKey, m.Signature, "base64")) return { ok: false, status: 403, reason: "bad signature" };
  } catch {
    return { ok: false, status: 403, reason: "bad signature" };
  }
  return { ok: true, message: m };
}
