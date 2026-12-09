import { Resend } from "resend";
import {
  defaultEmailFrom as defaultFrom,
  defaultEmailReplyTo as defaultReplyTo,
  sesConfigFromEnv,
  sesSendEmail,
} from "@regenhub/shared";

// Bot-side send. The templates are the web app's own, from @regenhub/shared (packages/shared/src/freeDayEmails.ts),
// so the two can't drift. The service is EMAIL_PROVIDER, as in the web app: "resend" (default) or "ses" (Amazon SES
// v2, the shared sender in packages/shared/src/ses.ts).

let resendClient: Resend | null = null;

function getResend(): Resend | null {
  if (!process.env.RESEND_API_KEY) return null;
  if (!resendClient) resendClient = new Resend(process.env.RESEND_API_KEY);
  return resendClient;
}

export interface SendEmailInput {
  /** For the email log (migration 069): same kinds as the web app's lib/emailLog.ts EMAIL_KINDS. */
  kind: "free_day_approved" | "membership_approved";
  to: string;
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
}

interface Outcome { id: string | null; error: string | null }
interface Mail { from: string; to: string; subject: string; html: string; text: string; replyTo: string; kind: string }

/** The service EMAIL_PROVIDER names, or null when unknown. */
export function botEmailProvider(): "resend" | "ses" | null {
  const name = (process.env.EMAIL_PROVIDER || "resend").trim().toLowerCase();
  return name === "resend" || name === "ses" ? name : null;
}

type Logger = (input: SendEmailInput, provider: string, result: Outcome) => Promise<void>;

/**
 * One row in email_log per send, as the web app's sendEmailDetailed writes (metadata only, never the body). Never
 * throws; before migration 069 runs the table is missing and this does nothing.
 */
const logEmail: Logger = async (input, provider, result) => {
  try {
    const { db } = await import("./db/supabase.js");
    const insert = db.from("email_log").insert({
      email: input.to.trim().toLowerCase(),
      kind: input.kind,
      subject: input.subject.slice(0, 300),
      provider,
      provider_id: result.id,
      status: result.error ? "failed" : "sent",
      error: result.error ? result.error.replace(/\s+/g, " ").slice(0, 200) : null,
    });
    // Bounded: the mail has gone; a slow database must not hold up the bot.
    const timedOut = new Promise<{ error: { code?: string; message: string } }>((resolve) =>
      setTimeout(() => resolve({ error: { message: "timed out" } }), 2000).unref());
    const { error } = await Promise.race([Promise.resolve(insert), timedOut]) as { error: { code?: string; message: string } | null };
    if (error && error.code !== "42P01" && error.code !== "PGRST205") console.error("[email log] write failed:", error.message);
  } catch (err) {
    console.error("[email log] write failed:", err instanceof Error ? err.message : err);
  }
};

async function viaResend(mail: Mail): Promise<Outcome | null> {
  const resend = getResend();
  if (!resend) return null;
  try {
    const { data, error } = await resend.emails.send({
      from: mail.from, to: mail.to, subject: mail.subject, html: mail.html, text: mail.text, replyTo: mail.replyTo,
    });
    if (error) return { id: null, error: error.message ?? "send failed" };
    return { id: data?.id ?? null, error: null };
  } catch (err) {
    return { id: null, error: err instanceof Error ? err.message : "send failed" };
  }
}

async function viaSes(mail: Mail, fetchImpl?: typeof fetch): Promise<Outcome | null> {
  const config = sesConfigFromEnv();
  if (!config) return null;
  const r = await sesSendEmail(config, { ...mail, tags: { kind: mail.kind } }, fetchImpl);
  return r.ok ? { id: r.id ?? null, error: null } : { id: null, error: r.error ?? "send failed" };
}

/** Send one email. Answers whether it went; never throws. `deps` is for tests (the network edge and the log). */
export async function sendEmail(input: SendEmailInput, deps: { fetch?: typeof fetch; log?: Logger } = {}): Promise<boolean> {
  const provider = botEmailProvider();
  if (!provider) {
    console.error(`[email] unknown EMAIL_PROVIDER "${process.env.EMAIL_PROVIDER}" — skipping send`);
    return false;
  }
  const mail: Mail = {
    from: defaultFrom(),
    to: input.to,
    subject: input.subject,
    html: input.html,
    text: input.text ?? input.html.replace(/<[^>]+>/g, ""),
    replyTo: input.replyTo ?? defaultReplyTo(),
    kind: input.kind,
  };
  const outcome = provider === "ses" ? await viaSes(mail, deps.fetch) : await viaResend(mail);
  if (!outcome) {
    console.warn(`[email] ${provider === "ses" ? "AWS_SES_ACCESS_KEY_ID / AWS_SES_SECRET_ACCESS_KEY" : "RESEND_API_KEY"} not set — skipping send`);
    return false;
  }
  if (outcome.error) console.error(`[email] ${provider} send error:`, outcome.error);
  await (deps.log ?? logEmail)(input, provider, outcome);
  return !outcome.error;
}
