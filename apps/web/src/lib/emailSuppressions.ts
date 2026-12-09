import { createServiceClient } from "@/lib/supabase/admin";
import type { EmailKind } from "@/lib/emailLog";

/**
 * Addresses we stop mailing (migration 077, T-651): a permanent bounce or a spam complaint reported by Amazon SES
 * (/api/webhooks/ses-sns writes them). Mailing a dead or complaining address again hurts every other send's delivery.
 *
 * Only bulk and nudge mail is held back; mail a person asked for or needs (sign-in links, receipts, billing,
 * approvals, the free day they claimed) still goes, so a one-off bounce can't lock anyone out.
 */
export const SUPPRESSIBLE_KINDS: ReadonlySet<EmailKind> = new Set<EmailKind>([
  "newsletter",
  "group_message",
  "night_followup",
  "nudge_never_visited",
  "nudge_come_back",
  "nudge_balance_empty",
  "hub_digest",
  "monthly_passes",
]);

const CHECK_TIMEOUT_MS = 2000;

type Client = Pick<ReturnType<typeof createServiceClient>, "from">;

/**
 * Is this address suppressed? Fails open (answers false) when the table isn't there yet (077 not run), the read
 * fails or takes over 2 s: a send is never lost to a slow check, and SES's own account suppression list still holds.
 */
export async function isSuppressed(email: string, client?: Client): Promise<boolean> {
  if (!client && !process.env.NEXT_PUBLIC_SUPABASE_URL) return false;
  try {
    const db = client ?? createServiceClient();
    const read = db.from("email_suppressions").select("email").eq("email", email.trim().toLowerCase()).limit(1);
    const timedOut = new Promise<{ data: null; error: { message: string } }>((resolve) => {
      const t = setTimeout(() => resolve({ data: null, error: { message: "timed out" } }), CHECK_TIMEOUT_MS);
      (t as { unref?: () => void }).unref?.();
    });
    const { data, error } = await Promise.race([Promise.resolve(read), timedOut]) as {
      data: unknown[] | null; error: { code?: string; message?: string } | null;
    };
    if (error) {
      if (error.code !== "42P01" && error.code !== "PGRST205") console.error("[email] suppression check failed:", error.message);
      return false;
    }
    return (data ?? []).length > 0;
  } catch (err) {
    console.error("[email] suppression check failed:", err instanceof Error ? err.message : err);
    return false;
  }
}
