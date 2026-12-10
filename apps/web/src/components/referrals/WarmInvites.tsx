"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { WARM_GOAL, WARM_STATUSES, WARM_STATUS_LABEL, type WarmStatus } from "@/lib/referrals";
import type { WarmInviteView } from "@/lib/referralsData";

async function send(method: "POST" | "PATCH" | "DELETE", body: unknown): Promise<string | null> {
  const res = await fetch("/api/portal/referrals/invites", {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }).catch(() => null);
  if (res?.ok) return null;
  const json = res ? ((await res.json().catch(() => ({}))) as { error?: string }) : {};
  return json.error ?? "Couldn't save that. Try again.";
}

/** "My 5 warm invites": the member's private list of friends they're bringing in. Only they see it. */
export function WarmInvites({ invites }: { invites: WarmInviteView[] }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [contact, setContact] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reached = invites.filter((i) => i.status !== "to_reach_out").length;

  async function run(method: "POST" | "PATCH" | "DELETE", body: unknown, after?: () => void) {
    setBusy(true);
    setError(null);
    const err = await send(method, body);
    if (err) setError(err);
    else {
      after?.();
      router.refresh();
    }
    setBusy(false);
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted" data-testid="warm-progress">
        {Math.min(reached, WARM_GOAL)} of {WARM_GOAL} invited{reached > WARM_GOAL ? ` (and ${reached - WARM_GOAL} more)` : ""}.
      </p>
      {invites.length > 0 && (
        <ul className="divide-y divide-rule border-y border-rule" data-testid="warm-list">
          {invites.map((i) => (
            <li key={i.id} className="py-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
              <span className="font-medium">{i.name}</span>
              {i.contact && <span className="text-muted">{i.contact}</span>}
              <span className="ml-auto flex items-center gap-3">
                <select
                  aria-label={`Where ${i.name} is`}
                  className="glass-input py-1 text-sm"
                  value={i.status}
                  disabled={busy}
                  onChange={(e) => run("PATCH", { id: i.id, status: e.target.value as WarmStatus })}
                >
                  {WARM_STATUSES.map((s) => <option key={s} value={s}>{WARM_STATUS_LABEL[s]}</option>)}
                </select>
                <button type="button" className="text-xs text-muted underline" disabled={busy}
                  onClick={() => run("DELETE", { id: i.id })}>Remove</button>
              </span>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          run("POST", { name, contact }, () => { setName(""); setContact(""); });
        }}
      >
        <input className="glass-input flex-1 min-w-40" placeholder="Friend's name" value={name} maxLength={120}
          onChange={(e) => setName(e.target.value)} aria-label="Friend's name" />
        <input className="glass-input flex-1 min-w-40" placeholder="How you reach them (optional)" value={contact} maxLength={200}
          onChange={(e) => setContact(e.target.value)} aria-label="How you reach them" />
        <Button type="submit" className="btn-glass text-sm" disabled={busy || !name.trim()}>Add</Button>
      </form>
      {error && <p className="text-xs text-danger">{error}</p>}
    </div>
  );
}
