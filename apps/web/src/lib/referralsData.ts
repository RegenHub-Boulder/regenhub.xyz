/**
 * Reads and writes for referrals (T-662, migration 079; the rules are pure in lib/referrals.ts).
 *
 * Everything runs on the service client: the three tables are service-role only. A member is answered with their own
 * code, their own referrals (names and progress, never an email), their own warm invites, and the leaderboard's
 * counts. Only the admin ledger carries emails.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { NextResponse } from "next/server";
import type { createServiceClient } from "@/lib/supabase/admin";
import { readAll } from "@/lib/supabase/readAll";
import type { Marker } from "@/lib/memberMarks";
import { PAYING_STATUSES, isMemberInStanding } from "@/lib/memberStanding";
import { AuditAction, logAction } from "@/lib/auditLog";
import {
  CREDIT_MONTHS, CREDIT_RATE_BPS, DRI_STEPS, WARM_LIMIT, WARM_STATUSES, codeCandidates, creditFor, driDoneCount,
  driStep, leaderboard, normalizeCode, REFERRAL_COOKIE, REFERRAL_COOKIE_MAX_AGE, referralCookieRaw, toCsv,
  type Credit, type CreditSub, type DriColumn, type LeaderRow, type ReferralStatus, type WarmStatus,
} from "@/lib/referrals";

type Admin = ReturnType<typeof createServiceClient>;
type DbError = { code?: string; message?: string } | null | undefined;

export const REFERRALS_PATH = "/portal/referrals";
export const siteBase = () => (process.env.NEXT_PUBLIC_SITE_URL?.trim() || "https://regenhub.xyz").replace(/\/+$/, "");

/** Migration 079 hasn't run here yet (a table or function missing). */
export const referralsNotReady = (e: DbError) =>
  !!e && ["42P01", "42883", "PGRST202", "PGRST205"].includes(e.code ?? "");

export class ReferralsNotReady extends Error {
  constructor() { super("Referrals start once migration 079 runs."); }
}
const check = (e: DbError) => {
  if (!e) return;
  if (referralsNotReady(e)) throw new ReferralsNotReady();
  throw Object.assign(new Error(e.message ?? "database error"), { code: e.code });
};

export interface ReferralRow {
  id: number;
  referrer_member_id: number;
  referred_email: string;
  referred_name: string | null;
  referred_member_id: number | null;
  source: string;
  status: ReferralStatus;
  attributed_at: string;
  converted_at: string | null;
  credit_rate_bps: number;
  credit_months: number;
  dri_welcomed_at: string | null;
  dri_door_code_at: string | null;
  dri_profile_at: string | null;
  dri_chat_at: string | null;
  dri_first_event_at: string | null;
  notes: string | null;
}

// ---------- Codes ----------

/** The member's code, made on first ask from their first name (then with an initial, then numbered, until free). */
export async function ensureReferralCode(admin: Admin, member: { id: number; name: string }): Promise<string> {
  const own = async () => {
    const { data, error } = await admin.from("member_referral_codes").select("code").eq("member_id", member.id).maybeSingle();
    check(error);
    return (data as { code: string } | null)?.code ?? null;
  };
  const have = await own();
  if (have) return have;
  for (const code of codeCandidates(member.name)) {
    const { error } = await admin.from("member_referral_codes").insert({ member_id: member.id, code });
    if (!error) return code;
    if (error.code !== "23505") check(error);
    // Taken: by this member in a request that just landed (keep theirs), or by someone else (try the next).
    const raced = await own();
    if (raced) return raced;
  }
  throw new Error("no free referral code");
}

// ---------- Capture ----------

// ---------- The link's cookie ----------

/**
 * `rh_ref` carries the code and when the link was followed, signed, so record_referral can tell who we knew before
 * the visit and nobody can backdate a visit.
 *
 * Keys, most-preferred first (as lib/newsletter.ts unsubscribeSecrets): `REFERRAL_COOKIE_SECRET`, its own secret, so
 * rotating the database key doesn't void 30 days of links; then the service-role key, which still checks cookies set
 * before the new secret was. The first signs, any of them verifies. With neither (tests, a bare dev run) a random key
 * per process, so cookies last that run.
 */
const processKey = randomBytes(32);
let warned = false;
function cookieSecrets(): (string | Buffer)[] {
  const secrets = [process.env.REFERRAL_COOKIE_SECRET, process.env.SUPABASE_SERVICE_ROLE_KEY].filter((s): s is string => !!s);
  if (secrets.length) return secrets;
  // Said once, at first use (not at build, where runtime secrets are absent by design).
  if (!warned && process.env.NODE_ENV === "production") {
    warned = true;
    console.error("[referrals] REFERRAL_COOKIE_SECRET and SUPABASE_SERVICE_ROLE_KEY are unset: referral cookies won't survive a restart");
  }
  return [processKey];
}
const sign = (payload: string, secret: string | Buffer) => {
  const key = createHmac("sha256", secret).update("referral-cookie").digest();
  return createHmac("sha256", key).update(payload).digest("hex").slice(0, 32);
};

export function referralCookieValue(code: string, visitedAt = new Date()): string {
  const payload = `${code}.${Math.floor(visitedAt.getTime() / 1000)}`;
  return `${payload}.${sign(payload, cookieSecrets()[0])}`;
}

/** The code and visit time from a signed cookie value; null if it's malformed, tampered with, or older than the cookie. */
export function readReferralCookie(raw: string | null, now = new Date()): { code: string; visitedAt: Date } | null {
  const m = /^([a-z0-9-]{2,32})\.(\d{1,12})\.([0-9a-f]{32})$/.exec(raw ?? "");
  if (!m) return null;
  const code = normalizeCode(m[1]);
  const given = Buffer.from(m[3]);
  const signed = cookieSecrets().some((secret) => timingSafeEqual(Buffer.from(sign(`${m[1]}.${m[2]}`, secret)), given));
  if (!code || !signed) return null;
  const visitedAt = new Date(Number(m[2]) * 1000);
  const age = now.getTime() - visitedAt.getTime();
  if (age < -5 * 60_000 || age > REFERRAL_COOKIE_MAX_AGE * 1000) return null;
  return { code, visitedAt };
}

/**
 * A free-day claim or application just saved: if the browser carries a referral cookie, record who brought them.
 * Never throws and never fails the caller; never overwrites a first referrer (record_referral, migration 079).
 * Returns whether the cookie is done with (recorded, refused, or not valid): the caller then clears it
 * (`clearReferralCookie`), so a shared device doesn't go on crediting one member. A failed write keeps it for next time.
 */
export async function recordReferralFromRequest(
  admin: Admin, req: Request, person: { email: string; name: string | null; source: "free_day" | "application" },
): Promise<boolean> {
  const raw = referralCookieRaw(req.headers.get("cookie"));
  if (!raw) return false;
  const ref = readReferralCookie(raw);
  if (!ref) return true;
  try {
    const { error } = await admin.rpc("record_referral", {
      p_code: ref.code, p_email: person.email, p_name: person.name, p_source: person.source,
      p_visited_at: ref.visitedAt.toISOString(),
    });
    if (!error) return true;
    console.error("[referrals] record failed:", error.message);
  } catch (err) {
    console.error("[referrals] record failed:", err);
  }
  return false;
}

/** The referral cookie has been used: drop it from this response. */
export function clearReferralCookie<T extends NextResponse>(response: T, used: boolean): T {
  if (used) response.cookies.set(REFERRAL_COOKIE, "", { path: "/", maxAge: 0, httpOnly: true, sameSite: "lax" });
  return response;
}

export interface ResolvedReferrer {
  id: number;
  name: string;
  firstName: string;
  code: string;
}

/**
 * Resolve a signed `rh_ref` cookie to the non-disabled member in standing (or co-op) who sent it, for showing
 * "Referred by …". Never approves anything: codes are first names, so anyone can follow one. Fails soft (null) on
 * invalid/expired cookies, lapsed/disabled referrers, or pre-079 databases.
 */
export async function resolveReferrer(
  admin: Admin,
  rawCookie: string | null | undefined,
  now = new Date(),
): Promise<ResolvedReferrer | null> {
  const ref = readReferralCookie(rawCookie ?? null, now);
  if (!ref) return null;
  try {
    const { data, error } = await admin
      .from("member_referral_codes")
      .select("code, members(id, name, member_type, disabled, is_coop_member)")
      .eq("code", ref.code)
      .maybeSingle();
    if (error) {
      if (!referralsNotReady(error)) console.error("[referrals] inviter lookup failed:", error.message);
      return null;
    }
    const row = data as {
      code: string;
      members: {
        id: number;
        name: string;
        member_type: string | null;
        disabled: boolean | null;
        is_coop_member: boolean | null;
      } | null;
    } | null;
    const m = row?.members;
    if (!m || m.disabled) return null;
    let eligible = !!m.is_coop_member || isMemberInStanding(m, []);
    if (!eligible) {
      const { data: subs, error: subErr } = await admin
        .from("subscriptions")
        .select("status, monthly_cents")
        .eq("member_id", m.id)
        .in("status", [...PAYING_STATUSES]);
      if (subErr) {
        console.error("[referrals] inviter standing check failed:", subErr.message);
        return null;
      }
      eligible = isMemberInStanding(m, (subs ?? []) as { status: string; monthly_cents: number }[]);
    }
    if (!eligible) return null;
    const firstName = m.name.trim().split(/\s+/)[0] || m.name;
    return { id: m.id, name: m.name, firstName, code: row.code };
  } catch (err) {
    console.error("[referrals] inviter lookup failed:", err);
    return null;
  }
}

/**
 * Bridge a legacy `?ref=<invite_code>` free-day claim into `referrals` when no `rh_ref` cookie was present, so old
 * invite bookmarks still attribute referrals and earn credit. Never throws or fails the caller; all fraud and
 * self-referral checks in `record_referral` (migration 079) still apply.
 */
export async function recordReferralForMember(
  admin: Admin,
  referrer: { id: number; name: string },
  person: { email: string; name: string | null; source: "free_day" | "application" },
  /** When they followed the link: anyone we knew before it is refused, as on the cookie path. */
  visitedAt: Date,
): Promise<boolean> {
  try {
    const code = await ensureReferralCode(admin, referrer);
    const { error } = await admin.rpc("record_referral", {
      p_code: code,
      p_email: person.email,
      p_name: person.name,
      p_source: person.source,
      p_visited_at: visitedAt.toISOString(),
    });
    if (!error) return true;
    if (!referralsNotReady(error)) console.error("[referrals] legacy bridge failed:", error.message);
  } catch (err) {
    if (!(err instanceof ReferralsNotReady)) console.error("[referrals] legacy bridge failed:", err);
  }
  return false;
}

/** Bring statuses and conversions up to date (migration 079's refresh_referrals). */
async function refresh(admin: Admin) {
  const { error } = await admin.rpc("refresh_referrals");
  check(error);
}

// ---------- Reads shared by the hub and the ledger ----------

type MemberLite = { id: number; name: string; email: string | null; disabled: boolean | null; show_in_directory: boolean | null };
type SubRow = CreditSub & { member_id: number };

async function readWorld(admin: Admin) {
  await refresh(admin);
  const [referrals, members, subs] = await Promise.all([
    readAll<ReferralRow>("referrals", (f, t) => admin.from("referrals").select("*").order("id").range(f, t)),
    readAll<MemberLite>("members", (f, t) => admin.from("members")
      .select("id, name, email, disabled, show_in_directory").order("id").range(f, t)),
    readAll<SubRow>("subscriptions", (f, t) => admin.from("subscriptions")
      .select("member_id, status, monthly_cents, net_cents, created_at, canceled_at, past_due_since, updated_at").order("id").range(f, t)),
  ]);
  const subsOf = new Map<number, SubRow[]>();
  for (const s of subs) subsOf.set(s.member_id, [...(subsOf.get(s.member_id) ?? []), s]);
  const now = new Date();
  // Only the referred member's own subscriptions: one level.
  const credit = (r: ReferralRow): Credit => creditFor({
    rateBps: r.credit_rate_bps ?? CREDIT_RATE_BPS, months: r.credit_months ?? CREDIT_MONTHS, convertedAt: r.converted_at,
    subs: r.referred_member_id ? subsOf.get(r.referred_member_id) ?? [] : [], now,
  });
  return { referrals, members: new Map(members.map((m) => [m.id, m])), credit };
}

function board(world: Awaited<ReturnType<typeof readWorld>>, viewerId: number | null): LeaderRow[] {
  const by = new Map<number, ReferralRow[]>();
  for (const r of world.referrals) by.set(r.referrer_member_id, [...(by.get(r.referrer_member_id) ?? []), r]);
  return leaderboard([...by].flatMap(([id, rows]) => {
    const m = world.members.get(id);
    if (!m || m.disabled) return [];
    return [{
      referrerId: id, name: m.name, listed: m.show_in_directory === true,
      referrals: rows.map((r) => ({ status: r.status, driDone: driDoneCount(r), monthlyCents: world.credit(r).monthlyCents })),
    }];
  }), viewerId);
}

// ---------- The member's hub ----------

/** One of the viewer's own referrals: a name and progress, never the email. */
export interface MyReferralView {
  id: number;
  name: string;
  status: ReferralStatus;
  attributedAt: string;
  dri: Record<string, boolean>;
  credit: Credit;
}

export interface WarmInviteView {
  id: number;
  name: string;
  contact: string | null;
  note: string | null;
  status: WarmStatus;
}

export interface ReferralHub {
  code: string;
  mine: MyReferralView[];
  board: LeaderRow[];
  invites: WarmInviteView[];
}

export async function readReferralHub(admin: Admin, marker: Marker): Promise<ReferralHub> {
  const code = await ensureReferralCode(admin, marker);
  const world = await readWorld(admin);
  const mine = world.referrals.filter((r) => r.referrer_member_id === marker.id).map((r) => ({
    id: r.id,
    name: r.referred_name?.trim() || "Someone without a name yet",
    status: r.status,
    attributedAt: r.attributed_at,
    dri: Object.fromEntries(DRI_STEPS.map((s) => [s.key, !!r[s.column]])),
    credit: world.credit(r),
  }));
  return { code, mine, board: board(world, marker.id), invites: await readInvites(admin, marker.id) };
}

/** Tick or untick one DRI step, on the caller's own referral only (else 404, as if it didn't exist). */
export async function setDriStep(admin: Admin, memberId: number, id: unknown, step: unknown, done: unknown)
  : Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const s = driStep(step);
  if (!s || typeof done !== "boolean" || !Number.isInteger(id)) return { ok: false, status: 400, error: "Expected { id, step, done }." };
  const { data, error } = await admin.from("referrals")
    .update({ [s.column]: done ? new Date().toISOString() : null } as Partial<Record<DriColumn, string | null>>)
    .eq("id", id as number).eq("referrer_member_id", memberId).select("id");
  check(error);
  if (!(data as unknown[] | null)?.length) return { ok: false, status: 404, error: "That isn't one of your referrals." };
  return { ok: true };
}

// ---------- Warm invites ----------

async function readInvites(admin: Admin, memberId: number): Promise<WarmInviteView[]> {
  const { data, error } = await admin.from("referral_warm_invites")
    .select("id, invitee_name, invitee_contact, note, status").eq("member_id", memberId).order("id");
  check(error);
  return ((data ?? []) as { id: number; invitee_name: string; invitee_contact: string | null; note: string | null; status: WarmStatus }[])
    .map((r) => ({ id: r.id, name: r.invitee_name, contact: r.invitee_contact, note: r.note, status: r.status }));
}

const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
type Answer = { ok: true } | { ok: false; status: number; error: string };

export async function addInvite(admin: Admin, memberId: number, body: Record<string, unknown>): Promise<Answer> {
  const name = text(body.name, 120);
  if (!name) return { ok: false, status: 400, error: "Add their name." };
  const { count, error: countErr } = await admin.from("referral_warm_invites")
    .select("id", { count: "exact", head: true }).eq("member_id", memberId);
  check(countErr);
  if ((count ?? 0) >= WARM_LIMIT) return { ok: false, status: 409, error: `Your list holds ${WARM_LIMIT}. Remove one first.` };
  const { error } = await admin.from("referral_warm_invites").insert({
    member_id: memberId, invitee_name: name, invitee_contact: text(body.contact, 200), note: text(body.note, 500),
  });
  check(error);
  return { ok: true };
}

export async function updateInvite(admin: Admin, memberId: number, body: Record<string, unknown>): Promise<Answer> {
  if (!Number.isInteger(body.id) || !(WARM_STATUSES as readonly unknown[]).includes(body.status)) {
    return { ok: false, status: 400, error: "Expected { id, status }." };
  }
  const { data, error } = await admin.rpc("set_warm_invite_status", {
    p_id: body.id as number, p_member: memberId, p_status: body.status as WarmStatus,
  });
  check(error);
  return data === true ? { ok: true } : { ok: false, status: 404, error: "Not on your list." };
}

export async function removeInvite(admin: Admin, memberId: number, body: Record<string, unknown>): Promise<Answer> {
  if (!Number.isInteger(body.id)) return { ok: false, status: 400, error: "Expected { id }." };
  const { data, error } = await admin.from("referral_warm_invites").delete()
    .eq("id", body.id as number).eq("member_id", memberId).select("id");
  check(error);
  return (data as unknown[] | null)?.length ? { ok: true } : { ok: false, status: 404, error: "Not on your list." };
}

// ---------- The admin ledger ----------

export interface LedgerRow {
  id: number;
  referrerId: number;
  referrer: string;
  email: string;
  name: string | null;
  referredMemberId: number | null;
  source: string;
  status: ReferralStatus;
  attributedAt: string;
  convertedAt: string | null;
  rateBps: number;
  driDone: number;
  credit: Credit;
  notes: string | null;
}

export interface LedgerSummary {
  referrerId: number;
  referrer: string;
  referrals: number;
  members: number;
  monthlyCents: number;
  accruedCents: number;
}

export async function readLedger(admin: Admin) {
  const world = await readWorld(admin);
  const rows: LedgerRow[] = world.referrals.map((r) => ({
    id: r.id,
    referrerId: r.referrer_member_id,
    referrer: world.members.get(r.referrer_member_id)?.name ?? `Member ${r.referrer_member_id}`,
    email: r.referred_email,
    name: r.referred_name,
    referredMemberId: r.referred_member_id,
    source: r.source,
    status: r.status,
    attributedAt: r.attributed_at,
    convertedAt: r.converted_at,
    rateBps: r.credit_rate_bps,
    driDone: driDoneCount(r),
    credit: world.credit(r),
    notes: r.notes,
  }));
  const sums = new Map<number, LedgerSummary>();
  for (const r of rows) {
    const s = sums.get(r.referrerId) ?? { referrerId: r.referrerId, referrer: r.referrer, referrals: 0, members: 0, monthlyCents: 0, accruedCents: 0 };
    s.referrals++;
    if (r.status === "active_member") s.members++;
    s.monthlyCents += r.credit.monthlyCents;
    s.accruedCents += r.credit.accruedCents;
    sums.set(r.referrerId, s);
  }
  const summary = [...sums.values()].sort((a, b) => b.monthlyCents - a.monthlyCents || b.members - a.members || a.referrer.localeCompare(b.referrer));
  return { rows, summary, board: board(world, null) };
}

const dollars = (cents: number) => (cents / 100).toFixed(2);
const dateOnly = (iso: string | null) => (iso ? iso.slice(0, 10) : "");

export function ledgerCsv(rows: readonly LedgerRow[]): string {
  return toCsv(
    ["referral_id", "referrer", "referred_name", "referred_email", "source", "status", "attributed", "converted",
      "credit_ends", "rate_percent", "monthly_credit_usd", "months_credited", "accrued_credit_usd_estimate", "dri_steps_done", "notes"],
    rows.map((r) => [r.id, r.referrer, r.name, r.email, r.source, r.status, dateOnly(r.attributedAt), dateOnly(r.convertedAt),
      dateOnly(r.credit.endsAt), r.rateBps / 100, dollars(r.credit.monthlyCents), r.credit.monthsCredited,
      dollars(r.credit.accruedCents), r.driDone, r.notes]),
  );
}

/**
 * An admin records a referral by hand (someone brought in person, no link). A person already referred keeps their
 * referrer unless `reassign` is set, which moves it (reassign_referral, audited). A self-referral is refused.
 */
export async function attributeByHand(admin: Admin, adminMemberId: number, body: Record<string, unknown>): Promise<Answer & { id?: number; reassigned?: boolean }> {
  const referrer = Number(body.referrer_member_id);
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!Number.isInteger(referrer) || referrer <= 0) return { ok: false, status: 400, error: "Pick the member who brought them." };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, status: 400, error: "Enter their email." };
  const { data: who, error: whoErr } = await admin.from("members").select("id, disabled").eq("id", referrer).maybeSingle();
  check(whoErr);
  if (!who || (who as { disabled: boolean | null }).disabled) return { ok: false, status: 400, error: "That member can't refer right now." };

  const note = text(body.notes, 1000);
  const { data: existing, error: exErr } = await admin.from("referrals")
    .select("id, referrer_member_id").eq("referred_email", email).maybeSingle();
  check(exErr);
  if (existing) {
    const row = existing as { id: number; referrer_member_id: number };
    if (row.referrer_member_id === referrer) return { ok: true, id: row.id, reassigned: false };
    if (body.reassign !== true) {
      return { ok: false, status: 409, error: "Someone else already referred them. Tick \"Move it\" to reassign." };
    }
    const { error } = await admin.rpc("reassign_referral", { p_id: row.id, p_referrer: referrer, p_admin: adminMemberId, p_note: note });
    if (error?.code === "23514") return { ok: false, status: 400, error: "A member can't be credited for themselves, or for the member who brought them." };
    check(error);
    return { ok: true, id: row.id, reassigned: true };
  }
  const { data, error } = await admin.from("referrals").insert({
    referrer_member_id: referrer, referred_email: email, referred_name: text(body.name, 200), source: "manual", notes: note,
  }).select("id").single();
  if (error?.code === "23514") return { ok: false, status: 400, error: "A member can't be credited for themselves, or for the member who brought them." };
  if (error?.code === "23505") return { ok: false, status: 409, error: "Someone else just referred them. Reload and try again." };
  check(error);
  const id = (data as { id: number }).id;
  await logAction({
    actorMemberId: adminMemberId, action: AuditAction.REFERRAL_ATTRIBUTED, target: { table: "referrals", id },
    payload: { referrer_member_id: referrer, source: "manual" },
  }, admin);
  return { ok: true, id, reassigned: false };
}
