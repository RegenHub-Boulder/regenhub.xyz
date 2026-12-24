import type { createServiceClient } from "@/lib/supabase/admin";
import { readAll } from "@/lib/supabase/readAll";

type Admin = Pick<ReturnType<typeof createServiceClient>, "from">;

/** One spelling per address: list rows, unsubscribes and signed links all compare on this. */
export const normalizeEmail = (email: string) => email.trim().toLowerCase();

const emails = (rows: { email: string }[]) => new Set(rows.map((r) => normalizeEmail(r.email)));

/** Everyone who unsubscribed (email_unsubscribes). Throws when it can't be read: never mail people who left. */
export async function readUnsubscribed(admin: Admin): Promise<Set<string>> {
  return emails(await readAll<{ email: string }>("email_unsubscribes", (f, t) =>
    admin.from("email_unsubscribes").select("email").order("email", { ascending: true }).range(f, t)));
}

/**
 * Addresses that hard-bounced or complained (email_suppressions, migration 077). Empty only when the table isn't
 * there yet; any other failed read throws, unlike the per-send check (lib/emailSuppressions.ts), which fails open.
 */
export async function readSuppressed(admin: Admin): Promise<Set<string>> {
  try {
    return emails(await readAll<{ email: string }>("email_suppressions", (f, t) =>
      admin.from("email_suppressions").select("email").order("email", { ascending: true }).range(f, t)));
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "42P01" || code === "PGRST205") return new Set();
    throw err;
  }
}

/** Everyone bulk mail must leave out: unsubscribed or suppressed. */
export async function readMailBlocklist(admin: Admin): Promise<Set<string>> {
  const [unsubscribed, suppressed] = await Promise.all([readUnsubscribed(admin), readSuppressed(admin)]);
  return new Set([...unsubscribed, ...suppressed]);
}
