import { canApproveOnSite } from "@/lib/approval";
import { createServiceClient } from "@/lib/supabase/admin";
import { PAYING_STATUSES, type StandingSubscription } from "@/lib/memberStanding";
import { isListed } from "@/lib/memberDirectory";
import { startOfDayIn } from "@/lib/series";
import { AuditAction, logAction } from "@/lib/auditLog";
import type { ApplicationStatus } from "@/lib/supabase/types";
import { approvalOf, type ApprovalRow } from "@/lib/approval";
import type { ActiveDayCode } from "@/components/portal/DayPassRedemptionHero";
import { guestWifi, type GuestWifi } from "@regenhub/shared";
import { isHubMember, readPresenceStrip, type PresenceStrip } from "@/lib/presence";

/**
 * Everything the member home (/portal) shows, as plain data: `components/portal/PortalHome.tsx` renders it and reads
 * nothing itself. Three sources fill it:
 *   - `loadPortalHome` for the signed-in member (their own rows),
 *   - `loadMemberPortalHome` for an admin viewing one real member (codes masked, every view audited),
 *   - `lib/portalFixtures.ts` for an admin viewing a kind of member (fictional, no reads at all).
 */

type Db = ReturnType<typeof createServiceClient>;

export interface PortalMember {
  id: number;
  name: string;
  member_type: string;
  pin_code: string | null;
  created_at: string;
  is_coop_member: boolean | null;
  is_admin: boolean | null;
  disabled?: boolean | null;
  day_passes_balance: number | null;
  /** The one approval: may pick any day plan (lib/approval.ts). */
  approved: boolean;
  /** Desk access, turned on by a steward: may pick a desk. */
  desk_access: boolean;
  /** When they asked about a desk from here (null = not asked). */
  desk_asked_at: string | null;
  profile_photo_url: string | null;
  bio: string | null;
  telegram_username: string | null;
  show_in_directory?: boolean | null;
  /** The profile's "what you're working on" line (migration 065). */
  working_on?: string | null;
}

export interface PortalApplication {
  status: ApplicationStatus;
  email: string;
  /** Migration 072: the member they said knows them, and the vouch. Absent before it runs. */
  known_by_member_id?: number | null;
  vouched_at?: string | null;
}

/** An application naming this member as someone who knows them, still waiting for a vouch. */
export interface VouchAsk { id: number; name: string; about: string | null }

export interface PortalSubscription {
  id: number;
  plan_key: string;
  payment_rail: "stripe" | "onchain" | "subsidized";
  wallet_id: number | null;
  monthly_cents: number;
  net_cents: number | null;
  status: string;
  cancel_at_period_end: boolean;
  current_period_end: string | null;
  past_due_since: string | null;
  discount_cents: number | null;
  pending_plan_key?: string | null;
  pending_plan_at?: string | null;
  pending_plan_from?: string | null;
  /** Subsidized rail only (migration 083): a date the hub looks at the subsidy again. */
  subsidy_review_on?: string | null;
}

export interface PortalOnchainInvoice {
  id: number;
  amount_cents: number;
  amount_usdc_micros: number;
  due_at: string;
  status: string;
  submitted_tx_hash: string | null;
  coupon_code?: string | null;
  coupon_discount_cents?: number;
}

export interface PortalHomeView {
  nowMs: number;
  /** The sign-in email (the not-a-member screen shows it); null for a synthetic one. */
  userEmail: string | null;
  member: PortalMember | null;
  application: PortalApplication | null;
  freeDayClaim: { claimed_date: string; status: string } | null;
  interestSignupAt: string | null;
  subscription: PortalSubscription | null;
  askDirectory: boolean;
  /** Applications naming this member, waiting for their "I know them". */
  vouchAsks: VouchAsk[];
  /** Whether they vouch from here (a co-op member, migration 074); otherwise from the card in the members' chat. */
  vouchHere: boolean;
  onchainWallet: { address: string; verification_method: string } | null;
  onchainInvoice: PortalOnchainInvoice | null;
  idleWallet: { id: number; address: string } | null;
  hereNowCount: number;
  installPromptEligible: boolean;
  /** A day-pass member's code live right now (the hero shows it; it also opens Hub Essentials on a visit day). */
  dayCode: ActiveDayCode | null;
  /**
   * The guest Wi-Fi for Hub Essentials (T-538): only for someone approved and not disabled (approved as a member, a desk
   * or hub friend, a free day approved and not yet used) or with a live day code (they're here). Null otherwise, or
   * when the env doesn't set it.
   */
  guestWifi?: GuestWifi | null;
  /** "In the hub today" (T-663, lib/presence.ts): for a hub member once migration 080 runs; null otherwise. */
  presence?: PresenceStrip | null;
  /** Set only in a preview: the controls render disabled, the client fetches nothing of its own. */
  preview?: boolean;
}

const WIFI_MEMBER_TYPES = new Set(["cold_desk", "hot_desk", "hub_friend"]);

/** Pure: may this portal home show the guest Wi-Fi? Approved (Aaron, 11-30: "when someone is approved for free day pass or if
 * they're in the same place") and not disabled. */
export function mayShowGuestWifi(
  member: Pick<PortalMember, "approved" | "member_type" | "disabled"> | null,
  freeDayClaim: { status: string } | null,
  dayCode: ActiveDayCode | null,
): boolean {
  if (!member || member.disabled) return false;
  // A free day counts while approved and unused ("reserved"); once used, only its live code does (a used free day
  // stays "activated" for good, so it can't count by itself).
  return member.approved || WIFI_MEMBER_TYPES.has(member.member_type) || !!dayCode || freeDayClaim?.status === "reserved";
}

/** What a preview shows in place of any door code: never a real one. */
export const PLACEHOLDER_CODE = "000000";

/**
 * The reads behind the member home, for one member (or none: an applicant, a newcomer). `own` reads the member's own
 * rows (the signed-in user's RLS client, or the service client for an admin's view); `service` reads what RLS hides.
 * Read-only: nothing here writes.
 */
export async function loadPortalHome(
  db: { own: Db; service: Db },
  who: { member: PortalMember | null; application: PortalApplication | null; userId: string | null; userEmail: string | null },
  nowMs: number,
): Promise<PortalHomeView> {
  const { own, service } = db;
  const { member } = who;
  const nowIso = new Date(nowMs).toISOString();

  // Free day claim for a day-pass member (often made from a free day). Service client: not in the typed RLS schema.
  let freeDayClaim: PortalHomeView["freeDayClaim"] = null;
  if (member?.member_type === "day_pass" && who.userId) {
    const { data } = await service
      .from("free_day_claims")
      .select("id, claimed_date, status")
      .eq("supabase_user_id", who.userId)
      .in("status", ["pending", "reserved", "activated", "expired"])
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    freeDayClaim = data ? { claimed_date: data.claimed_date, status: data.status } : null;
  }

  // The original interest signup (if any) for the funnel-continuity line.
  let interestSignupAt: string | null = null;
  if (member) {
    const { data } = await own
      .from("interests")
      .select("created_at")
      .eq("member_id", member.id)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    interestSignupAt = data?.created_at ?? null;
  }

  let subscription: PortalSubscription | null = null;
  if (member) {
    const { data } = await own
      .from("subscriptions")
      .select("id, payment_rail, wallet_id, plan_key, monthly_cents, net_cents, status, cancel_at_period_end, current_period_end, past_due_since, discount_cents, pending_plan_key, pending_plan_at, pending_plan_from, subsidy_review_on")
      .eq("member_id", member.id)
      // `incomplete` is the first-payment state for a self-serve on-chain membership. It must render the
      // invoice/payment card even though no access is granted until the transfer is credited.
      .in("status", ["active", "trialing", "past_due", "incomplete"])
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    subscription = data;
  }

  // Every paying row, for standing (lib/memberStanding.ts). Not `subscription` above: that is only the newest row, and
  // a newer `incomplete` checkout would hide the active plan under it (T-771).
  let paying: StandingSubscription[] = [];
  if (member && !member.disabled) {
    const { data, error } = await own
      .from("subscriptions")
      .select("status, monthly_cents")
      .eq("member_id", member.id)
      .in("status", PAYING_STATUSES);
    if (error) console.error("[portal] paying subscriptions read failed:", error.message);
    // On a failed read, the newest row (already read) is the best we know, rather than "no plan".
    paying = error ? (subscription ? [subscription] : []) : ((data ?? []) as StandingSubscription[]);
  }

  // Ask once whether to be in the member directory (lib/memberDirectory.ts), of a member who could be listed.
  const askDirectory = !!member && member.show_in_directory == null && !member.disabled
    && isListed({ ...member, show_in_directory: true } as Parameters<typeof isListed>[0], paying);

  // Who named this member on their application and is still waiting for a vouch. Before 072 the column is missing:
  // nothing to ask.
  let vouchAsks: VouchAsk[] = [];
  if (member && !member.disabled) {
    const { data } = await service.from("applications").select("id, name, about")
      .eq("known_by_member_id", member.id).eq("status", "pending").is("vouched_at", null)
      .order("created_at", { ascending: true }).limit(5);
    vouchAsks = (data ?? []) as VouchAsk[];
  }

  let onchainWallet: PortalHomeView["onchainWallet"] = null;
  let onchainInvoice: PortalOnchainInvoice | null = null;
  if (subscription?.payment_rail === "onchain") {
    const [walletResult, invoiceResult] = await Promise.all([
      subscription.wallet_id
        ? service.from("member_wallets").select("address, verification_method").eq("id", subscription.wallet_id).is("revoked_at", null).maybeSingle()
        : Promise.resolve({ data: null }),
      service.from("onchain_invoices")
        .select("id, amount_cents, amount_usdc_micros, due_at, status, submitted_tx_hash, coupon_code, coupon_discount_cents")
        .eq("subscription_id", subscription.id)
        .in("status", ["open", "submitted", "detected", "exception"])
        .order("due_at", { ascending: true }).limit(1).maybeSingle(),
    ]);
    onchainWallet = walletResult.data;
    onchainInvoice = invoiceResult.data;
  }

  // A wallet can stay linked with no crypto membership behind it (a canceled membership, a card member, a test
  // account). Show it so it can be removed.
  let idleWallet: PortalHomeView["idleWallet"] = null;
  if (member && subscription?.payment_rail !== "onchain") {
    const { data } = await own
      .from("member_wallets")
      .select("id, address")
      .eq("member_id", member.id)
      .is("revoked_at", null)
      .maybeSingle();
    idleWallet = data;
  }

  // "In today" on the door panel: distinct members who unlocked since midnight at the hub (service client:
  // access_logs RLS hides other members from the signed-in one).
  const { data: hereNowRows } = await service
    .from("access_logs")
    .select("member_id")
    .eq("result", "granted")
    .gte("created_at", startOfDayIn("America/Denver").toISOString())
    .not("member_id", "is", null);
  const hereNowCount = new Set(((hereNowRows ?? []) as { member_id: number }[]).map((r) => r.member_id)).size;

  // Install-prompt eligibility: don't nag first-time visitors before they've used the space once. Eligible iff they
  // have a granted access_log entry OR their account is at least a day old.
  let installPromptEligible = false;
  if (member) {
    if (nowMs - new Date(member.created_at).getTime() > 24 * 60 * 60 * 1000) {
      installPromptEligible = true;
    } else {
      const { data: ownEntry } = await service
        .from("access_logs")
        .select("id")
        .eq("member_id", member.id)
        .eq("result", "granted")
        .limit(1)
        .maybeSingle();
      installPromptEligible = !!ownEntry;
    }
  }

  // A day-pass member's code live right now: the hero shows it, and it marks a visit day.
  let dayCode: ActiveDayCode | null = null;
  if (member?.member_type === "day_pass") {
    const { data } = await service
      .from("day_codes")
      .select("code, expires_at")
      .eq("member_id", member.id)
      .eq("is_active", true)
      .gt("expires_at", nowIso)
      .order("expires_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    dayCode = data;
  }

  // Who's in the hub today, for a hub member (the same rule as the wall). Null before 080 runs or on a failed read.
  const presence = member && isHubMember(member, paying)
    ? await readPresenceStrip(service, member.id, new Date(nowMs))
    : null;

  return {
    nowMs,
    userEmail: who.userEmail,
    member,
    application: who.application,
    freeDayClaim,
    interestSignupAt,
    subscription,
    askDirectory,
    vouchAsks,
    vouchHere: canApproveOnSite(member),
    onchainWallet,
    onchainInvoice,
    idleWallet,
    hereNowCount,
    installPromptEligible,
    dayCode,
    guestWifi: mayShowGuestWifi(member, freeDayClaim, dayCode) ? guestWifi() : null,
    presence,
  };
}

/**
 * One real member's home as they see it, for an admin (lib/viewAs.ts): the same reads, through the service client,
 * then every code masked (their door PIN and any live day code become PLACEHOLDER_CODE) and the view audited
 * (`portal_viewed_as`, target the member). Null when there is no such member.
 */
export async function loadMemberPortalHome(memberId: number, adminMemberId: number, nowMs: number): Promise<PortalHomeView | null> {
  const service = createServiceClient();
  const { data: member } = await service.from("members").select("*").eq("id", memberId).maybeSingle();
  if (!member) return null;
  const { data: application } = member.supabase_user_id
    ? await service.from("applications").select("*")
      .eq("supabase_user_id", member.supabase_user_id).order("created_at", { ascending: false }).limit(1).maybeSingle()
    : { data: null };

  // Audit before anything is shown: no row, no view.
  const audit = await logAction({
    action: AuditAction.PORTAL_VIEWED_AS,
    actorMemberId: adminMemberId,
    target: { table: "members", id: memberId },
    payload: {},
  }, service);
  if (!audit.ok) throw new Error(`Couldn't record the view: ${audit.reason ?? "unknown"}`);

  const view = await loadPortalHome(
    { own: service, service },
    { member: toPortalMember(member), application, userId: member.supabase_user_id ?? null, userEmail: member.email ?? null },
    nowMs,
  );
  return maskCodes({ ...view, preview: true });
}

type PortalMemberRow = Omit<PortalMember, "approved" | "desk_access" | "desk_asked_at"> & ApprovalRow;

/** Only the fields the home uses, copied one by one, so a wider `select("*")` can't carry more into the view. */
export function toPortalMember(row: PortalMemberRow): PortalMember {
  const approval = approvalOf(row);
  return {
    id: row.id,
    name: row.name,
    member_type: row.member_type,
    pin_code: row.pin_code,
    created_at: row.created_at,
    is_coop_member: row.is_coop_member,
    is_admin: row.is_admin,
    disabled: row.disabled,
    day_passes_balance: row.day_passes_balance,
    approved: approval.member,
    desk_access: approval.desk,
    desk_asked_at: approval.deskAskedAt,
    profile_photo_url: row.profile_photo_url,
    bio: row.bio,
    telegram_username: row.telegram_username,
    show_in_directory: row.show_in_directory,
    working_on: row.working_on,
  };
}

/** A preview never carries a real door code: the PIN and a live day code become the placeholder. */
export function maskCodes(view: PortalHomeView): PortalHomeView {
  return {
    ...view,
    member: view.member ? { ...view.member, pin_code: view.member.pin_code ? PLACEHOLDER_CODE : null } : null,
    dayCode: view.dayCode ? { code: PLACEHOLDER_CODE, expires_at: view.dayCode.expires_at } : null,
  };
}
