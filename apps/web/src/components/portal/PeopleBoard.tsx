"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import type { PersonView } from "@/lib/memberMarks";

type Filter = "all" | "free_day" | "night" | "mine";
const FILTERS: { key: Filter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "free_day", label: "Free day" },
  { key: "night", label: "Came to a night" },
  { key: "mine", label: "Marked by me" },
];

const day = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Denver" });

function matches(p: PersonView, f: Filter) {
  if (f === "all") return true;
  if (f === "mine") return p.markedByMe;
  return p.sources.some((s) => s.kind === f);
}

/** The "I'd like them here" list (/portal/people): the reach-out people on top, then everyone, with a filter. */
export function PeopleBoard({ people, threshold, noteMax }: { people: PersonView[]; threshold: number; noteMax: number }) {
  const [filter, setFilter] = useState<Filter>("all");
  const reach = people.filter((p) => p.reachOut);
  const shown = useMemo(() => people.filter((p) => matches(p, filter)), [people, filter]);

  return (
    <div className="space-y-8">
      <section aria-labelledby="reach-out" data-testid="reach-out">
        <h2 id="reach-out" className="text-sm font-semibold mb-2">Reach out</h2>
        {reach.length === 0 ? (
          <p className="text-sm text-muted">
            Nobody yet. When {threshold} members mark the same person, they show here and the members&apos; chat hears about it.
          </p>
        ) : (
          <ul className="divide-y divide-rule border-y border-rule">
            {reach.map((p) => (
              <li key={p.ref} className="py-2.5 text-sm">
                <span className="font-medium">{p.name}</span>
                <span className="text-muted"> · marked by {p.marks.map((m) => (m.mine ? "you" : m.by)).join(", ")}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="everyone" className="space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="everyone" className="text-sm font-semibold">Everyone ({people.length})</h2>
          <nav aria-label="Filter" className="flex flex-wrap gap-1 text-sm">
            {FILTERS.map((f) => (
              <button
                key={f.key}
                type="button"
                onClick={() => setFilter(f.key)}
                aria-pressed={filter === f.key}
                className={`px-2.5 py-1 rounded-full border transition-colors ${
                  filter === f.key ? "border-sage text-sage" : "border-rule text-muted hover:text-foreground"
                }`}
              >
                {f.label}
              </button>
            ))}
          </nav>
        </div>
        {shown.length === 0 ? (
          <p className="text-sm text-muted">Nobody here.</p>
        ) : (
          <ul className="divide-y divide-rule border-y border-rule" data-testid="people-list">
            {shown.map((p) => <PersonRow key={p.ref} person={p} noteMax={noteMax} />)}
          </ul>
        )}
      </section>
    </div>
  );
}

function PersonRow({ person: p, noteMax }: { person: PersonView; noteMax: number }) {
  const router = useRouter();
  const mine = p.marks.find((m) => m.mine);
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState(mine?.note ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(method: "POST" | "DELETE") {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/portal/people/marks", {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(method === "POST" ? { ref: p.ref, note } : { ref: p.ref }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? "Couldn't save");
      setEditing(false);
      if (method === "DELETE") setNote("");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save");
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="py-4 space-y-2" data-testid="person">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p className="font-medium">
          {p.name}
          {p.reachOut && <span className="ml-2 text-xs text-ok">Reach out</span>}
        </p>
        <p className="text-xs text-muted">
          {p.sources.map((s) => `${s.label} (${day(s.at)})`).join(" · ")}
        </p>
      </div>
      {p.about && <p className="text-sm text-muted">&ldquo;{p.about}&rdquo;</p>}
      {p.marks.length > 0 && (
        <ul className="text-sm space-y-0.5">
          {p.marks.map((m, i) => (
            <li key={i}>
              <span className="text-sage">{m.mine ? "You" : m.by}</span> would like them here
              {m.note ? <span className="text-muted">: {m.note}</span> : null}
            </li>
          ))}
        </ul>
      )}
      {editing ? (
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={noteMax}
            placeholder="Optional: met at Agents night, building X"
            aria-label={`Note about ${p.name}`}
            className="flex-1 bg-transparent border border-rule rounded-md px-3 py-1.5 text-sm"
          />
          <div className="flex gap-2">
            <Button type="button" disabled={busy} onClick={() => send("POST")} className="btn-primary-glass">Save</Button>
            <Button type="button" disabled={busy} onClick={() => setEditing(false)} className="btn-glass">Cancel</Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {mine ? (
            <>
              <Button type="button" disabled={busy} onClick={() => setEditing(true)} className="btn-glass">Edit note</Button>
              <Button type="button" disabled={busy} onClick={() => send("DELETE")} className="btn-glass">Take it back</Button>
            </>
          ) : (
            <Button type="button" disabled={busy} onClick={() => setEditing(true)} className="btn-glass">I&apos;d like them here</Button>
          )}
        </div>
      )}
      {error && <p className="text-sm text-danger">{error}</p>}
    </li>
  );
}
