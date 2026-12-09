"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { LEAD_STATUSES, LEAD_STATUS_LABEL, LOCATION_MAX, NOTE_MAX, type Lead } from "@/lib/leadOutreach";

/** A stored timestamp as Boulder's calendar day, YYYY-MM-DD (what the date field holds). */
const boulderDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/Denver" }) : "");
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Denver" }) : "");

/** One lead: who, where they came from, and the actions (status, claim, contacted, location, follow-up, a note). */
export function LeadOutreachRow({ lead, ready, viewerId, isAdmin }: { lead: Lead; ready: boolean; viewerId: number; isAdmin: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [location, setLocation] = useState(lead.locationNote ?? "");
  const [followup, setFollowup] = useState(boulderDate(lead.nextFollowupAt));
  // A refresh (this member's save, or someone else's, or their agent's) brings the saved values back into the fields.
  useEffect(() => { setLocation(lead.locationNote ?? ""); }, [lead.locationNote]);
  useEffect(() => { setFollowup(boulderDate(lead.nextFollowupAt)); }, [lead.nextFollowupAt]);

  /** Only the fields this member changed, so a save never clears what someone else set meanwhile. */
  function changedDetails(): Record<string, string> | null {
    const out: Record<string, string> = {};
    if (location.trim() !== (lead.locationNote ?? "")) out.location_note = location;
    if (followup !== (boulderDate(lead.nextFollowupAt))) out.next_followup_at = followup;
    return Object.keys(out).length ? out : null;
  }

  async function send(body: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/leads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: lead.email, ...body }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? "Couldn't save.");
      setNote("");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save.");
    } finally {
      setBusy(false);
    }
  }

  const mine = lead.claimedBy?.id === viewerId;
  const off = busy || !ready;

  return (
    <li className="py-3 space-y-1.5" data-testid="lead-row" data-status={lead.status}>
      <div className="flex flex-col sm:flex-row sm:items-start gap-2 sm:gap-4">
        <div className="flex-1 min-w-0 space-y-0.5">
          <p className="text-sm">
            <span className="font-medium">{lead.name || lead.email}</span>{" "}
            <span className="text-muted break-all">{lead.email}</span>
            {lead.telegram && <span className="text-muted"> · {lead.telegram}</span>}
          </p>
          <p className="text-sm text-muted">
            {lead.sources.map((s) => `${s.label} ${day(s.at)}`).join(" · ")}
            {lead.passesLeft > 0 && <> · {lead.passesLeft} pass{lead.passesLeft === 1 ? "" : "es"} left</>}
            {lead.visits > 0 && <> · {lead.visits} visit{lead.visits === 1 ? "" : "s"}</>}
          </p>
          <p className="text-sm text-muted flex gap-1.5 items-center flex-wrap">
            <Badge className={lead.status === "prime_boulder" ? "text-warn" : ""}>{LEAD_STATUS_LABEL[lead.status]}</Badge>
            {lead.locationNote && <span>{lead.locationNote}</span>}
            <span>{lead.claimedBy ? (mine ? "You're calling" : `${lead.claimedBy.name} is calling`) : "Unclaimed"}</span>
            {lead.lastContactedAt && <span>· contacted {day(lead.lastContactedAt)}</span>}
            {lead.nextFollowupAt && <span>· follow up {day(lead.nextFollowupAt)}</span>}
          </p>
        </div>
        <div className="flex items-center gap-1.5 flex-wrap">
          <select aria-label={`Status for ${lead.name || lead.email}`} value={lead.status} disabled={off}
            onChange={(e) => send({ action: "annotate", status: e.target.value })}
            className="glass-input text-xs px-2 h-7 rounded">
            {LEAD_STATUSES.map((s) => <option key={s} value={s}>{LEAD_STATUS_LABEL[s]}</option>)}
          </select>
          {!lead.claimedBy && <button type="button" disabled={off} onClick={() => send({ action: "claim" })} className="btn-glass text-xs h-7 px-2">Claim to call</button>}
          {lead.claimedBy && (mine || isAdmin) && (
            <button type="button" disabled={off} onClick={() => send({ action: "unclaim" })} className="btn-glass text-xs h-7 px-2">Let go</button>
          )}
          <button type="button" disabled={off} onClick={() => send({ action: "contacted" })} className="btn-glass text-xs h-7 px-2">Contacted</button>
        </div>
      </div>

      <details className="text-sm text-muted">
        <summary className="cursor-pointer hover:text-foreground w-fit">
          Notes{lead.notes.length ? ` (${lead.notes.length})` : ""} and details
        </summary>
        <div className="mt-2 space-y-2">
          {lead.about && <p><span className="text-foreground">Working on:</span> {lead.about}</p>}
          {lead.notes.length > 0 && (
            <ul className="space-y-1">
              {lead.notes.map((n, i) => (
                <li key={i}><span className="text-foreground">{n.by}</span>, {day(n.at)}: {n.text}</li>
              ))}
            </ul>
          )}
          <form className="flex gap-2 items-center flex-wrap" onSubmit={(e) => { e.preventDefault(); const changed = changedDetails(); if (changed) send({ action: "annotate", ...changed }); }}>
            <input value={location} onChange={(e) => setLocation(e.target.value)} maxLength={LOCATION_MAX} placeholder="Where they are, e.g. Boulder"
              aria-label="Location" className="glass-input text-sm px-2 py-1 rounded w-56 max-w-full" />
            <label className="flex items-center gap-1">Follow up
              <input type="date" value={followup} onChange={(e) => setFollowup(e.target.value)} aria-label="Next follow-up"
                className="glass-input text-sm px-2 py-1 rounded" />
            </label>
            <button type="submit" disabled={off} className="btn-glass text-xs h-7 px-2">Save</button>
          </form>
          <form className="flex gap-2 items-start flex-wrap" onSubmit={(e) => { e.preventDefault(); if (note.trim()) send({ action: "annotate", note }); }}>
            <textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={NOTE_MAX} rows={2} placeholder="Add a note: met at Boulder Blockchain, works in AI…"
              aria-label="Add a note" className="glass-input text-sm px-2 py-1 rounded flex-1 min-w-56" />
            <button type="submit" disabled={off || !note.trim()} className="btn-glass text-xs h-7 px-2">Add note</button>
          </form>
        </div>
      </details>
      {error && <p className="text-xs text-danger" role="alert">{error}</p>}
    </li>
  );
}
