import { createServiceClient } from "@/lib/supabase/admin";
import type { EmailKind } from "@/lib/emailLog";
import { addressSuppressed, SUPPRESSIBLE_EMAIL_KINDS } from "@regenhub/shared/emailSuppressions";

/**
 * Addresses we stop mailing (migration 077, T-651): a permanent bounce or a spam complaint reported by Amazon SES
 * (/api/webhooks/ses-sns writes them). Mailing a dead or complaining address again hurts every other send's delivery.
 * The kinds and the check live in packages/shared/src/emailSuppressions.ts, so the bot applies the same rule.
 */
export const SUPPRESSIBLE_KINDS: ReadonlySet<EmailKind> = new Set<EmailKind>(SUPPRESSIBLE_EMAIL_KINDS);

type Client = Pick<ReturnType<typeof createServiceClient>, "from">;

/** Is this address suppressed? Fails open (packages/shared addressSuppressed). */
export async function isSuppressed(email: string, client?: Client): Promise<boolean> {
  if (!client && !process.env.NEXT_PUBLIC_SUPABASE_URL) return false;
  return addressSuppressed(email, async (address) =>
    (client ?? createServiceClient()).from("email_suppressions").select("email").eq("email", address).limit(1));
}
