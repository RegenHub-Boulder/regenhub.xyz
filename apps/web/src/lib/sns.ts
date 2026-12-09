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

/** Certificates that verified as PEM: kept, so a real notification never needs a fetch. Only successes go in. */
const certCache = new Map<string, string>();
const inflight = new Map<string, Promise<string>>();
const CERT_CACHE_MAX = 20;
const CERT_TIMEOUT_MS = 5000;
/** A cert URL AWS answered with 400/404/410 or a non-certificate isn't fetched again for a minute. A timeout, throttle or 5xx isn't
 *  remembered, so one AWS hiccup doesn't hold up real events. Bounded; the oldest entry goes first. */
const failedCerts = new Map<string, number>();
const FAILED_TTL_MS = 60_000;
const FAILED_MAX = 200;
/**
 * Cert fetches are limited so junk posts with a new URL each time can't make us call AWS without limit: at most
 * FETCH_PER_IP a minute per client IP and FETCH_GLOBAL a minute in all. The per-IP limit is the real one: behind
 * Cloudflare the IP is `cf-connecting-ip`, which a caller can't set, and SNS posts from AWS's own addresses, so one
 * noisy caller doesn't block it. The global cap is a ceiling for when IP headers can be forged (the origin reached
 * directly), set high enough that starving real events needs more than FETCH_GLOBAL / FETCH_PER_IP real addresses.
 * A cached cert needs no fetch, so this only matters while the real cert isn't cached yet (just after a deploy or a
 * cert rotation); a delayed event is retried by SNS (DEPLOYMENT.md sets a long retry policy). Entries older than a
 * minute are dropped on every call, so the per-IP map holds at most FETCH_GLOBAL addresses.
 */
const FETCH_PER_IP = 10;
export const FETCH_GLOBAL = 300; // also bounds the per-IP map below: keep a size cap if this goes
/** The per-IP bucket: an IPv6 address by its /64 (one host usually holds a whole /64), IPv4 as is. */
export function ipKey(ip: string): string {
  if (!ip.includes(":") || ip.includes(".")) return ip; // IPv4, or IPv4-mapped IPv6
  const [head, tail] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}
const fetchTimes = new Map<string, number[]>();
const globalFetchTimes: number[] = [];

class DefiniteCertFailure extends Error {}

async function signingCert(url: string, fetchImpl: typeof fetch, clientIp: string): Promise<string> {
  const ip = ipKey(clientIp);
  const cached = certCache.get(url);
  if (cached) return cached;
  const running = inflight.get(url);
  if (running) return running;
  const now = Date.now();
  const failedAt = failedCerts.get(url);
  if (failedAt !== undefined) {
    if (now - failedAt < FAILED_TTL_MS) throw new Error("cert fetch failed recently");
    failedCerts.delete(url);
  }
  while (globalFetchTimes.length && now - globalFetchTimes[0] >= 60_000) globalFetchTimes.shift();
  for (const [k, ts] of fetchTimes) if (now - ts[ts.length - 1] >= 60_000) fetchTimes.delete(k);
  const times = fetchTimes.get(ip)?.filter((t) => now - t < 60_000) ?? [];
  if (globalFetchTimes.length >= FETCH_GLOBAL || times.length >= FETCH_PER_IP) {
    throw new Error("too many cert fetches this minute");
  }
  times.push(now);
  globalFetchTimes.push(now);
  fetchTimes.set(ip, times);
  const p = (async () => {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(CERT_TIMEOUT_MS), redirect: "error" });
    // Only "no such cert" is remembered; a throttle (429, 403) or 5xx says nothing about the URL.
    if (!res.ok) throw [400, 404, 410].includes(res.status) ? new DefiniteCertFailure(`cert fetch ${res.status}`) : new Error(`cert fetch ${res.status}`);
    const pem = await res.text();
    if (!pem.includes("-----BEGIN CERTIFICATE-----")) throw new DefiniteCertFailure("not a certificate");
    return pem;
  })();
  inflight.set(url, p);
  try {
    const pem = await p;
    if (certCache.size >= CERT_CACHE_MAX) certCache.delete(certCache.keys().next().value as string);
    certCache.set(url, pem);
    return pem;
  } catch (err) {
    if (err instanceof DefiniteCertFailure) {
      if (failedCerts.size >= FAILED_MAX) failedCerts.delete(failedCerts.keys().next().value as string);
      failedCerts.set(url, Date.now());
    }
    throw err;
  } finally {
    inflight.delete(url);
  }
}

/** For tests: forget fetched and failed certificates and the fetch budget. */
export function clearSnsCertCache() { certCache.clear(); inflight.clear(); failedCerts.clear(); fetchTimes.clear(); globalFetchTimes.length = 0; }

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
export async function verifySnsMessage(
  body: string, opts: { topicArn: string | undefined; fetchImpl?: typeof fetch; clientIp?: string },
): Promise<SnsVerdict> {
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
  // SNS signs with its own region's cert: pinned to the topic's region, so only one real host is ever fetched.
  const region = topicArn.split(":")[3];
  const regionHost = `sns.${region}.amazonaws.com`;
  if (!region || new URL(m.SigningCertURL).hostname !== regionHost) {
    return { ok: false, status: 403, reason: "signing cert is not in the topic's region" };
  }
  const algorithm = m.SignatureVersion === "1" ? "RSA-SHA1" : m.SignatureVersion === "2" ? "RSA-SHA256" : null;
  if (!algorithm) return { ok: false, status: 403, reason: "unknown signature version" };
  if (m.Type !== "Notification") {
    if (!isStr(m.Token)) return { ok: false, status: 403, reason: "no token" };
    if (!isSnsUrl(m.SubscribeURL)) return { ok: false, status: 403, reason: "subscribe URL is not on an SNS host" };
    if (new URL(m.SubscribeURL!).hostname !== regionHost) {
      return { ok: false, status: 403, reason: "subscribe URL is not in the topic's region" };
    }
  }
  let pem: string;
  try { pem = await signingCert(m.SigningCertURL, opts.fetchImpl ?? fetch, opts.clientIp ?? "unknown"); } catch (err) {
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
