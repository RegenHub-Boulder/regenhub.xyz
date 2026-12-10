/**
 * Who's in the hub today (T-663; Lucian at the 2026-12-09 family meeting: a screen in the hub showing who's in and a
 * short line on what they're working on). Migration 080.
 *
 * In today, by Boulder (America/Denver) day:
 *   - a hub member with today's check-in not checked out (`hub_checkins`, a manual check-in), and
 *   - a hub member who opted in (`members.show_on_hub_wall`) and unlocked the door today (`access_logs`, granted),
 *     unless they checked out today.
 * A hub member is a member row, not disabled, in standing (lib/memberStanding.ts), a co-op member or an admin: the
 * same rule for who appears and who may look (the portal strip, `/api/portal/presence`, `/wall`).
 *
 * What leaves the server is `PublicPresence` and nothing else: a name, a photo, a member page slug, the line about
 * today and when they came in. A member listed in the directory (lib/memberDirectory.ts) shows as there (full name,
 * photo, page); anyone else as "Sam K.", no photo, no page. Never an email, phone, door code or note.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { dateIn, zonedTimeToUtc } from "@/lib/series";
import { PAYING_STATUSES, isMemberInStanding, type StandingSubscription } from "@/lib/memberStanding";
import { isListed } from "@/lib/memberDirectory";
import { memberDisplayName } from "@/lib/memberMarks";
import { handleFor } from "@/lib/techne/did";
import { DAY_CODE_SLOT_MAX, DAY_CODE_SLOT_MIN } from "@regenhub/shared";

import { HUB_TZ, WORKING_ON_TODAY_MAX } from "@/lib/presenceLimits";

export { HUB_TZ, WORKING_ON_TODAY_MAX };

export interface CheckinRow {
  member_id: number;
  working_on: string | null;
  checked_in_at: string;
  checked_out_at: string | null;
  source: string;
}

export interface DoorEntry {
  member_id: number;
  created_at: string;
  slot: number | null;
}

export interface PresenceMemberRow {
  id: number;
  name: string;
  member_type: string | null;
  disabled: boolean | null;
  is_coop_member: boolean | null;
  is_admin: boolean | null;
  show_on_hub_wall: boolean | null;
  show_in_directory: boolean | null;
  profile_photo_url: string | null;
  working_on: string | null;
  did?: string | null;
}

export const PRESENCE_MEMBER_COLUMNS =
  "id, name, member_type, disabled, is_coop_member, is_admin, show_on_hub_wall, show_in_directory, profile_photo_url, working_on, did";

/**
 * Pure: is this unlock the member themself? A day code (slots 101–200) is logged under the member it was issued
 * against; on a desk or hub friend that's their guest (as lib/firstVisit.ts reads it), so only a day-pass member's
 * own day code counts.
 */
export function isOwnEntry(e: Pick<DoorEntry, "slot">, m: Pick<PresenceMemberRow, "member_type">): boolean {
  const dayCode = e.slot != null && e.slot >= DAY_CODE_SLOT_MIN && e.slot <= DAY_CODE_SLOT_MAX;
  return !dayCode || m.member_type === "day_pass";
}

/** One person in today, as shown. */
export interface PublicPresence {
  name: string;
  photoUrl: string | null;
  /** `/members/<slug>`, only for a member listed in the directory: their Techne handle, else the id the public
   *  directory already links to. */
  slug: string | null;
  workingOn: string | null;
  /** When they checked in, or first unlocked the door today (ISO). */
  since: string;
}

/** Server side only: who it is, so the portal can say "you". Strip with `toPublic` before it leaves. */
export interface PresentPerson extends PublicPresence {
  memberId: number;
}

export const toPublic = ({ name, photoUrl, slug, workingOn, since }: PresentPerson): PublicPresence =>
  ({ name, photoUrl, slug, workingOn, since });

/** Pure: may this member appear on, and look at, who's in? */
export function isHubMember(
  m: { disabled?: boolean | null; is_admin?: boolean | null; is_coop_member?: boolean | null; member_type: string | null } | null,
  subs: readonly StandingSubscription[],
): boolean {
  if (!m || m.disabled) return false;
  return !!m.is_admin || !!m.is_coop_member || isMemberInStanding({ member_type: m.member_type, disabled: false }, subs);
}

/** Pure: the Boulder day `now` falls in, and its bounds as instants. */
export function hubDay(now: Date): { date: string; start: Date; end: Date } {
  const date = dateIn(now.toISOString(), HUB_TZ);
  const [y, m, d] = date.split("-").map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  return { date, start: zonedTimeToUtc(date, "00:00", HUB_TZ), end: zonedTimeToUtc(next, "00:00", HUB_TZ) };
}

/** Pure: a "working on today" line as typed → clean text, null for empty, or an error to show. */
export function normalizeWorkingOn(input: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (input == null) return { ok: true, value: null };
  if (typeof input !== "string") return { ok: false, error: "What you're working on must be text." };
  const value = input.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (value.length > WORKING_ON_TODAY_MAX) return { ok: false, error: `Keep it to ${WORKING_ON_TODAY_MAX} characters.` };
  return { ok: true, value: value || null };
}

const safeImage = (url: string | null | undefined): string | null => (url && /^https:\/\//i.test(url) ? url : null);

/**
 * Pure: who's in, from today's check-ins and door entries (both already limited to today), the members they name
 * and those members' paying subscriptions. Earliest first.
 */
export function whoIsIn(input: {
  checkins: readonly CheckinRow[];
  doorEntries: readonly DoorEntry[];
  members: ReadonlyMap<number, PresenceMemberRow>;
  subs: ReadonlyMap<number, readonly StandingSubscription[]>;
}): PresentPerson[] {
  const checkinOf = new Map(input.checkins.map((c) => [c.member_id, c]));
  const firstDoor = new Map<number, string>();
  for (const e of input.doorEntries) {
    const m = input.members.get(e.member_id);
    if (!m || !isOwnEntry(e, m)) continue;
    const t = firstDoor.get(e.member_id);
    if (!t || e.created_at < t) firstDoor.set(e.member_id, e.created_at);
  }
  const out: PresentPerson[] = [];
  for (const id of new Set([...checkinOf.keys(), ...firstDoor.keys()])) {
    const m = input.members.get(id);
    const subs = input.subs.get(id) ?? [];
    if (!m || !isHubMember(m, subs)) continue;
    const checkin = checkinOf.get(id);
    let since: string;
    if (checkin) {
      // Checked out today: gone for the day, door or not.
      if (checkin.checked_out_at) continue;
      since = checkin.checked_in_at;
    } else {
      if (!m.show_on_hub_wall) continue;
      since = firstDoor.get(id)!;
    }
    const listed = isListed(m, subs);
    out.push({
      memberId: id,
      name: memberDisplayName(m.name, listed),
      photoUrl: listed ? safeImage(m.profile_photo_url) : null,
      // The id the public directory links; readPresence swaps in the Techne handle when it can read it in time.
      slug: listed ? String(id) : null,
      workingOn: checkin?.working_on?.trim() || (listed ? m.working_on?.trim() || null : null),
      since,
    });
  }
  return out.sort((a, b) => a.since.localeCompare(b.since));
}

type Db = SupabaseClient;
type DbError = { code?: string; message?: string } | null;

/** Before migration 080 runs: the table or the column isn't there. */
export const missingPresenceSchema = (e: DbError) =>
  !!e && ["42P01", "42703", "PGRST204", "PGRST205"].includes(e.code ?? "");

const HANDLE_WAIT_MS = 1500;

export type PresenceRead =
  | { available: true; date: string; people: PresentPerson[] }
  | { available: false; reason: "migration" | "error" };

/** Who's in today (service client: it reads every member's rows). Never throws. */
export async function readPresence(db: Db, now = new Date()): Promise<PresenceRead> {
  const day = hubDay(now);
  const [checkinRes, doorRes] = await Promise.all([
    db.from("hub_checkins")
      .select("member_id, working_on, checked_in_at, checked_out_at, source")
      .eq("checked_in_date", day.date),
    db.from("access_logs")
      .select("member_id, created_at, slot")
      .eq("result", "granted")
      .gte("created_at", day.start.toISOString())
      .lt("created_at", day.end.toISOString())
      .not("member_id", "is", null),
  ]);
  if (missingPresenceSchema(checkinRes.error)) return { available: false, reason: "migration" };
  if (checkinRes.error || doorRes.error) {
    console.error("[presence] read failed", checkinRes.error ?? doorRes.error);
    return { available: false, reason: "error" };
  }
  const checkins = (checkinRes.data ?? []) as CheckinRow[];
  const doorEntries = (doorRes.data ?? []) as DoorEntry[];
  const ids = [...new Set([...checkins.map((c) => c.member_id), ...doorEntries.map((e) => e.member_id)])];
  if (ids.length === 0) return { available: true, date: day.date, people: [] };

  const [memberRes, subRes] = await Promise.all([
    db.from("members").select(PRESENCE_MEMBER_COLUMNS).in("id", ids),
    db.from("subscriptions").select("member_id, status, monthly_cents").in("member_id", ids).in("status", PAYING_STATUSES),
  ]);
  if (missingPresenceSchema(memberRes.error)) return { available: false, reason: "migration" };
  if (memberRes.error || subRes.error) {
    console.error("[presence] member read failed", memberRes.error ?? subRes.error);
    return { available: false, reason: "error" };
  }
  const members = new Map(((memberRes.data ?? []) as unknown as PresenceMemberRow[]).map((m) => [m.id, m]));
  const subs = new Map<number, StandingSubscription[]>();
  for (const s of (subRes.data ?? []) as (StandingSubscription & { member_id: number })[]) {
    subs.set(s.member_id, [...(subs.get(s.member_id) ?? []), s]);
  }
  const people = whoIsIn({ checkins, doorEntries, members, subs });
  // Page links by handle, as the directory makes them, for the people shown (cached 10 minutes in lib/techne/did.ts).
  // A slow or failed lookup keeps the id link: the page never waits more than HANDLE_WAIT_MS on it.
  const handles = new Map<number, string>();
  const lookups = Promise.all(people.filter((p) => p.slug).map(async (p) => {
    const did = members.get(p.memberId)?.did;
    const h = did ? await handleFor(did).catch(() => null) : null;
    if (h) handles.set(p.memberId, h);
  }));
  // A lookup past the cap finishes in the background and fills handleFor's cache for the next read.
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([lookups, new Promise((r) => { timer = setTimeout(r, HANDLE_WAIT_MS); })]);
  clearTimeout(timer);
  return { available: true, date: day.date, people: people.map((p) => (handles.has(p.memberId) ? { ...p, slug: handles.get(p.memberId)! } : p)) };
}

/** A member's own side of today: whether they're shown, their line, their wall setting. */
export interface MyPresence {
  here: boolean;
  checkedOut: boolean;
  workingOn: string | null;
  showOnWall: boolean;
}

/** What the portal strip and `GET /api/portal/presence` show a hub member. */
export interface PresenceStrip {
  me: MyPresence;
  people: (PublicPresence & { you: boolean })[];
}

/** The member's own state plus who's in. Null before 080 runs or on a failed read. */
export async function readPresenceStrip(db: Db, memberId: number, now = new Date()): Promise<PresenceStrip | null> {
  const [all, mine, pref] = await Promise.all([
    readPresence(db, now),
    db.from("hub_checkins").select("working_on, checked_out_at")
      .eq("member_id", memberId).eq("checked_in_date", hubDay(now).date).maybeSingle(),
    db.from("members").select("show_on_hub_wall").eq("id", memberId).maybeSingle(),
  ]);
  if (!all.available || mine.error || pref.error) return null;
  const row = mine.data as { working_on: string | null; checked_out_at: string | null } | null;
  return {
    me: {
      here: all.people.some((p) => p.memberId === memberId),
      checkedOut: !!row?.checked_out_at,
      workingOn: row?.working_on ?? null,
      showOnWall: !!(pref.data as { show_on_hub_wall?: boolean } | null)?.show_on_hub_wall,
    },
    people: all.people.map((p) => ({ ...toPublic(p), you: p.memberId === memberId })),
  };
}

export type PresenceWrite = { ok: true } | { ok: false; reason: "migration" | "error" };

const writeResult = (error: DbError): PresenceWrite =>
  !error ? { ok: true } : missingPresenceSchema(error) ? { ok: false, reason: "migration" } : { ok: false, reason: "error" };

/** Check in for today (again): the line is replaced, a check-out is undone, the first check-in time is kept. */
export async function checkIn(db: Db, memberId: number, workingOn: string | null, now = new Date()): Promise<PresenceWrite> {
  const { error } = await db.from("hub_checkins").upsert(
    { member_id: memberId, checked_in_date: hubDay(now).date, working_on: workingOn, checked_out_at: null, source: "manual" },
    { onConflict: "member_id,checked_in_date" },
  );
  if (error) console.error("[presence] check-in failed", error);
  return writeResult(error);
}

/** Check out for today: hidden at once, and the door won't show them again until tomorrow. */
export async function checkOut(db: Db, memberId: number, now = new Date()): Promise<PresenceWrite> {
  const date = hubDay(now).date;
  const at = now.toISOString();
  const { data, error } = await db.from("hub_checkins").update({ checked_out_at: at })
    .eq("member_id", memberId).eq("checked_in_date", date).is("checked_out_at", null).select("id");
  if (error) return writeResult(error);
  if ((data ?? []).length > 0) return { ok: true };
  // No open check-in: shown by the door (or not shown at all). A checked-out row keeps the door from showing them.
  const ins = await db.from("hub_checkins").upsert(
    { member_id: memberId, checked_in_date: date, checked_in_at: at, checked_out_at: at, source: "door" },
    { onConflict: "member_id,checked_in_date", ignoreDuplicates: true },
  );
  if (ins.error) console.error("[presence] check-out failed", ins.error);
  return writeResult(ins.error);
}

/** "Show me on the hub wall when I unlock the door." */
export async function setShowOnWall(db: Db, memberId: number, on: boolean): Promise<PresenceWrite> {
  const { error } = await db.from("members").update({ show_on_hub_wall: on }).eq("id", memberId);
  if (error) console.error("[presence] wall setting failed", error);
  return writeResult(error);
}

/** The hub member signed in (or null), with their subscriptions read for standing (service client). Throws on a failed
 *  read, so a database hiccup is an error, never "not a member". */
export async function hubMemberById(db: Db, memberId: number): Promise<PresenceMemberRow | null> {
  const [{ data: m, error: mErr }, { data: subs, error: sErr }] = await Promise.all([
    db.from("members").select("id, name, member_type, disabled, is_coop_member, is_admin").eq("id", memberId).maybeSingle(),
    db.from("subscriptions").select("status, monthly_cents").eq("member_id", memberId).in("status", PAYING_STATUSES),
  ]);
  if (mErr || sErr) throw new Error(`member read failed: ${(mErr ?? sErr)?.message}`);
  const row = m as PresenceMemberRow | null;
  return row && isHubMember(row, (subs ?? []) as StandingSubscription[]) ? row : null;
}
