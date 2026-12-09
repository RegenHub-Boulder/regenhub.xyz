/**
 * Warm leads and their outreach (T-661; family meeting 12-09): the one data layer for People → Outreach on the site
 * and the MCP lead tools (list_warm_leads, annotate_lead, claim_lead, export_leads_csv).
 *
 * A lead is a person by email (lowercased, trimmed) who has shown up in one of four places and isn't a member:
 *   - free_day     a free-day claim (never used, or came in)
 *   - day_pass     a day pass bought (purchases) or passes still on a member row that isn't in standing
 *   - interest     the stay-in-touch list (`interests`)
 *   - application  an application that wasn't turned down
 * Left out: members in standing (lib/memberStanding.ts), co-op members, site admins and disabled members (by email); anyone
 * unsubscribed, opted out of notes after nights, "No thanks" on a Techne sign-in, or suppressed by SES (a bounce or a
 * complaint); and applications an admin turned down.
 *
 * Joined with migration 078's `lead_outreach` (status, location, who claimed it, last contacted, next follow-up) and
 * `lead_outreach_notes`, plus members' "I'd like them here" notes (migration 075) as context. Visits are distinct
 * Boulder days with a granted door entry on the lead's member row (a free-day code carries that member id).
 *
 * Who sees it: co-op members and site admins only (requireApprovalsViewer on the site; the coop tier on the MCP). It
 * holds emails: never on a public page.
 */
import type { createServiceClient } from "@/lib/supabase/admin";
import { readAll } from "@/lib/supabase/readAll";
import { PAYING_STATUSES, isMemberInStanding } from "@/lib/memberStanding";

type Admin = ReturnType<typeof createServiceClient>;

export const LEAD_STATUSES = ["new", "prime_boulder", "contacted", "not_in_boulder", "not_a_fit", "converted"] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];
export const LEAD_STATUS_LABEL: Record<LeadStatus, string> = {
  new: "New",
  prime_boulder: "Prime Boulder",
  contacted: "Contacted",
  not_in_boulder: "Not in Boulder",
  not_a_fit: "Not a fit",
  converted: "Converted",
};

export const LEAD_SOURCES = ["free_day", "day_pass", "interest", "application"] as const;
export type LeadSource = (typeof LEAD_SOURCES)[number];

export const LOCATION_MAX = 200;
export const NOTE_MAX = 1000;

export const normLeadEmail = (e: string | null | undefined) => (e ?? "").trim().toLowerCase();
const isEmail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

/** One place a lead showed up. */
export interface LeadFact {
  source: LeadSource;
  email: string;
  name: string | null;
  at: string;
  /** In words: "Free day, never used", "Day pass, 2 left", "Stay-in-touch list", "Applied (pending)". */
  label: string;
  about?: string | null;
  telegram?: string | null;
  /** A free day that was used. */
  cameIn?: boolean;
  /** Day passes still unused on their member row. */
  passesLeft?: number;
}

export interface OutreachRow {
  email: string;
  status: LeadStatus;
  location_note: string | null;
  claimed_by_member_id: number | null;
  claimed_at: string | null;
  last_contacted_at: string | null;
  next_followup_at: string | null;
}

export interface NoteRow {
  lead_email: string;
  author_member_id: number | null;
  note: string;
  created_at: string;
}

export interface LeadNote {
  by: string;
  byId: number | null;
  at: string;
  text: string;
  /** A note added here, or a member's "I'd like them here" mark. */
  kind: "note" | "mark";
}

export interface Lead {
  email: string;
  name: string;
  sources: { source: LeadSource; label: string; at: string }[];
  firstSeen: string;
  lastSeen: string;
  about: string | null;
  telegram: string | null;
  /** Distinct days with a granted door entry (at least 1 for a used free day). */
  visits: number;
  freeDay: "unused" | "visited" | null;
  passesLeft: number;
  status: LeadStatus;
  locationNote: string | null;
  claimedBy: { id: number; name: string } | null;
  claimedAt: string | null;
  lastContactedAt: string | null;
  nextFollowupAt: string | null;
  notes: LeadNote[];
}

const STATUS_RANK: Record<LeadStatus, number> = { prime_boulder: 0, new: 1, contacted: 2, not_in_boulder: 3, not_a_fit: 4, converted: 5 };

/**
 * Pure: the leads from their facts. One lead per normalized email, `excluded` emails dropped, joined with outreach
 * rows, notes and visit counts. Sorted: Prime Boulder, then New, then the rest; most recently seen first in each.
 */
export function buildLeads(input: {
  facts: readonly LeadFact[];
  excluded: ReadonlySet<string>;
  outreach?: readonly OutreachRow[];
  notes?: readonly NoteRow[];
  marks?: readonly { person_email: string; member_id: number; note: string | null; created_at: string }[];
  visits?: ReadonlyMap<string, number>;
  memberNames?: ReadonlyMap<number, string>;
}): Lead[] {
  const name = (id: number | null) => (id == null ? "A member" : input.memberNames?.get(id) ?? `Member ${id}`);
  const outreach = new Map((input.outreach ?? []).map((o) => [normLeadEmail(o.email), o]));
  const notesOf = new Map<string, LeadNote[]>();
  const addNote = (email: string, n: LeadNote) => notesOf.set(email, [...(notesOf.get(email) ?? []), n]);
  for (const n of input.notes ?? []) {
    addNote(normLeadEmail(n.lead_email), { by: name(n.author_member_id), byId: n.author_member_id, at: n.created_at, text: n.note, kind: "note" });
  }
  for (const m of input.marks ?? []) {
    addNote(normLeadEmail(m.person_email), {
      by: name(m.member_id), byId: m.member_id, at: m.created_at, text: m.note ? `I'd like them here: ${m.note}` : "I'd like them here", kind: "mark",
    });
  }

  const byEmail = new Map<string, LeadFact[]>();
  for (const f of input.facts) {
    const email = normLeadEmail(f.email);
    if (!email || !isEmail(email) || input.excluded.has(email)) continue;
    byEmail.set(email, [...(byEmail.get(email) ?? []), f]);
  }

  const leads: Lead[] = [];
  for (const [email, facts] of byEmail) {
    const sorted = [...facts].sort((a, b) => a.at.localeCompare(b.at));
    const latestNamed = [...sorted].reverse().find((f) => f.name?.trim());
    const freeDays = sorted.filter((f) => f.source === "free_day");
    const cameIn = freeDays.some((f) => f.cameIn);
    const o = outreach.get(email);
    const visits = Math.max(input.visits?.get(email) ?? 0, cameIn ? 1 : 0);
    leads.push({
      email,
      name: latestNamed?.name?.trim() ?? "",
      sources: sorted.map((f) => ({ source: f.source, label: f.label, at: f.at })),
      firstSeen: sorted[0].at,
      lastSeen: sorted[sorted.length - 1].at,
      about: [...sorted].reverse().find((f) => f.about?.trim())?.about?.trim() ?? null,
      telegram: [...sorted].reverse().find((f) => f.telegram?.trim())?.telegram?.trim() ?? null,
      visits,
      freeDay: freeDays.length === 0 ? null : cameIn || visits > 0 ? "visited" : "unused",
      passesLeft: Math.max(0, ...sorted.map((f) => f.passesLeft ?? 0)),
      status: o?.status ?? "new",
      locationNote: o?.location_note ?? null,
      claimedBy: o?.claimed_by_member_id != null ? { id: o.claimed_by_member_id, name: name(o.claimed_by_member_id) } : null,
      claimedAt: o?.claimed_at ?? null,
      lastContactedAt: o?.last_contacted_at ?? null,
      nextFollowupAt: o?.next_followup_at ?? null,
      notes: (notesOf.get(email) ?? []).sort((a, b) => a.at.localeCompare(b.at)),
    });
  }
  return leads.sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.lastSeen.localeCompare(a.lastSeen));
}

// ── filters ──────────────────────────────────────────────────

/** The status filters on the page; the MCP also takes any single status. */
export const STATUS_FILTERS = [
  { key: "all", label: "All" },
  { key: "prime_boulder", label: "Prime Boulder" },
  { key: "new", label: "New / Untriaged" },
  { key: "unclaimed", label: "Unclaimed" },
  { key: "contacted", label: "Contacted" },
  { key: "out", label: "Not in Boulder / Not a fit" },
] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number]["key"] | LeadStatus;

export const SOURCE_FILTERS = [
  { key: "all", label: "Any source" },
  { key: "free_day_unused", label: "Free day never used" },
  { key: "free_day_visited", label: "Free day visited" },
  { key: "day_pass", label: "Day pass" },
  { key: "interest", label: "Stay in touch" },
  { key: "application", label: "Applied" },
] as const;
export type SourceFilter = (typeof SOURCE_FILTERS)[number]["key"] | "free_day";

export interface LeadFilter {
  status?: StatusFilter;
  source?: SourceFilter;
  unclaimedOnly?: boolean;
  hasVisited?: boolean;
  q?: string;
  limit?: number;
}

/** Pure: the leads a filter keeps, in order. */
export function filterLeads(leads: readonly Lead[], f: LeadFilter): Lead[] {
  const q = f.q?.trim().toLowerCase();
  const out = leads.filter((l) => {
    switch (f.status ?? "all") {
      case "all": break;
      case "unclaimed": if (l.claimedBy) return false; break;
      case "out": if (l.status !== "not_in_boulder" && l.status !== "not_a_fit") return false; break;
      default: if (l.status !== f.status) return false;
    }
    switch (f.source ?? "all") {
      case "all": break;
      case "free_day": if (!l.freeDay) return false; break;
      case "free_day_unused": if (l.freeDay !== "unused") return false; break;
      case "free_day_visited": if (l.freeDay !== "visited") return false; break;
      default: if (!l.sources.some((s) => s.source === f.source)) return false;
    }
    if (f.unclaimedOnly && l.claimedBy) return false;
    if (f.hasVisited === true && l.visits === 0) return false;
    if (f.hasVisited === false && l.visits > 0) return false;
    if (q) {
      const hay = [l.name, l.email, l.about, l.locationNote, l.telegram, ...l.notes.map((n) => n.text)].join("\n").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  return f.limit ? out.slice(0, f.limit) : out;
}

// ── CSV ──────────────────────────────────────────────────────

/**
 * One RFC 4180 cell. A value a spreadsheet would read as a formula (starting with = + - @, a tab or a carriage return)
 * gets a leading apostrophe, so "=HYPERLINK(…)" in a name stays text.
 */
export function csvCell(value: string | number | null | undefined): string {
  let s = value == null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const CSV_HEADERS = [
  "name", "email", "status", "location", "claimed_by", "last_contacted", "next_followup",
  "sources", "first_seen", "last_seen", "visits", "passes_left", "telegram", "about", "notes",
] as const;

/** A timestamp as Boulder's calendar day, YYYY-MM-DD ("" for none): the page, the MCP and the CSV all show this. */
export const boulderDate = (iso: string | null | undefined): string =>
  !iso ? "" : /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso // already a calendar day; don't shift it through UTC midnight
    : new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/Denver" });
const day = boulderDate;

/** Pure: the leads as CSV (CRLF line ends, a header row). */
export function leadsCsv(leads: readonly Lead[]): string {
  const rows = leads.map((l) => [
    l.name, l.email, LEAD_STATUS_LABEL[l.status], l.locationNote, l.claimedBy?.name ?? "", day(l.lastContactedAt), day(l.nextFollowupAt),
    l.sources.map((s) => `${s.label} (${day(s.at)})`).join("; "), day(l.firstSeen), day(l.lastSeen), l.visits, l.passesLeft,
    l.telegram, l.about, l.notes.map((n) => `${n.by}, ${day(n.at)}: ${n.text}`).join(" | "),
  ]);
  return [[...CSV_HEADERS], ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

// ── reads ────────────────────────────────────────────────────

type PgError = { code?: string; message?: string } | null;
/** A table or column that isn't there yet (its migration hasn't run). */
const isMissing = (e: PgError) => !!e && (e.code === "42P01" || e.code === "PGRST205" || e.code === "42703" || /does not exist|schema cache/.test(e.message ?? ""));

/** readAll, or [] when the table isn't there (e.g. 077's suppressions before it runs). */
async function readOptional<T>(label: string, page: (f: number, t: number) => PromiseLike<{ data: unknown; error: PgError }>): Promise<{ rows: T[]; missing: boolean }> {
  try {
    const first = await page(0, 0);
    if (isMissing(first.error)) return { rows: [], missing: true };
  } catch { /* the full read below reports it */ }
  return { rows: await readAll<T>(label, page as never), missing: false };
}

type MemberRow = { id: number; name: string; email: string | null; member_type: string | null; disabled: boolean | null; is_coop_member: boolean | null; is_admin: boolean | null; day_passes_balance: number | null; created_at: string };

/** Boulder's calendar day of a timestamp. */
const boulderDay = (iso: string) => boulderDate(iso);

export interface LeadRead {
  leads: Lead[];
  /** Every email any source knows (before exclusions): who may be annotated. */
  known: Set<string>;
  /** Migration 078 has run (statuses, claims and notes can be saved). */
  ready: boolean;
}

/** Every warm lead now. Throws on a failed read of a source table. */
export async function readLeads(admin: Admin): Promise<LeadRead> {
  const [members, subs, claims, apps, interests, purchases, unsubs, optouts, techne, suppressed, outreach, notes, marks] = await Promise.all([
    readAll<MemberRow>("members", (f, t) => admin.from("members")
      .select("id, name, email, member_type, disabled, is_coop_member, is_admin, day_passes_balance, created_at").order("id").range(f, t)),
    readAll<{ member_id: number; status: string; monthly_cents: number }>("subscriptions", (f, t) => admin.from("subscriptions")
      .select("member_id, status, monthly_cents").in("status", [...PAYING_STATUSES]).order("id").range(f, t)),
    readAll<{ id: number; email: string; name: string; status: string; created_at: string; activated_at: string | null; telegram: string | null }>(
      "free-day claims", (f, t) => admin.from("free_day_claims").select("*").order("id").range(f, t)),
    readAll<{ id: number; email: string; name: string; about: string | null; status: string; created_at: string; telegram: string | null }>(
      "applications", (f, t) => admin.from("applications").select("id, email, name, about, status, created_at, telegram").order("id").range(f, t)),
    readAll<{ id: number; email: string; name: string | null; created_at: string }>(
      "interests", (f, t) => admin.from("interests").select("id, email, name, created_at").order("id").range(f, t)),
    readAll<{ id: number; member_id: number | null; email: string | null; kind: string; passes_granted: number; created_at: string }>(
      "purchases", (f, t) => admin.from("purchases").select("id, member_id, email, kind, passes_granted, created_at").order("id").range(f, t)),
    readAll<{ email: string }>("unsubscribes", (f, t) => admin.from("email_unsubscribes").select("email").order("email").range(f, t)),
    readAll<{ email: string }>("night opt-outs", (f, t) => admin.from("night_followup_optouts").select("email").order("email").range(f, t)),
    readAll<{ did: string; email: string | null; newsletter: string | null }>(
      "techne people", (f, t) => admin.from("techne_people").select("did, email, newsletter").order("did").range(f, t)),
    readOptional<{ email: string }>("suppressions", (f, t) => admin.from("email_suppressions").select("email").order("email").range(f, t)),
    readOptional<OutreachRow>("lead outreach", (f, t) => admin.from("lead_outreach")
      .select("email, status, location_note, claimed_by_member_id, claimed_at, last_contacted_at, next_followup_at").order("email").range(f, t)),
    readOptional<NoteRow & { id: number }>("lead notes", (f, t) => admin.from("lead_outreach_notes")
      .select("id, lead_email, author_member_id, note, created_at").order("id").range(f, t)),
    readAll<{ person_email: string; member_id: number; note: string | null; created_at: string }>("member marks", (f, t) => admin.from("member_marks")
      .select("id, person_email, member_id, note, created_at").order("id").range(f, t)),
  ]);

  const subsOf = new Map<number, { status: string; monthly_cents: number }[]>();
  for (const s of subs) subsOf.set(s.member_id, [...(subsOf.get(s.member_id) ?? []), s]);
  const isIn = (m: MemberRow) => !!m.disabled || !!m.is_coop_member || !!m.is_admin || isMemberInStanding(m, subsOf.get(m.id) ?? []);

  const excluded = new Set<string>();
  for (const m of members) if (m.email && isIn(m)) excluded.add(normLeadEmail(m.email));
  for (const u of [...unsubs, ...optouts, ...suppressed.rows]) excluded.add(normLeadEmail(u.email));
  for (const p of techne) if (p.newsletter === "declined" && p.email) excluded.add(normLeadEmail(p.email));
  for (const a of apps) if (a.status === "rejected") excluded.add(normLeadEmail(a.email));

  const memberById = new Map(members.map((m) => [m.id, m]));
  const facts: LeadFact[] = [];
  for (const c of claims) {
    const came = c.status === "activated" || !!c.activated_at;
    // A declined request is not a warm lead (as a rejected application isn't).
    if (c.status === "cancelled" && !came) continue;
    facts.push({ source: "free_day", email: c.email, name: c.name, at: c.activated_at ?? c.created_at, cameIn: came,
      label: came ? "Free day, came in" : c.status === "expired" ? "Free day, lapsed unused"
        : c.status === "pending" ? "Free day requested" : "Free day, never used",
      about: (c as { about?: string | null }).about ?? null, telegram: c.telegram ?? null });
  }
  for (const a of apps) {
    if (a.status === "rejected") continue;
    facts.push({ source: "application", email: a.email, name: a.name, at: a.created_at, label: `Applied (${a.status})`, about: a.about, telegram: a.telegram });
  }
  for (const i of interests) {
    facts.push({ source: "interest", email: i.email, name: i.name, at: i.created_at, label: "Stay-in-touch list" });
  }
  // Passes still unused on a member row. An approved free day that hasn't been used is one pass there (the 016/036
  // trigger): that pass is the free day, not a day pass.
  const freeDayPass = new Set(claims.filter((c) => c.status === "reserved").map((c) => normLeadEmail(c.email)));
  const passesLeftOf = (m: MemberRow | undefined) =>
    m ? Math.max(0, (m.day_passes_balance ?? 0) - (m.email && freeDayPass.has(normLeadEmail(m.email)) ? 1 : 0)) : 0;
  const boughtBy = new Set<number>();
  for (const p of purchases) {
    const m = p.member_id != null ? memberById.get(p.member_id) : undefined;
    const email = p.email ?? m?.email;
    if (!email) continue;
    if (p.member_id != null) boughtBy.add(p.member_id);
    facts.push({ source: "day_pass", email, name: m?.name ?? null, at: p.created_at,
      label: p.kind === "five_pack" ? "Bought a 5-pack" : "Bought a day pass", passesLeft: passesLeftOf(m) });
  }
  // Passes given (a gift) with nothing bought: still a pass waiting to be used.
  for (const m of members) {
    if (!m.email || boughtBy.has(m.id)) continue;
    const left = passesLeftOf(m);
    if (left <= 0) continue;
    facts.push({ source: "day_pass", email: m.email, name: m.name, at: m.created_at,
      label: `${left} day pass${left === 1 ? "" : "es"} unused`, passesLeft: left });
  }

  // Visits: granted entries on each lead's member row(s), as distinct Boulder days.
  const known = new Set(facts.map((f) => normLeadEmail(f.email)).filter(Boolean));
  const leadMembers = members.filter((m) => m.email && known.has(normLeadEmail(m.email)) && !excluded.has(normLeadEmail(m.email)));
  const visits = new Map<string, number>();
  if (leadMembers.length) {
    const emailOf = new Map(leadMembers.map((m) => [m.id, normLeadEmail(m.email)]));
    // In chunks, so the member-id list stays well inside a GET URL however many leads there are.
    const ids = [...emailOf.keys()];
    const entries: { id: number; member_id: number; created_at: string }[] = [];
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      entries.push(...await readAll<{ id: number; member_id: number; created_at: string }>("door entries", (f, t) => admin.from("access_logs")
        .select("id, member_id, created_at").in("member_id", chunk).eq("result", "granted").order("id").range(f, t)));
    }
    const days = new Map<string, Set<string>>();
    for (const e of entries) {
      const email = emailOf.get(e.member_id);
      if (!email) continue;
      days.set(email, (days.get(email) ?? new Set()).add(boulderDay(e.created_at)));
    }
    for (const [email, d] of days) visits.set(email, d.size);
  }

  const memberNames = new Map(members.map((m) => [m.id, m.name]));
  return {
    leads: buildLeads({ facts, excluded, outreach: outreach.rows, notes: notes.rows, marks, visits, memberNames }),
    known,
    ready: !outreach.missing && !notes.missing,
  };
}

// ── writes ───────────────────────────────────────────────────

export interface LeadActor {
  id: number;
  /** A site admin may release someone else's claim. */
  isAdmin: boolean;
}

export type LeadWrite = { ok: true; lead: Lead | null; message: string } | { ok: false; status: number; error: string };

export const NOT_READY = "Lead outreach starts once migration 078 runs.";

export interface Annotation {
  status?: string | null;
  /** "" clears it. */
  locationNote?: string | null;
  /** An ISO date or timestamp; "" clears it. */
  nextFollowupAt?: string | null;
  note?: string | null;
}

/** Pure: check an annotation. An error message, or the RPC arguments. */
export function checkAnnotation(a: Annotation): { error: string } | {
  p_status: LeadStatus | null; p_location_note: string | null; p_clear_location: boolean;
  p_next_followup_at: string | null; p_clear_followup: boolean; p_note: string | null;
} {
  const status = a.status == null || a.status === "" ? null : a.status;
  if (status !== null && !(LEAD_STATUSES as readonly string[]).includes(status)) return { error: `Status must be one of ${LEAD_STATUSES.join(", ")}.` };
  const location = a.locationNote == null ? null : a.locationNote.trim();
  if (location && location.length > LOCATION_MAX) return { error: `Keep the location under ${LOCATION_MAX} characters.` };
  let followup: string | null = null;
  const fu = a.nextFollowupAt == null ? null : a.nextFollowupAt.trim();
  if (fu) {
    // Only a real calendar date (YYYY-MM-DD, noon-ish in Boulder) or a full ISO timestamp: "Dec 15" or 2026-02-30 is refused.
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(fu);
    // Hours 00-23, minutes and seconds 00-59, an offset up to ±14:00: nothing a parser would roll over.
    const iso = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]((0\d|1[0-3]):[0-5]\d|14:00))$/.test(fu);
    const t = Date.parse(dateOnly ? `${fu}T18:00:00Z` : fu);
    // The calendar date itself must exist (2026-02-30 and T24:00 roll over; refuse them), checked on its own.
    const realDay = !Number.isNaN(Date.parse(`${fu.slice(0, 10)}T00:00:00Z`))
      && new Date(`${fu.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) === fu.slice(0, 10)
      && !/T24:/.test(fu);
    if (!(dateOnly || iso) || Number.isNaN(t) || !realDay) return { error: "Next follow-up must be a date (YYYY-MM-DD)." };
    followup = new Date(t).toISOString();
  }
  const note = a.note == null ? null : a.note.trim();
  if (note && note.length > NOTE_MAX) return { error: `Keep a note under ${NOTE_MAX} characters.` };
  if (status === null && location === null && fu === null && !note) return { error: "Nothing to change." };
  return {
    p_status: status as LeadStatus | null,
    p_location_note: location || null, p_clear_location: location === "",
    p_next_followup_at: followup, p_clear_followup: fu === "",
    p_note: note || null,
  };
}

async function leadFor(admin: Admin, rawEmail: unknown): Promise<{ email: string; read: LeadRead } | LeadWrite> {
  const email = typeof rawEmail === "string" ? normLeadEmail(rawEmail) : "";
  if (!email || !isEmail(email)) return { ok: false, status: 400, error: "Give the lead's email." };
  const read = await readLeads(admin);
  if (!read.ready) return { ok: false, status: 503, error: NOT_READY };
  if (!read.known.has(email)) return { ok: false, status: 404, error: "That email isn't a lead (no free day, day pass, list signup or application)." };
  return { email, read };
}

const after = async (admin: Admin, email: string): Promise<Lead | null> =>
  (await readLeads(admin)).leads.find((l) => l.email === email) ?? null;

/** Change a lead's status, location or next follow-up, and/or add a note signed by `actor`. */
export async function annotateLead(admin: Admin, actor: LeadActor, rawEmail: unknown, a: Annotation): Promise<LeadWrite> {
  const checked = checkAnnotation(a);
  if ("error" in checked) return { ok: false, status: 400, error: checked.error };
  const found = await leadFor(admin, rawEmail);
  if ("ok" in found) return found;
  const { error } = await admin.rpc("annotate_lead_outreach", { p_email: found.email, p_member_id: actor.id, ...checked });
  if (error) throw new Error(`annotate_lead_outreach: ${error.message}`);
  return { ok: true, lead: await after(admin, found.email), message: "Saved." };
}

export const CLAIM_ACTIONS = ["claim", "unclaim", "contacted"] as const;
export type ClaimAction = (typeof CLAIM_ACTIONS)[number];

/** Claim a lead to call, let it go, or mark it contacted. Someone else's claim stays theirs unless a site admin releases it. */
export async function claimLead(admin: Admin, actor: LeadActor, rawEmail: unknown, action: unknown): Promise<LeadWrite> {
  if (!(CLAIM_ACTIONS as readonly unknown[]).includes(action)) return { ok: false, status: 400, error: "Action must be claim, unclaim or contacted." };
  const found = await leadFor(admin, rawEmail);
  if ("ok" in found) return found;
  const { data, error } = await admin.rpc("claim_lead_outreach", {
    p_email: found.email, p_member_id: actor.id, p_action: action, p_override: action === "unclaim" && actor.isAdmin,
  });
  if (error) throw new Error(`claim_lead_outreach: ${error.message}`);
  const row = (Array.isArray(data) ? data[0] : data) as { claimed_by: number | null; ok: boolean } | null;
  if (row && !row.ok) {
    const holder = found.read.leads.find((l) => l.email === found.email)?.claimedBy?.name ?? "another member";
    return { ok: false, status: 409, error: `${holder} has claimed this lead.` };
  }
  const message = action === "claim" ? "Claimed: it's yours to call." : action === "unclaim" ? "Let go." : "Marked contacted.";
  return { ok: true, lead: await after(admin, found.email), message };
}

/** Pure: a filter from a URL's query (the page and the CSV link share it). Unknown values are ignored. */
export function filterFromParams(p: URLSearchParams | Record<string, string | string[] | undefined>): LeadFilter {
  const get = (k: string): string | undefined => {
    const v = p instanceof URLSearchParams ? p.get(k) ?? undefined : (p as Record<string, unknown>)[k];
    const first = Array.isArray(v) ? v[0] : v;
    return typeof first === "string" ? first : undefined;
  };
  const status = get("status");
  const source = get("source");
  const statusKeys: readonly string[] = [...STATUS_FILTERS.map((s) => s.key), ...LEAD_STATUSES];
  const sourceKeys: readonly string[] = [...SOURCE_FILTERS.map((s) => s.key), "free_day"];
  return {
    status: status && statusKeys.includes(status) ? (status as StatusFilter) : undefined,
    source: source && sourceKeys.includes(source) ? (source as SourceFilter) : undefined,
    unclaimedOnly: get("unclaimed") === "1" || undefined,
    hasVisited: get("visited") === "1" ? true : get("visited") === "0" ? false : undefined,
    q: get("q")?.slice(0, 100) || undefined,
  };
}
