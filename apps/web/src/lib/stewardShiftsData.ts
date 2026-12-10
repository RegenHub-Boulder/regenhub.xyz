/**
 * Reads and writes for Steward Shifts (T-664, migration 081; the rules are pure in lib/stewardShifts.ts). Everything
 * runs on the service client: the three tables are service-role only. What leaves for a member is `BoardShift`:
 * names (as the directory shows them), never an email.
 */
import type { createServiceClient } from "@/lib/supabase/admin";
import { memberDisplayName } from "@/lib/memberMarks";
import { mayMark } from "@/lib/memberMarksData";
import { PAYING_STATUSES } from "@/lib/memberStanding";
import { readAll } from "@/lib/supabase/readAll";
import {
  CHECKIN_NOTE_MAX, COMMIT_NOTE_MAX, REFUSALS, STARTER_SHIFTS, creditSummary, heldThrough, monthWords, openSlots, periodMonth, previousMonth,
  type Cadence, type CheckinRow, type CommitmentRow, type CommitmentStatus, type MemberCredit, type ShiftMember, type ShiftRow,
} from "@/lib/stewardShifts";

type Admin = ReturnType<typeof createServiceClient>;
type Fail = { ok: false; status: number; error: string };
type Done = { ok: true } | Fail;

export const SHIFTS_PATH = "/portal/steward-shifts";
export const ADMIN_SHIFTS_PATH = "/admin/steward-shifts";

const SHIFT_COLUMNS = "id, slug, title, description, cadence, monthly_credit_cents, max_holders, active, sort_order";
const COMMITMENT_COLUMNS = "id, shift_id, member_id, status, started_at, ended_at, note, created_at";
const CHECKIN_COLUMNS = "id, commitment_id, period_month, note, checked_in_at, verified_at, verified_by_member_id";

/** Migration 081 hasn't run yet: the page says so instead of failing. */
export function isMissingTable(error: { code?: string; message?: string } | null | undefined): boolean {
  return !!error && (error.code === "42P01" || error.code === "PGRST205" || /does not exist|could not find the table/i.test(error.message ?? ""));
}
export class ShiftsNotReady extends Error {
  constructor() { super("Steward Shifts start once migration 081 runs."); }
}

async function rows<T>(q: PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }>): Promise<T[]> {
  const { data, error } = await q;
  if (isMissingTable(error)) throw new ShiftsNotReady();
  if (error) throw error;
  return (data ?? []) as T[];
}

/** Every row, a page at a time (lib/supabase/readAll.ts), so the row cap can't drop a commitment. */
async function paged<T>(label: string, page: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>) {
  try {
    return await readAll<T>(label, page);
  } catch (err) {
    if (isMissingTable(err as { message?: string })) throw new ShiftsNotReady();
    throw err;
  }
}

async function readAllShiftRows(admin: Admin) {
  const [shifts, commitments] = await Promise.all([
    rows<ShiftRow>(admin.from("steward_shifts").select(SHIFT_COLUMNS).order("sort_order").order("id")),
    paged<CommitmentRow>("steward_shift_commitments", (from, to) =>
      admin.from("steward_shift_commitments").select(COMMITMENT_COLUMNS).order("id").range(from, to)),
  ]);
  return { shifts, commitments };
}

type BoardMember = ShiftMember & { show_in_directory: boolean | null };

/** The members behind these commitments, with whether each may hold a shift today (`mayMark`: in standing or co-op). */
async function membersById(admin: Admin, ids: number[]): Promise<Map<number, BoardMember>> {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  const [members, subs] = await Promise.all([
    rows<Omit<BoardMember, "eligible"> & { member_type: string | null; is_coop_member: boolean | null }>(
      admin.from("members").select("id, name, disabled, show_in_directory, member_type, is_coop_member").in("id", unique)),
    rows<{ member_id: number; status: string; monthly_cents: number }>(
      admin.from("subscriptions").select("member_id, status, monthly_cents").in("member_id", unique).in("status", [...PAYING_STATUSES])),
  ]);
  return new Map(members.map((m) => [m.id, {
    id: m.id, name: m.name, disabled: m.disabled, show_in_directory: m.show_in_directory,
    eligible: mayMark(m, subs.filter((x) => x.member_id === m.id)),
  }]));
}

/** The signed-in person's own member row (not disabled), for stepping down after they've lapsed. */
export async function ownMemberId(admin: Admin, userId: string): Promise<number | null> {
  const { data, error } = await admin.from("members").select("id, disabled").eq("supabase_user_id", userId).maybeSingle();
  if (error) throw error;
  return data && !data.disabled ? (data.id as number) : null;
}

// ── The member's board ──────────────────────────────────────────────────────

type CheckinView = null | { note: string; verified: boolean };

export interface BoardShift {
  id: number;
  title: string;
  description: string;
  cadence: Cadence;
  creditCents: number;
  maxHolders: number;
  /** Archived: shown only to someone who still owes last month's check-in on it. */
  active: boolean;
  openSlots: number;
  /** Who holds it now, by name as the directory shows names ("Sam K." unless listed). */
  holders: string[];
  waiting: number;
  mine: null | {
    /** Their open commitment: asked, or held (with this month's check-in). */
    open: null | { commitmentId: number; status: "pending_approval" | "active"; checkin: CheckinView };
    /** Their commitment that covered last month (held through it), still open or since ended: last month's check-in. */
    last: null | { commitmentId: number; checkin: CheckinView };
  };
}

export interface MemberBoard {
  month: string;
  lastMonth: string;
  shifts: BoardShift[];
}

/**
 * The board a member sees: active shifts, who holds each, places left, and their own commitment with this month's
 * check-in, plus last month's check-in on whatever commitment of theirs covered last month (an archived shift too).
 */
export async function readMemberBoard(admin: Admin, viewerId: number, now = new Date()): Promise<MemberBoard> {
  const month = periodMonth(now);
  const lastMonth = previousMonth(month);
  const { shifts, commitments } = await readAllShiftRows(admin);
  const openRows = commitments.filter((c) => c.status !== "ended" && shifts.some((s) => s.id === c.shift_id && s.active));
  const members = await membersById(admin, openRows.filter((c) => c.status === "active").map((c) => c.member_id));
  const own = commitments.filter((c) => c.member_id === viewerId);
  const openOf = (shiftId: number) => own.find((c) => c.shift_id === shiftId && c.status !== "ended" && openRows.includes(c));
  const lastOf = (shiftId: number) => own.find((c) => c.shift_id === shiftId && heldThrough(c, lastMonth));
  const ids = [...new Set(shifts.flatMap((s) => [openOf(s.id), lastOf(s.id)]).filter((c) => c && c.status !== "pending_approval").map((c) => c!.id))];
  const checkins = ids.length
    ? await rows<CheckinRow>(admin.from("steward_shift_checkins").select(CHECKIN_COLUMNS).in("commitment_id", ids).in("period_month", [month, lastMonth]))
    : [];
  const view = (commitmentId: number, m: string): CheckinView => {
    const k = checkins.find((x) => x.commitment_id === commitmentId && x.period_month === m);
    return k ? { note: k.note, verified: !!k.verified_at } : null;
  };
  return {
    month,
    lastMonth,
    shifts: shifts.filter((s) => s.active || lastOf(s.id)).map((s) => {
      const here = openRows.filter((c) => c.shift_id === s.id);
      const o = openOf(s.id);
      const l = lastOf(s.id);
      return {
        id: s.id,
        title: s.title,
        description: s.description,
        cadence: s.cadence,
        creditCents: s.monthly_credit_cents,
        maxHolders: s.max_holders,
        active: s.active,
        openSlots: s.active ? openSlots(s, commitments) : 0,
        holders: here.filter((c) => c.status === "active").flatMap((c) => {
          const m = members.get(c.member_id);
          return m && !m.disabled ? [memberDisplayName(m.name, m.show_in_directory === true)] : [];
        }),
        waiting: here.filter((c) => c.status === "pending_approval").length,
        mine: o || l
          ? {
              open: o ? { commitmentId: o.id, status: o.status as "pending_approval" | "active", checkin: o.status === "active" ? view(o.id, month) : null } : null,
              last: l ? { commitmentId: l.id, checkin: view(l.id, lastMonth) } : null,
            }
          : null,
      };
    }),
  };
}

// ── Member writes ───────────────────────────────────────────────────────────

const cleanText = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** Ask to hold a shift (waits for an admin). Capacity and duplicates are decided under the shift's lock (081). */
export async function commitToShift(admin: Admin, memberId: number, shiftId: unknown, note: unknown): Promise<Done> {
  if (!Number.isInteger(shiftId)) return { ok: false, status: 400, error: "Which shift?" };
  const { data, error } = await admin.rpc("steward_shift_commit", {
    p_shift_id: shiftId, p_member_id: memberId, p_note: cleanText(note, COMMIT_NOTE_MAX),
  });
  if (isMissingTable(error) || error?.code === "PGRST202") throw new ShiftsNotReady();
  // The open-commitment index: the same member asking twice at once.
  if (error?.code === "23505") return { ok: false, ...REFUSALS.duplicate };
  if (error) throw error;
  if (data === "ok") return { ok: true };
  return { ok: false, ...REFUSALS[data as keyof typeof REFUSALS] };
}

async function ownCommitment(admin: Admin, memberId: number, commitmentId: unknown): Promise<CommitmentRow | null> {
  if (!Number.isInteger(commitmentId)) return null;
  const [c] = await rows<CommitmentRow>(admin.from("steward_shift_commitments").select(COMMITMENT_COLUMNS)
    .eq("id", commitmentId as number).eq("member_id", memberId));
  return c ?? null;
}

async function ownOpenCommitment(admin: Admin, memberId: number, commitmentId: unknown) {
  const c = await ownCommitment(admin, memberId, commitmentId);
  return c && c.status !== "ended" ? c : null;
}

/** Step down from (or withdraw the ask for) one of their own shifts. Someone else's commitment is not found. */
export async function stepDown(admin: Admin, memberId: number, commitmentId: unknown): Promise<Done> {
  const c = await ownOpenCommitment(admin, memberId, commitmentId);
  if (!c) return { ok: false, status: 404, error: "That isn't one of your shifts." };
  await rows(admin.from("steward_shift_commitments").update({ status: "ended", ended_at: new Date().toISOString() })
    .eq("id", c.id).eq("member_id", memberId).in("status", ["pending_approval", "active"]).select("id"));
  return { ok: true };
}

/**
 * A month's check-in on one of their own held shifts, for this month or (work reported after the month ended) last
 * month if they held it then; editable until an admin verifies it.
 */
export async function checkIn(
  admin: Admin, memberId: number, commitmentId: unknown, note: unknown, forMonth?: unknown,
  { lastMonthOnly = false, now = new Date() }: { lastMonthOnly?: boolean; now?: Date } = {},
): Promise<Done> {
  const current = periodMonth(now);
  const month = forMonth === undefined || forMonth === current ? current : forMonth === previousMonth(current) ? previousMonth(current) : null;
  if (!month) return { ok: false, status: 400, error: "Check in for this month or last month." };
  if (lastMonthOnly && month === current) return { ok: false, status: 403, error: "This month's check-in is for members." };
  const words = monthWords(month);
  const text = cleanText(note, CHECKIN_NOTE_MAX);
  if (!text) return { ok: false, status: 400, error: `Say what you did in ${words}.` };
  const c = await ownCommitment(admin, memberId, commitmentId);
  if (!c) return { ok: false, status: 404, error: "That isn't one of your shifts." };
  if (c.status === "pending_approval") return { ok: false, status: 409, error: "Check in once an admin has confirmed your shift." };
  if (!heldThrough(c, month)) return { ok: false, status: 409, error: `You didn't hold this shift through ${words}.` };
  const [existing] = await rows<CheckinRow>(admin.from("steward_shift_checkins").select(CHECKIN_COLUMNS)
    .eq("commitment_id", c.id).eq("period_month", month));
  if (existing?.verified_at) return { ok: false, status: 409, error: `An admin already verified your ${words} check-in.` };
  const raced = { ok: false as const, status: 409, error: "Your check-in changed meanwhile. Reload and try again." };
  if (existing) {
    // Verified between the read and this write: nothing changes, and the member is told.
    const updated = await rows(admin.from("steward_shift_checkins").update({ note: text, checked_in_at: now.toISOString() })
      .eq("id", existing.id).is("verified_at", null).select("id"));
    if (!updated.length) return raced;
  } else {
    const { error } = await admin.from("steward_shift_checkins").insert({ commitment_id: c.id, period_month: month, note: text });
    // Two check-ins at once: the first one stands.
    if (error?.code === "23505") return raced;
    if (error) throw error;
  }
  return { ok: true };
}

// ── The admin board ─────────────────────────────────────────────────────────

export interface AdminCommitment {
  id: number;
  memberId: number;
  memberName: string;
  /** Not disabled and in standing or co-op today; otherwise their shift earns nothing until an admin ends it. */
  memberEligible: boolean;
  status: CommitmentStatus;
  startedAt: string | null;
  endedAt: string | null;
  note: string | null;
  createdAt: string;
  checkin: null | { id: number; note: string; checkedInAt: string; verified: boolean };
}

export interface AdminShift extends ShiftRow {
  openSlots: number;
  commitments: AdminCommitment[];
}

export interface AdminBoard {
  month: string;
  shifts: AdminShift[];
  waiting: number;
  summary: MemberCredit[];
}

/** Everything for /admin/steward-shifts: every shift (archived too), its commitments, `month`'s check-ins and credits. */
export async function readAdminBoard(admin: Admin, month: string): Promise<AdminBoard> {
  const { shifts, commitments } = await readAllShiftRows(admin);
  const checkins = await paged<CheckinRow>("steward_shift_checkins", (from, to) =>
    admin.from("steward_shift_checkins").select(CHECKIN_COLUMNS).eq("period_month", month).order("id").range(from, to));
  const members = await membersById(admin, commitments.map((c) => c.member_id));
  const memberRows = [...members.values()];
  return {
    month,
    waiting: commitments.filter((c) => c.status === "pending_approval" && shifts.find((s) => s.id === c.shift_id)?.active).length,
    shifts: shifts.map((s) => ({
      ...s,
      openSlots: openSlots(s, commitments),
      commitments: commitments.filter((c) => c.shift_id === s.id).map((c) => {
        const k = checkins.find((x) => x.commitment_id === c.id);
        return {
          id: c.id,
          memberId: c.member_id,
          memberName: members.get(c.member_id)?.name ?? `Member ${c.member_id}`,
          memberEligible: (() => { const m = members.get(c.member_id); return !!m && !m.disabled && m.eligible; })(),
          status: c.status,
          startedAt: c.started_at,
          endedAt: c.ended_at,
          note: c.note,
          createdAt: c.created_at,
          checkin: k ? { id: k.id, note: k.note, checkedInAt: k.checked_in_at, verified: !!k.verified_at } : null,
        };
      }),
    })),
    summary: creditSummary(month, shifts, commitments, memberRows, checkins, periodMonth()),
  };
}

// ── Admin writes ────────────────────────────────────────────────────────────

/** Make the starter shifts; one whose slug is already on the board (archived too) is left alone. Returns how many were made. */
export async function seedStarterShifts(admin: Admin, adminId: number): Promise<number> {
  const existing = new Set((await rows<{ slug: string }>(admin.from("steward_shifts").select("slug"))).map((r) => r.slug));
  const fresh = STARTER_SHIFTS.filter((s) => !existing.has(s.slug)).map((s) => ({ ...s, created_by_member_id: adminId }));
  if (!fresh.length) return 0;
  const made = await rows(admin.from("steward_shifts").upsert(fresh, { onConflict: "slug", ignoreDuplicates: true }).select("id"));
  return made.length;
}

/** Archive a shift: off the board, and everyone holding or asking for it is ended (their credit stops). */
export async function archiveShift(admin: Admin, shiftId: number): Promise<Done> {
  const [shift] = await rows<{ active: boolean }>(admin.from("steward_shifts").select("active").eq("id", shiftId));
  if (!shift) return { ok: false, status: 404, error: "No such shift." };
  // Commitments first: if the second write fails, the shift is still on the board with nobody quietly left holding it.
  await rows(admin.from("steward_shift_commitments").update({ status: "ended", ended_at: new Date().toISOString() })
    .eq("shift_id", shiftId).in("status", ["pending_approval", "active"]).select("id"));
  const updated = await rows(admin.from("steward_shifts").update({ active: false }).eq("id", shiftId).select("id"));
  if (!updated.length) return { ok: false, status: 404, error: "No such shift." };
  return { ok: true };
}

export async function approveCommitment(admin: Admin, commitmentId: number, adminId: number): Promise<Done> {
  const { data, error } = await admin.rpc("steward_shift_approve", { p_commitment_id: commitmentId, p_admin_id: adminId });
  if (error) throw error;
  if (data === "ok") return { ok: true };
  if (data === "full") return { ok: false, status: 409, error: "This shift already has as many holders as it allows. End one first, or allow more." };
  return { ok: false, status: 404, error: "That ask isn't waiting any more." };
}

export async function endCommitment(admin: Admin, commitmentId: number): Promise<Done> {
  const ended = await rows(admin.from("steward_shift_commitments").update({ status: "ended", ended_at: new Date().toISOString() })
    .eq("id", commitmentId).in("status", ["pending_approval", "active"]).select("id"));
  return ended.length ? { ok: true } : { ok: false, status: 404, error: "That commitment already ended." };
}

export async function verifyCheckin(admin: Admin, checkinId: number, adminId: number, verified: boolean): Promise<Done> {
  const done = await rows(admin.from("steward_shift_checkins")
    .update(verified ? { verified_at: new Date().toISOString(), verified_by_member_id: adminId } : { verified_at: null, verified_by_member_id: null })
    .eq("id", checkinId).select("id"));
  return done.length ? { ok: true } : { ok: false, status: 404, error: "No such check-in." };
}
