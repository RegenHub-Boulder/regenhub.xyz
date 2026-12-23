"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, Clock, Loader2, Mail, RotateCcw, X } from "lucide-react";
import { StatusMark } from "@/components/ui/status-mark";
import { Badge } from "@/components/ui/badge";
import {
  ACTION_KIND_LABEL, MARK_WORDS, REASON_MAX, REASON_MIN, normalizeReason, type ActionKind, type ActionMark,
} from "@/lib/scoreboardActionKinds";

/** The fields of a RecommendedAction (lib/scoreboardActions.ts) the list shows. */
export interface NextAction {
  id: string;
  /** Position in the full ranked list, so one brought back lands in its place. */
  rank: number;
  kind: ActionKind;
  who: string;
  href: string | null;
  reason: string;
  step: string;
  quick?: { label: string; endpoint: string };
  contact?: string | null;
  priority: "high" | "medium" | "low";
  fingerprint: string;
}

/** How a dismissed action was put away: the mark, the note left with it, who and when (from admin_actions). */
export interface Dismissal {
  state: ActionMark;
  note: string | null;
  by: string | null;
  at: string | null;
}

/** Priority by shape as well as hue (components/ui/status-mark.tsx): high a diamond, medium a triangle, low a dot. */
const TONE = { high: "danger", medium: "warn", low: "ok" } as const;
const BUTTON = "inline-flex items-center gap-1 text-xs px-2 py-1 rounded";

/** A mark made here. `seenAt`: when the dismissal on screen at the time was recorded, so an older server record with
 *  the same state and note isn't taken for this one. */
type Mark = { state: ActionMark; note: string | null; seenAt?: string | null };

async function mark(a: NextAction, m: Mark) {
  const res = await fetch("/api/admin/scoreboard/actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: a.id, fingerprint: a.fingerprint, state: m.state, ...(m.note ? { reason: m.note } : {}) }),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? "Couldn't save that");
}

const markedOn = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Denver" });

/** Sent = the step is done: the caller marks the action Done, so it stays done for the next admin too. */
function QuickButton({ quick, onSent }: { quick: NonNullable<NextAction["quick"]>; onSent: () => void }) {
  const [state, setState] = useState<"idle" | "busy" | "sent" | string>("idle");
  return (
    <span className="inline-flex items-center gap-1">
      <button
        type="button"
        disabled={state === "busy" || state === "sent"}
        onClick={async () => {
          setState("busy");
          const res = await fetch(quick.endpoint, { method: "POST" }).catch(() => null);
          const data = await res?.json().catch(() => null);
          setState(res?.ok ? "sent" : data?.error ?? "Send failed");
          if (res?.ok) onSent();
        }}
        className={`${BUTTON} btn-glass`}
      >
        {state === "busy" ? <Loader2 className="w-3 h-3 animate-spin" /> : state === "sent" ? <Check className="w-3 h-3" /> : <Mail className="w-3 h-3" />}
        {state === "sent" ? "Sent" : quick.label}
      </button>
      {state !== "idle" && state !== "busy" && state !== "sent" && <span className="text-xs text-danger">{state}</span>}
    </span>
  );
}

/** "Why isn't this relevant?": one line, Save once there's a reason, Cancel (or Escape) to close. */
function ReasonForm({ onSave, onCancel }: { onSave: (note: string) => void; onCancel: () => void }) {
  const [note, setNote] = useState("");
  const length = normalizeReason(note).length;
  const ready = length >= REASON_MIN && length <= REASON_MAX;
  return (
    <form
      className="mt-2 flex flex-wrap items-center gap-1.5"
      data-testid="not-relevant-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) onSave(normalizeReason(note));
      }}
    >
      <input
        autoFocus
        value={note}
        maxLength={REASON_MAX * 2}
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Escape") onCancel(); }}
        placeholder="Why isn't this relevant?"
        aria-label="Why isn't this relevant?"
        className="glass-input text-sm px-2 py-1 rounded flex-1 min-w-48"
      />
      <button type="submit" disabled={!ready} className={`${BUTTON} btn-glass disabled:opacity-50`}>Save</button>
      <button type="button" onClick={onCancel} className={`${BUTTON} text-muted hover:text-foreground`}>Cancel</button>
    </form>
  );
}

function Row({ a, onMark, onSent, dismissed }: {
  a: NextAction; onMark: (a: NextAction, m: Mark) => void; onSent?: () => void; dismissed?: { word: string; d: Dismissal | null };
}) {
  const [asking, setAsking] = useState(false);
  return (
    <li className="py-2.5" data-testid="next-action" data-action-id={a.id}>
      <div className="flex flex-col sm:flex-row sm:items-start gap-2 sm:gap-4">
        <div className="min-w-0 flex-1">
          <p className="text-sm">
            <StatusMark tone={TONE[a.priority]} className="mr-2" title={`${a.priority} priority`} label={`${a.priority} priority: `} />
            {a.href
              ? <Link href={a.href} className="font-semibold hover:text-sage">{a.who}</Link>
              : <span className="font-semibold">{a.who}</span>}
            <span className="text-xs text-muted ml-2">{ACTION_KIND_LABEL[a.kind]}</span>
            {a.contact && <span className="text-xs text-muted ml-2 break-all">{a.contact}</span>}
          </p>
          <p className="text-xs text-muted mt-0.5">{a.reason}</p>
          <p className="text-sm mt-0.5">{a.step}</p>
          {dismissed?.d && (dismissed.d.note || dismissed.d.by || dismissed.d.at) && (
            <p className="text-xs text-muted mt-1" data-testid="dismissal">
              {dismissed.d.note && <span className="text-foreground">&ldquo;{dismissed.d.note}&rdquo; </span>}
              {(dismissed.d.by || dismissed.d.at) && (
                <span>— {[dismissed.d.by && `by ${dismissed.d.by}`, dismissed.d.at && markedOn(dismissed.d.at)].filter(Boolean).join(", ")}</span>
              )}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {dismissed ? (
            <>
              <Badge>{dismissed.word}</Badge>
              <button type="button" onClick={() => onMark(a, { state: "open", note: null })} className={`${BUTTON} btn-glass`}>
                <RotateCcw className="w-3 h-3" /> Bring back
              </button>
            </>
          ) : (
            <>
              {a.quick && <QuickButton quick={a.quick} onSent={onSent ?? (() => onMark(a, { state: "done", note: null }))} />}
              <button type="button" onClick={() => onMark(a, { state: "done", note: null })} className={`${BUTTON} btn-glass`}>
                <Check className="w-3 h-3" /> Done
              </button>
              <button type="button" onClick={() => onMark(a, { state: "not_now", note: null })} className={`${BUTTON} text-muted hover:text-foreground`}>
                <Clock className="w-3 h-3" /> Not now
              </button>
              <button type="button" onClick={() => setAsking(!asking)} aria-expanded={asking} className={`${BUTTON} text-muted hover:text-foreground`}>
                <X className="w-3 h-3" /> Not relevant
              </button>
            </>
          )}
        </div>
      </div>
      {asking && !dismissed && (
        <ReasonForm onCancel={() => setAsking(false)} onSave={(note) => { setAsking(false); onMark(a, { state: "not_relevant", note }); }} />
      )}
    </li>
  );
}

/**
 * "What to do next": the top actions, Done / Not now (2 weeks) / Not relevant (with a reason), Show all, and the
 * dismissed ones (with the mark, the reason, who and when) to bring back.
 */
export function NextActions({ open, hidden, top }: { open: NextAction[]; hidden: (NextAction & { dismissal: Dismissal })[]; top: number }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  // The last mark made here per action, so the lists move at once (before the refresh lands, and after it too).
  const [marked, setMarked] = useState<Map<string, Mark>>(new Map());
  // Reminders sent from this list (the action is then marked Done): named in a notice and in the dismissed list.
  const [sent, setSent] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onMark = async (a: NextAction, mk: Mark) => {
    const seen = hidden.find((h) => h.id === a.id)?.dismissal.at ?? null;
    const m: Mark = { ...mk, seenAt: seen };
    setError(null);
    setMarked((prev) => new Map(prev).set(a.id, m));
    try {
      await mark(a, m);
      startTransition(() => router.refresh());
    } catch (e) {
      // Undo only this mark (a newer one stands); the server's lists then say where it is.
      setMarked((prev) => {
        if (prev.get(a.id) !== m) return prev;
        const next = new Map(prev);
        next.delete(a.id);
        return next;
      });
      setError(e instanceof Error ? e.message : "Couldn't save that");
    }
  };

  const isOpen = (id: string, fallback: boolean) => (marked.has(id) ? marked.get(id)!.state === "open" : fallback);
  const list = [...open, ...hidden].filter((a) => isOpen(a.id, open.includes(a))).sort((x, y) => x.rank - y.rank);
  const shown = all ? list : list.slice(0, top);
  // Dismissed here: the mark and note just made, without who and when until the refresh brings the server's record
  // of that same mark (then the server's, with who and when).
  const local = (a: NextAction): Dismissal => ({ state: marked.get(a.id)!.state, note: marked.get(a.id)!.note, by: null, at: null });
  const sameMark = (d: Dismissal, m: Mark) => d.state === m.state && (d.note ?? null) === (m.note ?? null) && d.at !== m.seenAt;
  const back = hidden.filter((a) => !isOpen(a.id, false))
    .map((a) => ({ ...a, dismissal: marked.has(a.id) && !sameMark(a.dismissal, marked.get(a.id)!) ? local(a) : a.dismissal }))
    .concat(open.filter((a) => !isOpen(a.id, true)).map((a) => ({ ...a, dismissal: local(a) })));
  const word = (d: Dismissal) => (d.state === "open" ? "Open" : MARK_WORDS[d.state]);

  return (
    <div>
      {error && <p className="text-xs text-danger mb-2">{error}</p>}
      {notice && !error && <p className="text-xs text-sage mb-2">{notice}</p>}
      {list.length === 0 ? (
        <p className="text-sm text-muted">Nothing needs doing right now.</p>
      ) : (
        <ul className="divide-y divide-rule">
          {shown.map((a) => (
            <Row key={a.id} a={a} onMark={onMark} onSent={() => {
              setSent((x) => new Set(x).add(a.id));
              setNotice(`Reminder sent to ${a.who}; marked done.`);
              onMark(a, { state: "done", note: null });
            }} />
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-xs text-muted">
        {list.length > top && (
          <button type="button" onClick={() => setAll(!all)} className="hover:text-foreground">
            {all ? `Show the top ${top}` : `Show all ${list.length}`}
          </button>
        )}
        {back.length > 0 && (
          <button type="button" onClick={() => setShowHidden(!showHidden)} className="hover:text-foreground">
            {showHidden ? "Hide dismissed" : `${back.length} dismissed`}
          </button>
        )}
        {pending && <Loader2 className="w-3 h-3 animate-spin" />}
      </div>
      {showHidden && back.length > 0 && (
        <ul className="divide-y divide-rule mt-2" data-testid="dismissed-actions">
          {back.map((a) => (
            <Row key={a.id} a={a} onMark={onMark} dismissed={{ word: sent.has(a.id) ? "Reminder sent" : word(a.dismissal), d: a.dismissal }} />
          ))}
        </ul>
      )}
    </div>
  );
}
