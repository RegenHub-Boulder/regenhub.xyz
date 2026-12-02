/**
 * Every "Sign in with Techne" leaves a known person (T-497, Aaron 11-20: "If people sign up to a Techne account,
 * shouldn't we get their email right away?"). At the callback: read the account's email from its own PDS
 * (`com.atproto.server.getSession`, granted by the sign-in's `transition:email` scope, lib/techne/session.ts), its
 * public display name, and record them (migration 068 record_techne_sign_in): the person, the member they are (by
 * members.did, or a confirmed email matching a member with no Techne account), and a confirmed email on the
 * stay-in-touch list unless it is there already, unsubscribed, or the person said "No thanks".
 *
 * Nothing here opens the portal, a door code or billing: the member link is only for knowing who someone is. Every
 * read is best-effort: a sign-in never fails because the email or the name couldn't be read.
 */

import type { createServiceClient } from "@/lib/supabase/admin";
import { isMissingFunction } from "@/lib/onchain/invoiceKind";
import type { Session } from "./call";
import { fetchTechneProfile } from "./profile";

type Admin = ReturnType<typeof createServiceClient>;

/** The two reads run together; the sign-in's redirect waits at most the longer of the two. */
const READ_WAIT_MS = 3000;
/** The display name is only a greeting: its read is cut off sooner. */
const NAME_WAIT_MS = 1500;

export interface AccountEmail {
  email: string;
  confirmed: boolean;
}

/** Pure: getSession's answer → the account's email, if it is this DID's and looks like an address. */
export function parseAccountEmail(did: string, body: unknown): AccountEmail | null {
  const b = body as { did?: unknown; email?: unknown; emailConfirmed?: unknown } | null;
  if (!b || b.did !== did || typeof b.email !== "string") return null;
  const email = b.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 320) return null;
  return { email, confirmed: b.emailConfirmed === true };
}

/** The signed-in account's email from its own PDS, or null (scope not granted, PDS slow or down, no email). */
export async function readAccountEmail(session: Session): Promise<AccountEmail | null> {
  try {
    const res = await session.fetchHandler("/xrpc/com.atproto.server.getSession", {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(READ_WAIT_MS),
    });
    if (!res.ok) return null;
    return parseAccountEmail(session.did, await res.json());
  } catch {
    return null;
  }
}

export interface RecordedPerson {
  memberId: number | null;
  memberLink: "did" | "email" | null;
  /** This sign-in just put them on the stay-in-touch list: show the one-time "We'll send you RegenHub news" line. */
  newsletterAdded: boolean;
}

/** Save one sign-in (migration 068/076 record_techne_sign_in). Throws on a database error; callers log and carry on. */
export async function recordSignIn(
  admin: Admin,
  p: { did: string; handle: string | null; name: string | null; email: AccountEmail | null; homePds?: boolean; joinList?: boolean },
): Promise<RecordedPerson> {
  const joinList = p.joinList ?? true;
  const base = {
    p_did: p.did,
    p_handle: p.handle,
    p_name: p.name,
    p_email: p.email?.email ?? null,
    p_email_confirmed: p.email?.confirmed ?? false,
  };
  let res = await admin.rpc("record_techne_sign_in", { ...base, p_home_pds: p.homePds ?? null, p_join_list: joinList });
  // Deployed ahead of migration 076 (068's 5-arg function only). 068 joins every confirmed email to the list, so a
  // record that mustn't join it is saved unconfirmed (the next sign-in confirms it).
  if (isMissingFunction(res.error)) {
    res = await admin.rpc("record_techne_sign_in", joinList ? base : { ...base, p_email_confirmed: false });
  }
  if (res.error) throw new Error(`record_techne_sign_in: ${res.error.message}`);
  const row = (Array.isArray(res.data) ? res.data[0] : res.data) as
    | { member_id: number | null; member_link: "did" | "email" | null; newsletter_added: boolean }
    | undefined;
  return { memberId: row?.member_id ?? null, memberLink: row?.member_link ?? null, newsletterAdded: row?.newsletter_added === true };
}

/**
 * The callback's whole step: read the email and the name, then record. Never throws. `homeAccount`: the account lives
 * on the home PDS (techne.town). Home-PDS emails (confirmed or not) are usable as contact emails on RSVP lists and
 * follow-ups; `email_confirmed` still requires both the home PDS and `emailConfirmed` and gates member linking and
 * auto-adding to the newsletter list. Another server's email is recorded with `home_pds = false` and never used.
 */
export async function rememberPerson(
  admin: Admin,
  o: { did: string; handle: string | null; session: Session | null; homeAccount: boolean },
): Promise<RecordedPerson | null> {
  try {
    const [read, profile] = await Promise.all([
      o.session ? readAccountEmail(o.session) : Promise.resolve(null),
      fetchTechneProfile(o.did, { revalidate: 0, timeoutMs: NAME_WAIT_MS }).catch(() => null),
    ]);
    const email = read && { email: read.email, confirmed: read.confirmed && o.homeAccount };
    return await recordSignIn(admin, {
      did: o.did,
      handle: o.handle,
      name: profile?.displayName ?? null,
      email,
      homePds: o.homeAccount,
    });
  } catch (err) {
    console.error("[techne] recording the person failed:", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Record-on-use backfill (e.g. after an RSVP): if the signed-in person has no `techne_people` row yet, has no email
 * recorded, or (post-076) still has `home_pds` null, read their email from their current session and record it.
 * Catches sessions that predate migration 068. Never throws (logs and returns); the RSVP route runs it after the
 * response (`later`), so it never slows the RSVP. It never joins the newsletter list (see below).
 */
export async function ensurePersonEmail(
  admin: Admin,
  o: { did: string; handle: string | null; session: Session; homeAccount: boolean },
): Promise<void> {
  try {
    // `*`: before migration 076 there is no home_pds column (undefined here, so only a missing email is filled in).
    const { data, error } = await admin.from("techne_people").select("*").eq("did", o.did).maybeSingle();
    if (error) {
      console.error("[techne] checking techne_people failed:", error.message);
      return;
    }
    const row = data as { email: string | null; home_pds?: boolean | null } | null;
    if (row?.email && row.home_pds !== null) return;
    const [read, profile] = await Promise.all([
      readAccountEmail(o.session),
      row ? Promise.resolve(null) : fetchTechneProfile(o.did, { revalidate: 0, timeoutMs: NAME_WAIT_MS }).catch(() => null),
    ]);
    if (row && !read && row.home_pds !== null) return;
    const email = read && { email: read.email, confirmed: read.confirmed && o.homeAccount };
    // Never joins the list: only a sign-in shows the one-time "No thanks" line (NewsNote), so the next sign-in does it.
    await recordSignIn(admin, {
      did: o.did,
      handle: o.handle,
      name: profile?.displayName ?? null,
      email,
      homePds: o.homeAccount,
      joinList: false,
    });
  } catch (err) {
    console.error("[techne] backfilling person email failed:", err instanceof Error ? err.message : err);
  }
}

export { NEWS_NOTE_COOKIE } from "./newsNote";
