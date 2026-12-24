import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { readCapped } from "@/lib/readCapped";
import { isSnsUrl, SNS_MAX_BODY, verifySnsMessage } from "@/lib/sns";
import { clientIp } from "@/lib/techne/guard";
import { parseSesEvent } from "@/lib/sesEvents";

/**
 * Amazon SNS → SES events (T-651). SNS posts here for the topic AWS_SES_SNS_TOPIC_ARN names; nothing is trusted until
 * lib/sns.ts has checked the topic, the cert's host and the signature.
 *   - SubscriptionConfirmation: we GET its SubscribeURL (an SNS host, checked) and the subscription is live.
 *   - Notification: one SES event, recorded once by SNS MessageId (migration 077 record_ses_event); a permanent bounce
 *     or a complaint suppresses the address.
 * Answers 2xx only once handled; anything else makes SNS retry (a missing table before 077 runs is a 503).
 */
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const body = await readCapped(request, SNS_MAX_BODY);
  if (body === null) return NextResponse.json({ error: "too large" }, { status: 413 });
  const verdict = await verifySnsMessage(body, { topicArn: process.env.AWS_SES_SNS_TOPIC_ARN, clientIp: clientIp(request) });
  if (!verdict.ok) {
    console.warn("[ses-sns] refused:", verdict.reason);
    return NextResponse.json({ error: verdict.status === 503 ? "unavailable" : "refused" }, { status: verdict.status });
  }
  const m = verdict.message;

  if (m.Type === "SubscriptionConfirmation") {
    if (!isSnsUrl(m.SubscribeURL)) return NextResponse.json({ error: "refused" }, { status: 403 });
    try {
      const res = await fetch(m.SubscribeURL!, { signal: AbortSignal.timeout(10_000), redirect: "error" });
      if (!res.ok) throw new Error(`SNS answered ${res.status}`);
      console.log("[ses-sns] subscription confirmed for", m.TopicArn);
      return NextResponse.json({ ok: true, confirmed: true });
    } catch (err) {
      console.error("[ses-sns] subscription confirm failed:", err instanceof Error ? err.message : err);
      return NextResponse.json({ error: "couldn't confirm" }, { status: 502 });
    }
  }
  if (m.Type === "UnsubscribeConfirmation") {
    console.warn("[ses-sns] the topic unsubscribed this endpoint:", m.TopicArn);
    return NextResponse.json({ ok: true });
  }

  const row = parseSesEvent(m.Message, m.MessageId, m.Timestamp);
  if (!row) {
    // A signed message from our topic that isn't an SES event (e.g. AWS's own test notice): nothing to record.
    return NextResponse.json({ ok: true, ignored: true });
  }
  const { data, error } = await createServiceClient().rpc("record_ses_event", row);
  if (error) {
    const missing = error.code === "42883" || error.code === "PGRST202" || error.code === "42P01";
    console.error("[ses-sns] record failed:", missing ? "migration 077 hasn't run" : error.message);
    return NextResponse.json({ error: "couldn't record" }, { status: 503 });
  }
  return NextResponse.json({ ok: true, recorded: data === true, type: row.p_event_type });
}
