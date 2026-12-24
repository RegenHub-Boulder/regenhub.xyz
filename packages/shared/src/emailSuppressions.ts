/**
 * Which emails a suppressed address no longer gets, and the check itself: one copy for the web app
 * (apps/web/src/lib/emailSuppressions.ts) and the bot (apps/bot/src/email.ts). The addresses are rows in
 * email_suppressions (migration 077): a permanent bounce or a spam complaint reported by Amazon SES.
 *
 * Only bulk and nudge mail is held back; mail a person asked for or needs (sign-in links, receipts, billing,
 * approvals, the free day they claimed) still goes, so a one-off bounce can't lock anyone out.
 */
export const SUPPRESSIBLE_EMAIL_KINDS = [
  "newsletter",
  "group_message",
  "night_followup",
  "nudge_never_visited",
  "nudge_come_back",
  "nudge_balance_empty",
  "hub_digest",
  "monthly_passes",
] as const;

export function isSuppressibleKind(kind: string): boolean {
  return (SUPPRESSIBLE_EMAIL_KINDS as readonly string[]).includes(kind);
}

/** What the email log says when a send was held back. */
export const SUPPRESSED_ERROR = "Not sent: this address bounced or marked our mail as spam";

const CHECK_TIMEOUT_MS = 2000;

/** The one read this needs, so each app passes its own Supabase client (lazily, so making it can fail soft too). */
type ReadSuppression = (email: string) => PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>;

/**
 * Is this address suppressed? Fails open (answers false) when the table isn't there yet (077 not run), the read
 * fails or takes over 2 s: a send is never lost to a slow check, and SES's own account suppression list still holds.
 */
export async function addressSuppressed(email: string, read: ReadSuppression): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timedOut = new Promise<{ data: null; error: { code?: string; message: string } }>((resolve) => {
      timer = setTimeout(() => resolve({ data: null, error: { message: "timed out" } }), CHECK_TIMEOUT_MS);
    });
    const { data, error } = await Promise.race([Promise.resolve(read(email.trim().toLowerCase())), timedOut]);
    if (error) {
      if (error.code !== "42P01" && error.code !== "PGRST205") console.error("[email] suppression check failed:", error.message);
      return false;
    }
    return Array.isArray(data) && data.length > 0;
  } catch (err) {
    console.error("[email] suppression check failed:", err instanceof Error ? err.message : err);
    return false;
  } finally {
    clearTimeout(timer);
  }
}
