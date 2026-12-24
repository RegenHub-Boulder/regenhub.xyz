import { vi } from "vitest";
import type { PgDb } from "../pgDb";

/**
 * For the bulk-mail routes: the real send path (lib/email.ts → SES v2 client) with only the network faked. Every
 * request to SES is kept as the mail it carries; `answer` decides what SES says. Any other fetch fails the test's
 * assertions by landing in `other`.
 */
export interface SentMail { to: string; subject: string; html: string; text: string; headers: Record<string, string> }

export function fakeSes() {
  const net = {
    mails: [] as SentMail[],
    other: [] as string[],
    /** SES's answer to the nth request (0-based); default: accepted. */
    answer: null as null | ((mail: SentMail, n: number) => Response | Promise<Response>),
  };
  vi.stubEnv("EMAIL_PROVIDER", "ses");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://db.regenhub.test"); // turns the per-send suppression check on
  vi.stubEnv("EMAIL_FROM", "RegenHub <hello@regenhub.test>");
  vi.stubEnv("AWS_SES_ACCESS_KEY_ID", "AKIATESTONLY");
  vi.stubEnv("AWS_SES_SECRET_ACCESS_KEY", "test-only-secret");
  vi.stubEnv("NEWSLETTER_UNSUBSCRIBE_SECRET", "test-unsub-secret");
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://regenhub.test");
  vi.stubEnv("CRON_SECRET", "test-cron-secret");
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://email.us-east-2.amazonaws.com/")) { net.other.push(url); return new Response("{}", { status: 404 }); }
    const body = JSON.parse(String(init?.body));
    const simple = body.Content.Simple;
    const mail: SentMail = {
      to: body.Destination.ToAddresses[0], subject: simple.Subject.Data, html: simple.Body.Html.Data, text: simple.Body.Text.Data,
      headers: Object.fromEntries((simple.Headers ?? []).map((h: { Name: string; Value: string }) => [h.Name, h.Value])),
    };
    net.mails.push(mail);
    return net.answer ? net.answer(mail, net.mails.length - 1) : accepted(net.mails.length);
  }));
  return net;
}

export const accepted = (n: number) => new Response(JSON.stringify({ MessageId: `ses-${n}` }), { status: 200 });
/** SES refused the message: definitely not sent. */
export const rejected = () => new Response(JSON.stringify({ message: "Email address is not verified." }), { status: 400, headers: { "x-amzn-ErrorType": "MessageRejected" } });
/** SES may or may not have taken it. */
export const unclear = () => new Response(JSON.stringify({ message: "Service unavailable" }), { status: 503, headers: { "x-amzn-ErrorType": "InternalFailure" } });

export const cronRequest = (path: string) =>
  new Request(`https://regenhub.test${path}`, { method: "POST", headers: { Authorization: "Bearer test-cron-secret" } });

/** The same database, with every read of `table` failing (a dropped connection, a timeout). */
export function failingReads(db: PgDb, table: string) {
  const error = { code: "57014", message: "canceling statement due to statement timeout" };
  const broken: object = new Proxy({}, {
    get: (_t, k) => (k === "then" ? (resolve: (r: unknown) => unknown) => Promise.resolve({ data: null, count: null, error }).then(resolve) : () => broken),
  });
  return new Proxy(db, { get: (t, k) => (k === "from" ? (name: string) => (name === table ? broken : t.from(name)) : (t as never)[k]) });
}
