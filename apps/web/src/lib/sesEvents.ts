/**
 * One Amazon SES event (the JSON inside an SNS Notification), boiled down to the row migration 077's record_ses_event
 * writes (T-651). Pure. Metadata only: no subject, body, or link query string (a click on a sign-in or unsubscribe
 * link must not put its token in the table).
 *
 * Configuration-set event publishing sends `eventType`; identity notifications send `notificationType`. Both read.
 * https://docs.aws.amazon.com/ses/latest/dg/event-publishing-retrieving-sns-contents.html
 */

export type SesEventType =
  | "send" | "delivery" | "open" | "click" | "bounce" | "complaint" | "reject" | "rendering_failure"
  | "delivery_delay" | "subscription";

const TYPES: Record<string, SesEventType> = {
  Send: "send",
  Delivery: "delivery",
  Open: "open",
  Click: "click",
  Bounce: "bounce",
  Complaint: "complaint",
  Reject: "reject",
  "Rendering Failure": "rendering_failure",
  RenderingFailure: "rendering_failure",
  DeliveryDelay: "delivery_delay",
  Subscription: "subscription",
};

export interface SesEventRow {
  p_sns_message_id: string;
  p_provider_id: string | null;
  p_event_type: SesEventType;
  p_recipient: string | null;
  p_kind: string | null;
  p_occurred_at: string;
  p_link_url: string | null;
  p_bounce_type: string | null;
  p_summary: Record<string, string>;
  p_suppress: string[];
  p_suppress_reason: "bounce" | "complaint" | null;
  p_detail: string | null;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? v as Obj : {});
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const cut = (v: unknown, n: number): string | null => { const s = str(v); return s ? s.replace(/\s+/g, " ").slice(0, n) : null; };
const emailOf = (v: unknown): string | null => {
  // "Name <a@b>" or a bare address.
  const s = str(v);
  if (!s) return null;
  const m = s.match(/<([^>]+)>/);
  const e = (m ? m[1] : s).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+$/.test(e) ? e : null;
};
const addresses = (list: unknown, key: string): string[] =>
  (Array.isArray(list) ? list : []).map((r) => emailOf(key ? obj(r)[key] : r)).filter((e): e is string => !!e);

/** A clicked link without its query string or fragment (where tokens live). Non-http(s) links are dropped. */
export function safeLink(raw: unknown): string | null {
  const s = str(raw);
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return `${u.origin}${u.pathname}`.slice(0, 1000);
  } catch {
    return null;
  }
}

/** The row to record, or null for a message that isn't an SES event. */
export function parseSesEvent(message: string, snsMessageId: string, snsTimestamp?: string): SesEventRow | null {
  let e: Obj;
  try { e = obj(JSON.parse(message)); } catch { return null; }
  const rawType = str(e.eventType) ?? str(e.notificationType);
  const type = rawType ? TYPES[rawType] : undefined;
  if (!type) return null;
  const mail = obj(e.mail);
  const kindTag = obj(mail.tags).kind;
  const kind = Array.isArray(kindTag) ? cut(kindTag[0], 60) : cut(kindTag, 60);
  const destination = addresses(mail.destination, "");

  const detailKey = type === "rendering_failure" ? "failure" : type === "delivery_delay" ? "deliveryDelay" : type;
  const d = obj(e[detailKey]);
  const summary: Record<string, string> = {};
  const put = (k: string, v: string | null) => { if (v) summary[k] = v; };

  let recipients: string[] = [];
  let link: string | null = null;
  let bounceType: string | null = null;
  let suppress: string[] = [];
  let reason: SesEventRow["p_suppress_reason"] = null;
  let detail: string | null = null;

  switch (type) {
    case "delivery":
      recipients = addresses(d.recipients, "");
      put("smtp_response", cut(d.smtpResponse, 200));
      break;
    case "open":
      put("user_agent", cut(d.userAgent, 200));
      break;
    case "click":
      link = safeLink(d.link);
      put("user_agent", cut(d.userAgent, 200));
      break;
    case "bounce": {
      recipients = addresses(d.bouncedRecipients, "emailAddress");
      bounceType = cut(d.bounceType, 40);
      put("bounce_subtype", cut(d.bounceSubType, 60));
      const first = obj(Array.isArray(d.bouncedRecipients) ? d.bouncedRecipients[0] : null);
      detail = cut(first.diagnosticCode, 200) ?? cut(d.bounceSubType, 200);
      put("diagnostic", detail);
      if (bounceType === "Permanent") { suppress = recipients.length ? recipients : destination; reason = "bounce"; }
      break;
    }
    case "complaint":
      recipients = addresses(d.complainedRecipients, "emailAddress");
      put("feedback_type", cut(d.complaintFeedbackType, 60));
      detail = cut(d.complaintFeedbackType, 200) ?? "complaint";
      suppress = recipients.length ? recipients : destination;
      reason = "complaint";
      break;
    case "reject":
      put("reason", cut(d.reason, 200));
      break;
    case "rendering_failure":
      put("error", cut(d.errorMessage, 200));
      break;
    case "delivery_delay":
      recipients = addresses(d.delayedRecipients, "emailAddress");
      put("delay_type", cut(d.delayType, 60));
      break;
    default:
      break;
  }

  const occurredAt = str(d.timestamp) ?? str(mail.timestamp) ?? str(snsTimestamp) ?? new Date().toISOString();
  return {
    p_sns_message_id: snsMessageId,
    p_provider_id: cut(mail.messageId, 200),
    p_event_type: type,
    p_recipient: recipients[0] ?? destination[0] ?? null,
    p_kind: kind,
    p_occurred_at: Number.isNaN(Date.parse(occurredAt)) ? new Date().toISOString() : occurredAt,
    p_link_url: link,
    p_bounce_type: bounceType,
    p_summary: summary,
    p_suppress: suppress,
    p_suppress_reason: reason,
    p_detail: detail,
  };
}
