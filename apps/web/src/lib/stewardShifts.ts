/**
 * Steward Shifts (T-664, migration 081): the hub's recurring jobs, each worth a monthly membership credit. A member
 * commits to a shift each month (Aaron and Jon Bo, 2026-12-09: "I commit to doing this each month, and I get this amount
 * off"), an admin confirms before the credit starts, the member checks in once a month and an admin verifies it.
 *
 * Pure: the rules and the month's credit summary. Reads and writes are in lib/stewardShiftsData.ts. Credits are
 * accounting only: nothing here or there touches Stripe or an invoice.
 */

export const SHIFT_TZ = "America/Denver";
export const CADENCES = ["weekly", "biweekly", "monthly"] as const;
export type Cadence = (typeof CADENCES)[number];
export type CommitmentStatus = "pending_approval" | "active" | "ended";

export const CADENCE_WORDS: Record<Cadence, string> = {
  weekly: "Every week",
  biweekly: "Every other week",
  monthly: "Once a month",
};

export const TITLE_MAX = 120;
export const DESCRIPTION_MAX = 1000;
export const COMMIT_NOTE_MAX = 500;
export const CHECKIN_NOTE_MAX = 1000;

export interface ShiftRow {
  id: number;
  slug: string;
  title: string;
  description: string;
  cadence: Cadence;
  monthly_credit_cents: number;
  max_holders: number;
  active: boolean;
  sort_order: number;
}

export interface CommitmentRow {
  id: number;
  shift_id: number;
  member_id: number;
  status: CommitmentStatus;
  started_at: string | null;
  ended_at: string | null;
  note: string | null;
  created_at: string;
}

export interface CheckinRow {
  id: number;
  commitment_id: number;
  period_month: string;
  note: string;
  checked_in_at: string;
  verified_at: string | null;
  verified_by_member_id: number | null;
}

export interface ShiftMember {
  id: number;
  name: string;
  disabled: boolean | null;
  /** In standing or a co-op member today (the rule for holding a shift, lib/memberMarksData.ts `mayMark`). */
  eligible: boolean;
}

/** "YYYY-MM" of an instant in Boulder time: the month a check-in counts for. */
export function periodMonth(at: Date | string = new Date()): string {
  const d = typeof at === "string" ? new Date(at) : at;
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: SHIFT_TZ, year: "numeric", month: "2-digit" }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get("year")}-${get("month")}`;
}

export function isPeriodMonth(s: unknown): s is string {
  return typeof s === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
}

/** The month before "YYYY-MM". */
export function previousMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

/** "December 2026" for "2026-12". */
export function monthWords(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

/** "$25" or "$12.50"; "No credit" for 0. */
export function creditWords(cents: number): string {
  if (!cents) return "No credit";
  return `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;
}

/**
 * Whether a commitment was held through `month`: confirmed (never one still waiting) in or before it, and not ended in
 * or before it. The one rule for a month's credit and for who may check in for it.
 */
export function heldThrough(c: Pick<CommitmentRow, "status" | "started_at" | "ended_at">, month: string): boolean {
  if (c.status === "pending_approval" || !c.started_at || periodMonth(c.started_at) > month) return false;
  return c.status === "active" || (!!c.ended_at && periodMonth(c.ended_at) > month);
}

const open = (c: Pick<CommitmentRow, "status">) => c.status === "pending_approval" || c.status === "active";

/** Places left to ask for: asked and held places both take one (migration 081's steward_shift_commit). */
export function openSlots(shift: Pick<ShiftRow, "id" | "max_holders">, commitments: readonly Pick<CommitmentRow, "shift_id" | "status">[]): number {
  const taken = commitments.filter((c) => c.shift_id === shift.id && open(c)).length;
  return Math.max(0, shift.max_holders - taken);
}

export const REFUSALS: Record<"not_found" | "duplicate" | "full", { status: number; error: string }> = {
  not_found: { status: 404, error: "That shift isn't on the board any more." },
  duplicate: { status: 409, error: "You've already asked for this shift." },
  full: { status: 409, error: "This shift is full." },
};

// ── The month's credits ─────────────────────────────────────────────────────

export interface CreditLine {
  commitmentId: number;
  shiftTitle: string;
  creditCents: number;
  checkedIn: boolean;
  verified: boolean;
  checkinNote: string | null;
}

export interface MemberCredit {
  memberId: number;
  name: string;
  lines: CreditLine[];
  /** Every held shift's credit. */
  creditCents: number;
  /** Only the shifts whose check-in for the month an admin verified. */
  verifiedCents: number;
}

/**
 * The credit each member has for `month`: one line per commitment that counts. A commitment counts for a month it was
 * held through: confirmed (`started_at`, so never one still waiting) in or before the month, and not ended in or before
 * it (`ended_at`'s month is later, or it is still active). So stepping down in December keeps November's credit and
 * forfeits December's, and archiving a shift (which ends its commitments) doesn't rewrite past months. A disabled member
 * gets nothing. For the current month (`thisMonth`) its member must also be in standing or a co-op member today; a
 * month that's over keeps the credit of someone who lapsed since, as standing can't be read back. The amount is the shift's
 * current credit. A month's credit is read-only: an admin applies it by hand.
 */
export function creditSummary(
  month: string,
  shifts: readonly ShiftRow[],
  commitments: readonly CommitmentRow[],
  members: readonly ShiftMember[],
  checkins: readonly CheckinRow[],
  thisMonth: string = periodMonth(),
): MemberCredit[] {
  const shiftById = new Map(shifts.map((s) => [s.id, s]));
  const memberById = new Map(members.map((m) => [m.id, m]));
  const checkinOf = new Map(checkins.filter((c) => c.period_month === month).map((c) => [c.commitment_id, c]));
  const byMember = new Map<number, MemberCredit>();
  for (const c of commitments) {
    if (!heldThrough(c, month)) continue;
    const shift = shiftById.get(c.shift_id);
    const member = memberById.get(c.member_id);
    if (!shift || !member || member.disabled) continue;
    if (month >= thisMonth && !member.eligible) continue;
    const checkin = checkinOf.get(c.id);
    const line: CreditLine = {
      commitmentId: c.id,
      shiftTitle: shift.title,
      creditCents: shift.monthly_credit_cents,
      checkedIn: !!checkin,
      verified: !!checkin?.verified_at,
      checkinNote: checkin?.note ?? null,
    };
    const row = byMember.get(member.id) ?? { memberId: member.id, name: member.name, lines: [], creditCents: 0, verifiedCents: 0 };
    row.lines.push(line);
    row.creditCents += line.creditCents;
    if (line.verified) row.verifiedCents += line.creditCents;
    byMember.set(member.id, row);
  }
  return [...byMember.values()].sort((a, b) => b.creditCents - a.creditCents || a.name.localeCompare(b.name));
}

/**
 * A CSV cell. A value a spreadsheet would read as a formula (=, +, -, @, tab, return) gets a leading apostrophe, since a
 * shift title or a check-in note is typed by a person; quotes double and the cell is quoted when it must be.
 */
export function csvCell(v: string | number): string {
  let s = String(v);
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const dollars = (cents: number) => (cents / 100).toFixed(2);

/** The month's summary as CSV: one row per member per shift, for a sheet. Names, no emails. */
export function creditCsv(month: string, rows: readonly MemberCredit[]): string {
  const lines = [["Month", "Member", "Member id", "Shift", "Monthly credit ($)", "Checked in", "Verified", "Check-in note"].join(",")];
  for (const r of rows) {
    for (const l of r.lines) {
      lines.push([month, r.name, r.memberId, l.shiftTitle, dollars(l.creditCents), l.checkedIn ? "yes" : "no",
        l.verified ? "yes" : "no", l.checkinNote ?? ""].map(csvCell).join(","));
    }
  }
  return `${lines.join("\r\n")}\r\n`;
}

// ── Shift input ─────────────────────────────────────────────────────────────

export interface ShiftInput {
  title: string;
  description: string;
  cadence: Cadence;
  monthly_credit_cents: number;
  max_holders: number;
  sort_order: number;
}

export function slugify(title: string): string {
  return title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "") || "shift";
}

/** Check an admin's shift form. Credit comes in as dollars (what the form shows) or cents. */
export function parseShiftInput(body: Record<string, unknown>): { ok: true; value: ShiftInput } | { ok: false; error: string } {
  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (!title || title.length > TITLE_MAX) return { ok: false, error: `Give the shift a title (up to ${TITLE_MAX} characters).` };
  const description = typeof body.description === "string" ? body.description.trim() : "";
  if (description.length > DESCRIPTION_MAX) return { ok: false, error: `Keep the description under ${DESCRIPTION_MAX} characters.` };
  const cadence = body.cadence;
  if (!CADENCES.includes(cadence as Cadence)) return { ok: false, error: "Pick how often: every week, every other week or once a month." };
  const cents = body.monthly_credit_cents !== undefined
    ? Number(body.monthly_credit_cents)
    : Math.round(Number(body.monthly_credit_dollars ?? 0) * 100);
  if (!Number.isInteger(cents) || cents < 0 || cents > 1_000_000) return { ok: false, error: "The monthly credit is a dollar amount, 0 or more." };
  const max = Number(body.max_holders ?? 1);
  if (!Number.isInteger(max) || max < 1 || max > 50) return { ok: false, error: "How many people can hold it: 1 or more." };
  const sort = Number(body.sort_order ?? 0);
  if (!Number.isInteger(sort)) return { ok: false, error: "The order is a whole number." };
  return { ok: true, value: { title, description, cadence: cadence as Cadence, monthly_credit_cents: cents, max_holders: max, sort_order: sort } };
}

/**
 * The jobs named at the 2026-12-09 family meeting, as starting points: "Add starter shifts" makes them, and an admin
 * edits or archives each. Credit starts at $0: the meeting didn't set amounts, so an admin sets each one.
 */
export const STARTER_SHIFTS: readonly (ShiftInput & { slug: string })[] = [
  {
    slug: "supplies-and-snacks",
    title: "Supplies and snacks restock",
    description: "Keep coffee, snacks, toilet paper and cleaning supplies stocked: check what's low and order it.",
    cadence: "weekly", monthly_credit_cents: 0, max_holders: 1, sort_order: 10,
  },
  {
    slug: "kitchen-and-fridge",
    title: "Weekly kitchen and fridge reset",
    description: "Clear old food from the fridge, wipe the counters and run the dishes, once a week.",
    cadence: "weekly", monthly_credit_cents: 0, max_holders: 1, sort_order: 20,
  },
  {
    slug: "greeter-and-leads",
    title: "Walk-in greeter and lead follow-up",
    description: "Say hi to people trying the space, and follow up with new leads and people who've left.",
    cadence: "weekly", monthly_credit_cents: 0, max_holders: 2, sort_order: 30,
  },
  {
    slug: "space-and-plants",
    title: "Space and plants upkeep",
    description: "Water the plants, tidy the common areas and note anything that needs fixing.",
    cadence: "weekly", monthly_credit_cents: 0, max_holders: 1, sort_order: 40,
  },
];
