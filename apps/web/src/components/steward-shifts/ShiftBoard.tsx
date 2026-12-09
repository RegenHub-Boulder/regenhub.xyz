"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import type { BoardShift } from "@/lib/stewardShiftsData";
import { CADENCE_WORDS, creditWords } from "@/lib/stewardShifts";

async function post(body: Record<string, unknown>) {
  const res = await fetch("/api/portal/steward-shifts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? "Couldn't save");
}

/** The member's board (/portal/steward-shifts): their own shifts first, then the rest. */
type Months = { monthLabel: string; lastMonth: string; lastMonthLabel: string };

export function ShiftBoard({ shifts, commitNoteMax, checkinNoteMax, ...months }: Months & {
  shifts: BoardShift[]; commitNoteMax: number; checkinNoteMax: number;
}) {
  if (shifts.length === 0) return <p className="text-sm text-muted">No shifts on the board yet.</p>;
  const mine = shifts.filter((s) => s.mine);
  const rest = shifts.filter((s) => !s.mine);
  return (
    <div className="space-y-8">
      {mine.length > 0 && (
        <section aria-labelledby="yours" className="space-y-2">
          <h2 id="yours" className="text-sm font-semibold">Yours</h2>
          <ul className="divide-y divide-rule border-y border-rule">
            {mine.map((s) => <ShiftItem key={s.id} shift={s} {...months} commitNoteMax={commitNoteMax} checkinNoteMax={checkinNoteMax} />)}
          </ul>
        </section>
      )}
      {rest.length > 0 && (
        <section aria-labelledby="board" className="space-y-2">
          <h2 id="board" className="text-sm font-semibold">{mine.length ? "Other shifts" : "The board"}</h2>
          <ul className="divide-y divide-rule border-y border-rule" data-testid="shift-list">
            {rest.map((s) => <ShiftItem key={s.id} shift={s} {...months} commitNoteMax={commitNoteMax} checkinNoteMax={checkinNoteMax} />)}
          </ul>
        </section>
      )}
    </div>
  );
}

function ShiftItem({ shift: s, monthLabel, lastMonth, lastMonthLabel, commitNoteMax, checkinNoteMax }: Months & {
  shift: BoardShift; commitNoteMax: number; checkinNoteMax: number;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState("");
  const [checkin, setCheckin] = useState(s.mine?.checkin?.note ?? "");
  const [editing, setEditing] = useState(!s.mine?.checkin);
  const [lastNote, setLastNote] = useState("");

  async function run(body: Record<string, unknown>): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      await post(body);
      setAsking(false);
      router.refresh();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save");
      return false;
    } finally {
      setBusy(false);
    }
  }

  const holders = s.holders.length ? s.holders.join(", ") : "Nobody yet";
  const places = s.openSlots === 0 ? "Full" : s.openSlots === 1 ? "1 place open" : `${s.openSlots} places open`;

  return (
    <li className="py-4 space-y-2" data-testid="shift">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p className="font-medium">{s.title}</p>
        <p className="text-sm">
          <span className={s.creditCents ? "text-ok" : "text-muted"}>{creditWords(s.creditCents)}</span>
          {s.creditCents ? <span className="text-muted"> a month</span> : null}
        </p>
      </div>
      {s.description && <p className="text-sm text-muted">{s.description}</p>}
      <p className="text-xs text-muted">
        {CADENCE_WORDS[s.cadence]} · Held by {holders} · {places}
        {s.waiting > 0 && !s.mine ? ` · ${s.waiting} waiting for an admin` : ""}
      </p>

      {s.mine?.status === "pending_approval" && (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span className="text-warn">You asked for this. An admin confirms it before the credit starts.</span>
          <Button type="button" disabled={busy} className="btn-glass" onClick={() => run({ action: "step_down", commitmentId: s.mine!.commitmentId })}>
            Withdraw
          </Button>
        </div>
      )}

      {s.mine?.status === "active" && (
        <div className="space-y-2">
          {s.mine.checkin && !editing ? (
            <p className="text-sm">
              <span className={s.mine.checkin.verified ? "text-ok" : "text-note"}>
                {monthLabel}: {s.mine.checkin.verified ? "checked in, verified" : "checked in"}
              </span>
              <span className="text-muted"> · &ldquo;{s.mine.checkin.note}&rdquo;</span>
              {!s.mine.checkin.verified && (
                <button type="button" className="ml-2 text-sage underline" onClick={() => setEditing(true)}>Edit</button>
              )}
            </p>
          ) : (
            <form
              className="flex flex-col sm:flex-row gap-2"
              onSubmit={(e) => { e.preventDefault(); void run({ action: "checkin", commitmentId: s.mine!.commitmentId, note: checkin }).then((ok) => ok && setEditing(false)); }}
            >
              <input
                value={checkin}
                onChange={(e) => setCheckin(e.target.value)}
                maxLength={checkinNoteMax}
                required
                placeholder="Stocked coffee and snacks, cleared the fridge on Fridays"
                aria-label={`What you did for ${s.title} in ${monthLabel}`}
                className="flex-1 bg-transparent border border-rule rounded-md px-3 py-1.5 text-sm"
              />
              <Button type="submit" disabled={busy || !checkin.trim()} className="btn-primary-glass">Check in for {monthLabel}</Button>
            </form>
          )}
          {s.mine.lastCheckin === null && (
            <form
              className="flex flex-col sm:flex-row gap-2"
              onSubmit={(e) => { e.preventDefault(); void run({ action: "checkin", commitmentId: s.mine!.commitmentId, note: lastNote, month: lastMonth }); }}
            >
              <input
                value={lastNote}
                onChange={(e) => setLastNote(e.target.value)}
                maxLength={checkinNoteMax}
                required
                placeholder={`No check-in for ${lastMonthLabel} yet: what did you do?`}
                aria-label={`What you did for ${s.title} in ${lastMonthLabel}`}
                className="flex-1 bg-transparent border border-rule rounded-md px-3 py-1.5 text-sm"
              />
              <Button type="submit" disabled={busy || !lastNote.trim()} className="btn-glass">Check in for {lastMonthLabel}</Button>
            </form>
          )}
          <button
            type="button"
            disabled={busy}
            className="text-xs text-muted underline hover:text-foreground"
            onClick={() => { if (confirm(`Step down from ${s.title}? Your credit for it stops.`)) void run({ action: "step_down", commitmentId: s.mine!.commitmentId }); }}
          >
            Step down
          </button>
        </div>
      )}

      {!s.mine && s.openSlots > 0 && (
        asking ? (
          <form className="flex flex-col sm:flex-row gap-2" onSubmit={(e) => { e.preventDefault(); void run({ action: "commit", shiftId: s.id, note }); }}>
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={commitNoteMax}
              placeholder="Optional: when you'll do it"
              aria-label={`Note for ${s.title}`}
              className="flex-1 bg-transparent border border-rule rounded-md px-3 py-1.5 text-sm"
            />
            <div className="flex gap-2">
              <Button type="submit" disabled={busy} className="btn-primary-glass">Ask for this shift</Button>
              <Button type="button" disabled={busy} onClick={() => setAsking(false)} className="btn-glass">Cancel</Button>
            </div>
          </form>
        ) : (
          <Button type="button" onClick={() => setAsking(true)} className="btn-glass">I&apos;ll take this on</Button>
        )
      )}
      {error && <p className="text-sm text-danger">{error}</p>}
    </li>
  );
}
