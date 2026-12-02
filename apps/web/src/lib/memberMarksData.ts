/**
 * Reads and writes for "I'd like them here" (T-538; the rules are pure in lib/memberMarks.ts).
 *
 * Who's a candidate, by email: free-day claims, applications (not rejected), the stay-in-touch list (`interests`), and
 * people who RSVP'd going to one of the collective's own nights in the last NIGHT_WINDOW_DAYS (Techne's public RSVPs,
 * joined to an email only through a `techne_people` contact email, lib/nightFollowups.ts techneContactEmail: a home-PDS
 * one, as Who's coming and the follow-ups use; plus the guests a night follow-up was sent to).
 * Left out: anyone whose email or Techne account is a member in standing, a co-op member or disabled; unsubscribed
 * (`email_unsubscribes`), opted out of notes after nights, or "No thanks" to the list on a Techne sign-in.
 *
 * Everything runs on the service client: the two mark tables are service-role only (migration 075), and the email
 * never leaves this file except inside `Candidate`, which the routes turn into `PersonView` before answering.
 */
import { createHmac, randomBytes } from "node:crypto";
import type { createServiceClient } from "@/lib/supabase/admin";
import { readAll } from "@/lib/supabase/readAll";
import { techneContactEmail, techneRowByEmail, type FollowupTechnePerson } from "@/lib/nightFollowups";
import { PAYING_STATUSES, isMemberInStanding } from "@/lib/memberStanding";
import { fetchAttendance, fetchCollectiveEvents } from "@/lib/regenos/events";
import { isRegenosEventsConfigured } from "@/lib/regenos/config";
import {
  MARK_THRESHOLD, NIGHT_WINDOW_DAYS, groupCandidates, memberDisplayName, normEmail, personViews, reachOutMessage,
  type Candidate, type MarkRow, type Marker, type PersonView, type SourceFact,
} from "@/lib/memberMarks";

type Admin = ReturnType<typeof createServiceClient>;

export const PEOPLE_PATH = "/portal/people";
const siteBase = () => (process.env.NEXT_PUBLIC_SITE_URL?.trim() || "https://regenhub.xyz").replace(/\/+$/, "");

type MemberRow = {
  id: number; name: string; email: string | null; did: string | null; member_type: string | null;
  disabled: boolean | null; is_coop_member: boolean | null; show_in_directory: boolean | null; supabase_user_id: string | null;
};

const MEMBER_COLUMNS = "id, name, email, did, member_type, disabled, is_coop_member, show_in_directory, supabase_user_id";

/** Pure: may this member row mark people? A member in standing or a co-op member, not disabled. */
export function mayMark(m: Pick<MemberRow, "member_type" | "disabled" | "is_coop_member"> | null, subs: { status: string; monthly_cents: number }[]): boolean {
  if (!m || m.disabled) return false;
  return !!m.is_coop_member || isMemberInStanding(m, subs);
}

/** The signed-in member who may mark, or null (signed out, no member row, lapsed, disabled). */
export async function markerFor(admin: Admin, userId: string | null | undefined): Promise<Marker | null> {
  if (!userId) return null;
  const { data: m, error } = await admin.from("members").select(MEMBER_COLUMNS).eq("supabase_user_id", userId).maybeSingle();
  if (error) throw error;
  if (!m) return null;
  const row = m as MemberRow;
  const { data: subs, error: subErr } = await admin.from("subscriptions")
    .select("status, monthly_cents").eq("member_id", row.id).in("status", [...PAYING_STATUSES]);
  if (subErr) throw subErr;
  if (!mayMark(row, (subs ?? []) as { status: string; monthly_cents: number }[])) return null;
  return { id: row.id, name: row.name, listed: row.show_in_directory === true };
}

/**
 * A page ref for someone known by their Techne account: an HMAC of the DID under a server-only key, so a member can't
 * hash the public RSVP list and match it back to a DID (and so a handle). The key is derived from the service-role key
 * (always set on the server); without it (tests, a bare dev run) a per-process random key keeps refs stable for that run.
 */
const refKey = createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY || randomBytes(32)).update("member-marks-ref").digest();
const rsvpRef = (did: string) => `r${createHmac("sha256", refKey).update(did).digest("hex").slice(0, 16)}`;

/** The RSVPs to the collective's own nights in the window, as (did, night) pairs; null when Techne can't be read. */
async function nightRsvps(now: Date): Promise<{ did: string; uri: string; name: string; at: string }[] | null> {
  // No calendar configured (dev, a test deployment): no nights to read, which isn't Techne failing.
  if (!isRegenosEventsConfigured()) return [];
  const after = new Date(now.getTime() - NIGHT_WINDOW_DAYS * 86_400_000).toISOString();
  const events = await fetchCollectiveEvents({ ownOnly: true, after, before: now.toISOString(), revalidate: 300 });
  if (!events) return null;
  const past = events.filter((e) => e.startAt && Date.parse(e.startAt) <= now.getTime());
  const going = await Promise.all(past.map((e) => fetchAttendance(e.uri)));
  if (going.some((g) => g === null)) return null;
  return past.flatMap((e, i) => going[i]!.goingDids.map((did) => ({ did, uri: e.uri, name: e.name, at: e.startAt! })));
}

export interface CandidateRead {
  candidates: Candidate[];
  members: Map<number, MemberRow>;
  /** The members who may mark now; only their marks are shown and counted. */
  markers: Map<number, Marker>;
  /** Techne couldn't be read: RSVPs come only from the night follow-ups recorded here. */
  rsvpsUnread: boolean;
}

/** Everyone a member may mark right now. Throws on a failed DB read; a failed Techne read only sets `rsvpsUnread`. */
export async function readCandidates(admin: Admin, now = new Date()): Promise<CandidateRead> {
  const [members, subs, claims, apps, interests, unsubs, optouts, techne, followups, rsvps] = await Promise.all([
    readAll<MemberRow>("members", (f, t) => admin.from("members").select(MEMBER_COLUMNS).order("id").range(f, t)),
    readAll<{ member_id: number; status: string; monthly_cents: number }>("subscriptions", (f, t) => admin.from("subscriptions")
      .select("member_id, status, monthly_cents").in("status", [...PAYING_STATUSES]).order("id").range(f, t)),
    readAll<{ id: number; email: string; name: string; status: string; created_at: string; activated_at: string | null; about: string | null }>(
      "free-day claims", (f, t) => admin.from("free_day_claims")
        .select("id, email, name, status, created_at, activated_at, about").order("id").range(f, t)),
    readAll<{ id: number; email: string; name: string; about: string | null; status: string; created_at: string }>(
      "applications", (f, t) => admin.from("applications").select("id, email, name, about, status, created_at").order("id").range(f, t)),
    readAll<{ id: number; email: string; name: string | null; created_at: string }>(
      "interests", (f, t) => admin.from("interests").select("id, email, name, created_at").order("id").range(f, t)),
    readAll<{ email: string }>("unsubscribes", (f, t) => admin.from("email_unsubscribes").select("email").order("email").range(f, t)),
    readAll<{ email: string }>("night opt-outs", (f, t) => admin.from("night_followup_optouts").select("email").order("email").range(f, t)),
    // `*`: migration 076's home_pds when it has run (techneContactEmail falls back without it).
    readAll<FollowupTechnePerson & { newsletter: string | null }>(
      "techne people", (f, t) => admin.from("techne_people").select("*").order("did").range(f, t)),
    readAll<{ id: number; email: string; batch_id: number; created_at: string }>("night follow-ups", (f, t) => admin.from("night_followups")
      .select("id, email, batch_id, created_at").eq("variant", "guest").eq("status", "sent").order("id").range(f, t)),
    nightRsvps(now).catch((err) => {
      console.error("[member marks] RSVP read failed:", err);
      return null;
    }),
  ]);

  const memberById = new Map(members.map((m) => [m.id, m]));
  const subsOf = new Map<number, { status: string; monthly_cents: number }[]>();
  for (const s of subs) subsOf.set(s.member_id, [...(subsOf.get(s.member_id) ?? []), s]);
  const isIn = (m: MemberRow) => !!m.disabled || mayMark(m, subsOf.get(m.id) ?? []);

  const excluded = new Set<string>();
  const excludedDids = new Set<string>();
  for (const m of members) {
    if (!isIn(m)) continue;
    if (m.email) excluded.add(normEmail(m.email));
    if (m.did) excludedDids.add(m.did);
  }
  for (const u of [...unsubs, ...optouts]) excluded.add(normEmail(u.email));
  for (const p of techne) if (p.newsletter === "declined" && p.email) excluded.add(normEmail(p.email));
  // An admin turned their application down: not someone to put in front of members again.
  for (const a of apps) if (a.status === "rejected") excluded.add(normEmail(a.email));

  const facts: SourceFact[] = [];
  for (const c of claims) {
    const came = c.status === "activated" || !!c.activated_at;
    facts.push({ ref: `f${c.id}`, email: c.email, kind: "free_day", at: c.activated_at ?? c.created_at,
      label: came ? "Free day, came in" : "Signed up for a free day", name: c.name, about: c.about });
  }
  for (const a of apps) {
    if (a.status === "rejected") continue;
    facts.push({ ref: `a${a.id}`, email: a.email, kind: "applied", at: a.created_at, label: "Applied to join", name: a.name, about: a.about });
  }
  for (const i of interests) {
    facts.push({ ref: `i${i.id}`, email: i.email, kind: "list", at: i.created_at, label: "Stay-in-touch list", name: i.name, about: null });
  }

  // Nights: the live RSVPs (by contact email), and the guests a follow-up was sent to (recorded here, so they hold
  // even when Techne is down).
  // An unconfirmed address that is a member's could be anyone typing it in (lib/nightFollowups.ts rsvpPeople's rule).
  const memberEmails = new Set(members.flatMap((m) => (m.email ? [normEmail(m.email)] : [])));
  const reachable = new Map(techne.flatMap((p) => {
    const email = techneContactEmail(p);
    return email && (p.email_confirmed || !memberEmails.has(email)) ? [[p.did, { email, name: p.name }] as const] : [];
  }));
  const nameOf = new Map([...techneRowByEmail(techne)].map(([email, p]) => [email, p.name?.trim() || ""]));
  for (const r of rsvps ?? []) {
    const p = reachable.get(r.did);
    if (!p || excludedDids.has(r.did)) continue;
    facts.push({ ref: rsvpRef(r.did), email: p.email, kind: "night", at: r.at, label: `RSVP'd to ${r.name}`,
      name: p.name?.trim() || null, about: null });
  }
  if (followups.length) {
    const batchIds = [...new Set(followups.map((f) => f.batch_id))];
    const { data: batches, error } = await admin.from("night_followup_batches")
      .select("id, event_uri, event_name, event_start").in("id", batchIds);
    if (error) throw error;
    const batchOf = new Map(((batches ?? []) as { id: number; event_uri: string; event_name: string; event_start: string | null }[]).map((b) => [b.id, b]));
    for (const f of followups) {
      const b = batchOf.get(f.batch_id);
      if (!b) continue;
      const at = b.event_start ?? f.created_at;
      facts.push({ ref: `n${f.id}`, email: f.email, kind: "night", at, label: `RSVP'd to ${b.event_name}`,
        name: nameOf.get(normEmail(f.email)) || null, about: null });
    }
  }

  // Whose marks count: members who may mark today. A lapsed or disabled member's old mark is kept but not counted.
  const markers = new Map<number, Marker>();
  for (const m of members) {
    if (mayMark(m, subsOf.get(m.id) ?? [])) markers.set(m.id, { id: m.id, name: m.name, listed: m.show_in_directory === true });
  }
  return { candidates: groupCandidates(facts, excluded), members: memberById, markers, rsvpsUnread: rsvps === null };
}

async function readMarks(admin: Admin): Promise<MarkRow[]> {
  return readAll<MarkRow>("member marks", (f, t) => admin.from("member_marks")
    .select("person_email, member_id, note, created_at").order("id").range(f, t));
}

const countedMarks = (marks: MarkRow[], markers: Map<number, Marker>) => marks.filter((m) => markers.has(m.member_id));

export interface PeopleBoard {
  people: PersonView[];
  rsvpsUnread: boolean;
  threshold: number;
}

/** What /portal/people shows `viewer`. No email anywhere in it. */
export async function readPeopleBoard(admin: Admin, viewer: Marker, now = new Date()): Promise<PeopleBoard> {
  const [read, marks] = await Promise.all([readCandidates(admin, now), readMarks(admin)]);
  return {
    people: personViews(read.candidates, countedMarks(marks, read.markers), read.markers, { viewerId: viewer.id }),
    rsvpsUnread: read.rsvpsUnread,
    threshold: MARK_THRESHOLD,
  };
}

/** The "Reach out" list (admin home, MCP): people at the threshold, markers by full name. */
export async function readReachOut(admin: Admin, now = new Date()): Promise<PersonView[]> {
  const [read, marks] = await Promise.all([readCandidates(admin, now), readMarks(admin)]);
  return personViews(read.candidates, countedMarks(marks, read.markers), read.markers, { viewerId: null, fullNames: true }).filter((p) => p.reachOut);
}

export type MarkResult = { ok: true; posted: boolean } | { ok: false; status: number; error: string };

/** The candidate a page ref names, or null (unknown, joined since, unsubscribed). */
async function candidateFor(admin: Admin, ref: unknown, now: Date): Promise<{ candidate: Candidate; read: CandidateRead } | MarkResult> {
  const gone: MarkResult = { ok: false, status: 404, error: "That person isn't on the list any more." };
  if (typeof ref !== "string" || !/^[fain][0-9]{1,12}$|^r[0-9a-f]{16}$/.test(ref)) return gone;
  const read = await readCandidates(admin, now);
  const candidate = read.candidates.find((c) => c.refs.includes(ref));
  if (candidate) return { candidate, read };
  // Someone known only by an RSVP can't be found while Techne is down: say that, not "gone".
  if (read.rsvpsUnread && ref.startsWith("r")) return { ok: false, status: 503, error: "Techne didn't answer. Try again in a minute." };
  return gone;
}

/**
 * Posts the reach-out note to the members' chat: "sent", "refused" (Telegram said no, or no bot is configured: safe to
 * try again), or "unknown" (it timed out: the message may have gone, so it isn't tried again).
 */
export async function postReachOut(text: string): Promise<"sent" | "refused" | "unknown"> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_GROUP_CHAT_ID;
  if (!token || !chatId) return "refused";
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.error("[member marks] Telegram answered", res.status);
    return res.ok ? "sent" : "refused";
  } catch (err) {
    const name = (err as { name?: string }).name;
    console.error("[member marks] Telegram post failed:", err);
    return name === "TimeoutError" || name === "AbortError" ? "unknown" : "refused";
  }
}

/**
 * `marker` marks the person `ref` names (or changes their note). When this mark brings them to MARK_THRESHOLD
 * different members and the chat was never told, the chat is told now, once (075's `mark_member_person` claims the
 * post under a per-person lock). A post Telegram refused is released, so the next mark tries again; one that timed out
 * may have gone, so it's kept (never a second post).
 */
export async function markPerson(admin: Admin, marker: Marker, ref: unknown, note: string | null, now = new Date()): Promise<MarkResult> {
  const found = await candidateFor(admin, ref, now);
  if ("ok" in found) return found;
  const { candidate, read } = found;
  const { data: ids, error } = await admin.rpc("mark_member_person", {
    p_member_id: marker.id, p_email: candidate.email, p_note: note, p_threshold: MARK_THRESHOLD,
    // The marker counts too, even if the read above raced their own standing.
    p_counted: [...new Set([...read.markers.keys(), marker.id])],
  });
  if (error) throw error;
  const claimed = (ids as number[] | null) ?? null;
  if (!claimed) return { ok: true, posted: false };
  const names = claimed.map((id) => {
    const m = read.members.get(id);
    return m ? memberDisplayName(m.name, m.show_in_directory === true) : "A member";
  });
  const outcome = await postReachOut(reachOutMessage(candidate.name, names, `${siteBase()}${PEOPLE_PATH}`));
  const posted = outcome === "sent";
  if (outcome === "refused") {
    const { error: relErr } = await admin.rpc("release_member_mark_alert", { p_email: candidate.email });
    if (relErr) console.error("[member marks] release failed:", relErr.message);
  }
  return { ok: true, posted };
}

/** `marker` takes their mark back. The chat isn't told again if it was already. */
export async function unmarkPerson(admin: Admin, marker: Marker, ref: unknown, now = new Date()): Promise<MarkResult> {
  const found = await candidateFor(admin, ref, now);
  if ("ok" in found) return found;
  const { error } = await admin.from("member_marks").delete()
    .eq("person_email", found.candidate.email).eq("member_id", marker.id);
  if (error) throw error;
  return { ok: true, posted: false };
}
