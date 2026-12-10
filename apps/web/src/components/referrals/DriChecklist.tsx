"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { DRI_STEPS } from "@/lib/referrals";

/** The five DRI onboarding steps for one person the member brought; each tick saves at once. */
export function DriChecklist({ id, done }: { id: number; done: Record<string, boolean> }) {
  const router = useRouter();
  const [state, setState] = useState(done);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function toggle(step: string, next: boolean) {
    setBusy(step);
    setError(null);
    setState((s) => ({ ...s, [step]: next }));
    const res = await fetch("/api/portal/referrals/dri", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, step, done: next }),
    }).catch(() => null);
    if (!res?.ok) {
      setState((s) => ({ ...s, [step]: !next }));
      setError(((res && (await res.json().catch(() => ({})))) as { error?: string })?.error ?? "Couldn't save that. Try again.");
    } else router.refresh();
    setBusy(null);
  }

  return (
    <div>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        {DRI_STEPS.map((s) => (
          <li key={s.key}>
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={!!state[s.key]}
                disabled={busy !== null}
                onChange={(e) => toggle(s.key, e.target.checked)}
                className="accent-sage"
              />
              {s.label}
            </label>
          </li>
        ))}
      </ul>
      {error && <p className="text-xs text-danger mt-1">{error}</p>}
    </div>
  );
}
