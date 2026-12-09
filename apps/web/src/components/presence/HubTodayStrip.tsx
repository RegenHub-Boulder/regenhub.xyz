"use client";

import { useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { usePreview, PREVIEW_TITLE } from "@/components/portal/PreviewContext";
import type { PresenceStrip } from "@/lib/presence";
import { HUB_TZ, WORKING_ON_TODAY_MAX } from "@/lib/presenceLimits";

/** "9:12 AM", Boulder time. */
export function hubTime(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: HUB_TZ });
}

/**
 * "In the hub today" on /portal (T-663): who's in, a line about what you're working on today, check in / out, and the
 * wall setting. Each change answers with the new state from `/api/portal/presence`, so nothing reloads.
 */
export function HubTodayStrip({ initial }: { initial: PresenceStrip }) {
  const preview = usePreview();
  const [strip, setStrip] = useState(initial);
  const [line, setLine] = useState(initial.me.workingOn ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { me, people } = strip;

  async function send(method: "POST" | "DELETE", body?: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/portal/presence", {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error ?? "Couldn't save that. Try again.");
      setStrip(data as PresenceStrip);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save that. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const locked = busy || preview;
  const title = preview ? PREVIEW_TITLE : undefined;
  const others = people.filter((p) => !p.you);

  return (
    <section className="glass-panel p-5 space-y-4" data-testid="hub-today">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-sm font-semibold">In the hub today</h2>
        <Link href="/wall" className="text-sm text-muted hover:text-foreground">The wall →</Link>
      </div>

      <form
        className="flex flex-col sm:flex-row gap-2"
        onSubmit={(e) => { e.preventDefault(); void send("POST", { working_on: line }); }}
      >
        <label htmlFor="hub-working-on" className="sr-only">What I&apos;m working on today</label>
        <Input
          id="hub-working-on"
          value={line}
          maxLength={WORKING_ON_TODAY_MAX}
          onChange={(e) => setLine(e.target.value)}
          placeholder="What I'm working on today"
          disabled={locked}
          className="flex-1"
        />
        <div className="flex gap-2 shrink-0">
          <Button type="submit" disabled={locked} title={title} className="btn-primary-glass">
            {me.here ? "Update" : "I'm here"}
          </Button>
          {me.here && (
            <Button type="button" disabled={locked} title={title} className="btn-glass" onClick={() => void send("DELETE")}>
              Check out
            </Button>
          )}
        </div>
      </form>
      {error && <p className="text-sm text-danger">{error}</p>}

      {people.length === 0 ? (
        <p className="text-sm text-muted">Nobody has checked in yet today.</p>
      ) : (
        <ul className="text-sm divide-y divide-rule border-y border-rule" data-testid="hub-today-people">
          {me.here && <li className="py-2"><span className="font-medium">You</span>{me.workingOn ? <span className="text-muted">: {me.workingOn}</span> : null}</li>}
          {others.map((p, i) => (
            <li key={`${p.name}-${i}`} className="py-2 flex items-baseline justify-between gap-3">
              <span>
                {p.slug ? <Link href={`/members/${p.slug}`} className="font-medium hover:underline">{p.name}</Link> : <span className="font-medium">{p.name}</span>}
                {p.workingOn ? <span className="text-muted">: {p.workingOn}</span> : null}
              </span>
              <span className="text-xs text-muted shrink-0" suppressHydrationWarning>since {hubTime(p.since)}</span>
            </li>
          ))}
        </ul>
      )}

      <label className="flex items-start gap-2 text-sm text-muted">
        <input
          type="checkbox"
          className="mt-1"
          checked={me.showOnWall}
          disabled={locked}
          title={title}
          onChange={(e) => void send("POST", { show_on_hub_wall: e.target.checked })}
        />
        <span>Show me on the hub wall when I unlock the door, without checking in.</span>
      </label>
    </section>
  );
}
