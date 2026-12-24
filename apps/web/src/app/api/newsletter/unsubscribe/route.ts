import { createServiceClient } from "@/lib/supabase/admin";
import { verifyUnsubscribeToken } from "@/lib/newsletter";
import { normalizeEmail } from "@/lib/mailBlocklist";
import { emailLinkPage as page } from "@/lib/emailLinkPage";

/**
 * /api/newsletter/unsubscribe?email=…&token=… — the unsubscribe link in every newsletter, hub pulse and nudge.
 *
 * GET only shows a button (a mail scanner that opens every link changes nothing). POST unsubscribes: the button, or
 * the mail app itself (RFC 8058: `List-Unsubscribe=One-Click` posted to the List-Unsubscribe URL, no page shown, so
 * everything is read from the query). The token is an HMAC of the email, so nobody can unsubscribe someone else.
 * Idempotent.
 *
 * Stops the newsletter, the monthly hub pulse, the day-pass nudges, and the notes after nights (migration 066 holds
 * anyone in email_unsubscribes). Transactional email (door codes, approvals, billing) is unaffected.
 */
type Checked = { email: string; refused?: never } | { email?: never; refused: Response };

function checked(req: Request): Checked {
  const { searchParams } = new URL(req.url);
  const email = normalizeEmail(searchParams.get("email") ?? "");
  const token = searchParams.get("token");
  if (!email || !token) {
    return { refused: page("Invalid link", "This unsubscribe link is missing some pieces. If you're trying to stop the newsletter, reply to any issue and we'll take care of it by hand.", false) };
  }
  let valid: boolean;
  try {
    valid = verifyUnsubscribeToken(email, token);
  } catch (err) {
    // No signing key on this server: not the reader's fault, and worth the mail app trying again.
    console.error("[Unsubscribe] can't check links:", err instanceof Error ? err.message : err);
    return { refused: page("Something went wrong", "We can't check this link right now. Try again later, or reply to any newsletter and we'll take care of it by hand.", false, undefined, 503) };
  }
  if (!valid) {
    return { refused: page("Invalid link", "This unsubscribe link doesn't check out. If you're trying to stop the newsletter, reply to any issue and we'll take care of it by hand.", false) };
  }
  return { email };
}

export async function GET(req: Request) {
  const link = checked(req);
  if (link.refused) return link.refused;
  const url = new URL(req.url);
  return page(
    "Unsubscribe?",
    "This stops the RegenHub newsletter, our monthly update, visit reminders and notes after nights. Door codes and receipts still come.",
    true,
    { label: "Unsubscribe", action: `${url.pathname}${url.search}` },
  );
}

export async function POST(req: Request) {
  const link = checked(req);
  if (link.refused) return link.refused;
  const { error } = await createServiceClient()
    .from("email_unsubscribes")
    .upsert({ email: link.email, source: "link" }, { onConflict: "email" });
  if (error) {
    console.error("[Unsubscribe] upsert error:", error);
    return page("Something went wrong", "We couldn't process the unsubscribe. Try again, or reply to any newsletter and we'll sort it by hand.", false, undefined, 500);
  }
  return page(
    "You're unsubscribed",
    "You won't get the RegenHub newsletter, our monthly update, visit reminders or notes after nights anymore. Door codes and receipts still come. Change your mind any time: just reply to an old issue.",
    true,
  );
}
