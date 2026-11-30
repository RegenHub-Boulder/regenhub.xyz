/**
 * "I'd like them here" (T-538). Aaron, 11-25: "We don't just want the maximum amount of people to go from sign up for
 * free day pass to member. We want the maximum amount of people who we want to be there."
 *
 * Members in standing and co-op members see the people who've shown interest but aren't members (a free day, a night
 * they RSVP'd to, the stay-in-touch list, an application) and mark the ones they'd like here, with an optional note.
 * When MARK_THRESHOLD different members have marked someone, that person is on the "Reach out" list, posted once to the
 * members' chat and shown on the admin home, so someone reaches out personally.
 *
 * Pure: the rows come from lib/memberMarksData.ts. A person is their lowercased email, which stays on the server:
 * `PersonView`, the only shape a member gets, carries a name, how and when they found us, what they wrote about their
 * work, and the marks (by member name). Never an email, phone, Telegram handle or door code.
 */

/** Different members who must mark someone before the chat hears about them (the one setting). */
export const MARK_THRESHOLD = 2;
export const NOTE_MAX = 200;
export const ABOUT_MAX = 280;
/** How far back RSVPs to the collective's nights count. */
export const NIGHT_WINDOW_DAYS = 90;

export type SourceKind = "free_day" | "night" | "list" | "applied";

/** One way one person showed up, as read from its table. `ref` names the row (e.g. "f12"); never the email. */
export interface SourceFact {
  ref: string;
  email: string;
  kind: SourceKind;
  at: string;
  /** Shown to members: "Free day, came in", "RSVP'd to Agents Building Night", "Stay-in-touch list". */
  label: string;
  name: string | null;
  /** What they wrote about their work (free-day or application form). */
  about: string | null;
}

/** Someone members may mark: their facts grouped by email. Server only (it holds the email). */
export interface Candidate {
  /** The ref the page uses for this person: the first of `refs`. */
  ref: string;
  refs: string[];
  email: string;
  name: string;
  about: string | null;
  sources: { kind: SourceKind; label: string; at: string }[];
  lastAt: string;
}

const KIND_ORDER: SourceKind[] = ["free_day", "applied", "night", "list"];

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);
/** Pure: free text with any email address or phone number taken out (what people type into "about" can hold one). */
export function scrubContact(text: string): string {
  return text
    .replace(/[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}/gi, "[contact removed]")
    .replace(/\+?\d[\d\s().-]{7,}\d/g, (m) =>
      // A year range ("2019-2024") isn't a phone number.
      /^\d{4}\s*[-–]\s*\d{4}$/.test(m.trim()) || m.replace(/\D/g, "").length < 7 ? m : "[contact removed]")
    .replace(/(^|[\s(])@[a-z0-9_]{3,}/gi, "$1[contact removed]")
    .trim();
}

/** Pure: a typed name with any address or handle dropped ("Rae Moss (@raetg)" → "Rae Moss"). */
export function cleanName(name: string | null | undefined): string {
  return scrubContact(name ?? "").replace(/\[contact removed\]/g, "").replace(/\([\s,;.\-]*\)/g, "").replace(/[\s(,;-]+$/, "").replace(/\s+/g, " ").trim();
}

export const normEmail = (e: string | null | undefined) => (e ?? "").trim().toLowerCase();

/**
 * Pure: facts → one candidate per email, newest activity first. `excluded` holds the emails left out (members in
 * standing or co-op, disabled accounts, unsubscribed, opted out of notes, said "No thanks"). Someone with no name on
 * any source is left out too: members can't recognise an address they never see.
 */
export function groupCandidates(facts: readonly SourceFact[], excluded: ReadonlySet<string>): Candidate[] {
  const byEmail = new Map<string, SourceFact[]>();
  for (const f of facts) {
    const email = normEmail(f.email);
    if (!email || !email.includes("@") || excluded.has(email)) continue;
    byEmail.set(email, [...(byEmail.get(email) ?? []), f]);
  }
  const out: Candidate[] = [];
  for (const [email, list] of byEmail) {
    const newest = [...list].sort((a, b) => b.at.localeCompare(a.at));
    // A name is what the person typed: an address or @handle typed into it is taken out too.
    const name = newest.map((f) => cleanName(f.name)).find((n) => !!n);
    if (!name) continue;
    const raw = newest.map((f) => f.about?.trim()).find((a) => !!a);
    const about = raw ? scrubContact(raw) : null;
    const refs = [...list]
      .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.ref.localeCompare(b.ref))
      .map((f) => f.ref);
    // One line per (kind, label): two RSVPs to different nights are two lines, the same list twice is one.
    const seen = new Set<string>();
    const sources = newest.filter((f) => {
      const k = `${f.kind}|${f.label}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).map((f) => ({ kind: f.kind, label: f.label, at: f.at }));
    out.push({ ref: refs[0], refs, email, name: clip(name, 80), about: about ? clip(about, ABOUT_MAX) : null, sources, lastAt: newest[0].at });
  }
  return out.sort((a, b) => b.lastAt.localeCompare(a.lastAt) || a.name.localeCompare(b.name));
}

/** A member as other members see them: their name if they're in the directory, else "Sam K.". */
export function memberDisplayName(name: string, listed: boolean): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (listed || parts.length < 2) return parts.join(" ") || "A member";
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

export interface MarkRow {
  person_email: string;
  member_id: number;
  note: string | null;
  created_at: string;
}
export interface Marker {
  id: number;
  name: string;
  /** show_in_directory === true */
  listed: boolean;
}

/** One person as a member (or an admin) sees them. Nothing here can reach them: no email, phone or handle. */
export interface PersonView {
  ref: string;
  name: string;
  about: string | null;
  sources: { kind: SourceKind; label: string; at: string }[];
  marks: { by: string; note: string | null; at: string; mine: boolean }[];
  markedByMe: boolean;
  reachOut: boolean;
}

/**
 * Pure: candidates + marks → what the page shows. `viewerId` is the member looking (null on the admin home);
 * `fullNames` shows markers by their full name (admins), else by `memberDisplayName`. Marks on people who are no
 * longer candidates (they joined, or unsubscribed) are dropped with them. Reach-out people first, by most marks.
 */
export function personViews(
  candidates: readonly Candidate[],
  marks: readonly MarkRow[],
  markers: ReadonlyMap<number, Marker>,
  opts: { viewerId: number | null; fullNames?: boolean; threshold?: number },
): PersonView[] {
  const threshold = opts.threshold ?? MARK_THRESHOLD;
  const byEmail = new Map<string, MarkRow[]>();
  for (const m of marks) byEmail.set(normEmail(m.person_email), [...(byEmail.get(normEmail(m.person_email)) ?? []), m]);
  const views = candidates.map((c): PersonView => {
    const mine = [...(byEmail.get(c.email) ?? [])].sort((a, b) => a.created_at.localeCompare(b.created_at));
    const shown = mine.map((m) => {
      const who = markers.get(m.member_id);
      return {
        by: who ? (opts.fullNames ? who.name : memberDisplayName(who.name, who.listed)) : "A member",
        note: m.note,
        at: m.created_at,
        mine: m.member_id === opts.viewerId,
      };
    });
    return {
      ref: c.ref, name: c.name, about: c.about, sources: c.sources, marks: shown,
      markedByMe: shown.some((m) => m.mine),
      reachOut: new Set(mine.map((m) => m.member_id)).size >= threshold,
    };
  });
  return [...views.filter((v) => v.reachOut).sort((a, b) => b.marks.length - a.marks.length), ...views.filter((v) => !v.reachOut)];
}

/** Pure: a note as typed → what's saved (trimmed, one line, at most NOTE_MAX), or null. */
export function cleanNote(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const s = input.replace(/\s+/g, " ").trim();
  return s ? s.slice(0, NOTE_MAX) : null;
}

/** Pure: the chat post when someone reaches the threshold. Names only; never contact details. */
export function reachOutMessage(name: string, markedBy: readonly string[], pageUrl: string): string {
  const who = markedBy.length <= 2 ? markedBy.join(" and ") : `${markedBy.slice(0, -1).join(", ")} and ${markedBy[markedBy.length - 1]}`;
  return `🌱 ${markedBy.length} members would like ${name} here: ${who}\nCould someone reach out personally? ${pageUrl}`;
}
