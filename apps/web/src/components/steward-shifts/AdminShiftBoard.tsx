"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import type { AdminBoard, AdminShift } from "@/lib/stewardShiftsData";
import { CADENCES, CADENCE_WORDS, creditWords, type Cadence } from "@/lib/stewardShifts";

const API = "/api/admin/steward-shifts";
/** A money column: "$0" rather than "No credit". */
const money = (cents: number) => (cents ? creditWords(cents) : "$0");
const day = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Denver" });

function shiftMonth(month: string, by: number) {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + by, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function useAction() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function act(body: Record<string, unknown>): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? "Couldn't save");
      router.refresh();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save");
      return false;
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, act };
}

/** /admin/steward-shifts: waiting asks, the shifts, and the month's credits. */
export function AdminShiftBoard({ board, monthLabel, thisMonth }: { board: AdminBoard; monthLabel: string; thisMonth: string }) {
  const { busy, error, act } = useAction();
  const [adding, setAdding] = useState(false);
  const live = board.shifts.filter((s) => s.active);
  const archived = board.shifts.filter((s) => !s.active);
  const total = board.summary.reduce((n, r) => n + r.creditCents, 0);
  const verified = board.summary.reduce((n, r) => n + r.verifiedCents, 0);

  return (
    <div className="space-y-10">
      <section aria-labelledby="shifts" className="space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="shifts" className="text-sm font-semibold">
            Shifts ({live.length}){board.waiting > 0 && <span className="ml-2 text-warn">{board.waiting} waiting to be confirmed</span>}
          </h2>
          <div className="flex gap-2">
            <Button type="button" className="btn-glass" disabled={busy} onClick={() => setAdding((a) => !a)}>
              {adding ? "Close" : "New shift"}
            </Button>
            <Button type="button" className="btn-glass" disabled={busy} onClick={() => act({ action: "seed" })}>
              Add starter shifts
            </Button>
          </div>
        </div>
        {error && <p className="text-sm text-danger">{error}</p>}
        {adding && <ShiftForm onDone={() => setAdding(false)} />}
        {live.length === 0 ? (
          <p className="text-sm text-muted">
            No shifts yet. &ldquo;Add starter shifts&rdquo; makes the four from the family meeting (supplies and snacks, kitchen
            and fridge, greeter and leads, space and plants) at no credit, for you to set.
          </p>
        ) : (
          <ul className="divide-y divide-rule border-y border-rule" data-testid="admin-shifts">
            {live.map((s) => <AdminShiftItem key={s.id} shift={s} monthLabel={monthLabel} />)}
          </ul>
        )}
        {archived.length > 0 && (
          <details className="text-sm">
            <summary className="cursor-pointer text-muted">Archived ({archived.length})</summary>
            <ul className="mt-2 space-y-1">
              {archived.map((s) => (
                <li key={s.id} className="flex items-center gap-3">
                  <span>{s.title}</span>
                  <button type="button" className="text-sage underline" disabled={busy} onClick={() => act({ action: "restore", shiftId: s.id })}>
                    Put back on the board
                  </button>
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>

      <section aria-labelledby="credits" className="space-y-3" data-testid="credit-summary">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="credits" className="text-sm font-semibold">Credits for {monthLabel}</h2>
          <nav aria-label="Month" className="flex gap-3 text-sm">
            <a className="text-sage underline" href={`?month=${shiftMonth(board.month, -1)}`}>← Earlier</a>
            {board.month < thisMonth && <a className="text-sage underline" href={`?month=${shiftMonth(board.month, 1)}`}>Later →</a>}
            <a className="text-sage underline" href={`${API}?month=${board.month}&format=csv`}>Download CSV</a>
          </nav>
        </div>
        <p className="text-xs text-muted">
          Shifts held through the month (confirmed, not ended in or before it); this month, only members still in standing.
          Each line uses the shift&apos;s credit as it is now. Apply them by hand; this page changes no bill.
        </p>
        {board.summary.length === 0 ? (
          <p className="text-sm text-muted">No one held a shift in {monthLabel}.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted border-b border-rule">
                <th className="py-1.5 font-normal">Member</th>
                <th className="py-1.5 font-normal">Shifts</th>
                <th className="py-1.5 font-normal text-right">Verified</th>
                <th className="py-1.5 font-normal text-right">Credit</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {board.summary.map((r) => (
                <tr key={r.memberId}>
                  <td className="py-2 align-top">{r.name}</td>
                  <td className="py-2 align-top text-muted">
                    {r.lines.map((l) => `${l.shiftTitle}${l.verified ? " ✓" : l.checkedIn ? " (checked in)" : " (no check-in)"}`).join(" · ")}
                  </td>
                  <td className="py-2 align-top text-right">{money(r.verifiedCents)}</td>
                  <td className="py-2 align-top text-right">{money(r.creditCents)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-rule font-medium">
                <td className="py-2" colSpan={2}>Total</td>
                <td className="py-2 text-right">{money(verified)}</td>
                <td className="py-2 text-right">{money(total)}</td>
              </tr>
            </tfoot>
          </table>
        )}
      </section>
    </div>
  );
}

function AdminShiftItem({ shift: s, monthLabel }: { shift: AdminShift; monthLabel: string }) {
  const { busy, error, act } = useAction();
  const [editing, setEditing] = useState(false);
  const open = s.commitments.filter((c) => c.status !== "ended");
  const held = open.filter((c) => c.status === "active").length;

  return (
    <li className="py-4 space-y-2" data-testid="admin-shift">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p className="font-medium">{s.title}</p>
        <p className="text-sm">
          {creditWords(s.monthly_credit_cents)}{s.monthly_credit_cents ? " a month" : ""}
          <span className="text-muted"> · {CADENCE_WORDS[s.cadence]} · {held} of {s.max_holders} held</span>
        </p>
      </div>
      {s.description && <p className="text-sm text-muted">{s.description}</p>}
      {open.length > 0 && (
        <ul className="text-sm space-y-1.5">
          {open.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span>{c.memberName}</span>
              {!c.memberEligible && <span className="text-danger">no longer a member: earns nothing until ended</span>}
              {c.status === "pending_approval" ? (
                <>
                  <span className="text-warn">asked {day(c.createdAt)}</span>
                  {c.note && <span className="text-muted">&ldquo;{c.note}&rdquo;</span>}
                  <button type="button" className="text-sage underline" disabled={busy} onClick={() => act({ action: "approve", commitmentId: c.id })}>Confirm</button>
                  <button type="button" className="text-muted underline" disabled={busy} onClick={() => act({ action: "end", commitmentId: c.id })}>Turn down</button>
                </>
              ) : (
                <>
                  <span className="text-muted">since {c.startedAt ? day(c.startedAt) : "—"}</span>
                  {c.checkin ? (
                    <>
                      <span className={c.checkin.verified ? "text-ok" : "text-note"}>
                        {monthLabel}: &ldquo;{c.checkin.note}&rdquo;
                      </span>
                      <button
                        type="button"
                        className="text-sage underline"
                        disabled={busy}
                        onClick={() => act({ action: c.checkin!.verified ? "unverify" : "verify", checkinId: c.checkin!.id })}
                      >
                        {c.checkin.verified ? "Verified · undo" : "Verify"}
                      </button>
                    </>
                  ) : (
                    <span className="text-muted">no check-in for {monthLabel}</span>
                  )}
                  <button
                    type="button"
                    className="text-muted underline"
                    disabled={busy}
                    onClick={() => { if (confirm(`End ${c.memberName}'s ${s.title}? Their credit for it stops.`)) void act({ action: "end", commitmentId: c.id }); }}
                  >
                    End
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-3 text-sm">
        <button type="button" className="text-sage underline" onClick={() => setEditing((e) => !e)}>{editing ? "Close" : "Edit"}</button>
        <button
          type="button"
          className="text-muted underline"
          disabled={busy}
          onClick={() => { if (confirm(`Archive ${s.title}? Anyone holding it is ended.`)) void act({ action: "archive", shiftId: s.id }); }}
        >
          Archive
        </button>
      </div>
      {editing && <ShiftForm shift={s} onDone={() => setEditing(false)} />}
      {error && <p className="text-sm text-danger">{error}</p>}
    </li>
  );
}

function ShiftForm({ shift, onDone }: { shift?: AdminShift; onDone: () => void }) {
  const { busy, error, act } = useAction();
  const [title, setTitle] = useState(shift?.title ?? "");
  const [description, setDescription] = useState(shift?.description ?? "");
  const [cadence, setCadence] = useState<Cadence>(shift?.cadence ?? "weekly");
  const [dollars, setDollars] = useState(shift ? String(shift.monthly_credit_cents / 100) : "0");
  const [max, setMax] = useState(String(shift?.max_holders ?? 1));
  const [order, setOrder] = useState(String(shift?.sort_order ?? 0));
  const field = "bg-transparent border border-rule rounded-md px-3 py-1.5 text-sm";

  return (
    <form
      className="space-y-2 border-l-2 border-rule pl-4"
      onSubmit={async (e) => {
        e.preventDefault();
        const ok = await act({
          action: shift ? "update" : "create",
          ...(shift ? { shiftId: shift.id } : {}),
          title, description, cadence,
          monthly_credit_dollars: Number(dollars),
          max_holders: Number(max),
          sort_order: Number(order),
        });
        if (ok) onDone();
      }}
    >
      <input className={`${field} w-full`} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title" aria-label="Title" required />
      <textarea className={`${field} w-full`} rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What it involves" aria-label="Description" />
      <div className="flex flex-wrap gap-3 text-sm">
        <label className="flex items-center gap-2">How often
          <select className={field} value={cadence} onChange={(e) => setCadence(e.target.value as Cadence)}>
            {CADENCES.map((c) => <option key={c} value={c}>{CADENCE_WORDS[c]}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2">Credit a month ($)
          <input className={`${field} w-24`} type="number" min={0} step="0.01" value={dollars} onChange={(e) => setDollars(e.target.value)} />
        </label>
        <label className="flex items-center gap-2">People
          <input className={`${field} w-16`} type="number" min={1} value={max} onChange={(e) => setMax(e.target.value)} />
        </label>
        <label className="flex items-center gap-2">Order
          <input className={`${field} w-16`} type="number" value={order} onChange={(e) => setOrder(e.target.value)} />
        </label>
      </div>
      <div className="flex items-center gap-2">
        <Button type="submit" disabled={busy} className="btn-primary-glass">{shift ? "Save" : "Add shift"}</Button>
        {error && <p className="text-sm text-danger">{error}</p>}
      </div>
    </form>
  );
}
