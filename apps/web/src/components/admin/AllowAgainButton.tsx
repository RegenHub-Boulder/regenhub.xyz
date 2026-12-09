"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";

/** Takes one address off the suppression list (DELETE /api/admin/mail/suppressions), after a confirm. */
export function AllowAgainButton({ email }: { email: string }) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function allow() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/mail/suppressions", {
        method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) { setError(data?.error ?? "Couldn't remove it."); return; }
      setConfirming(false);
      router.refresh();
    } catch {
      setError("Couldn't reach the server. Try again.");
    } finally {
      setBusy(false);
    }
  }

  if (!confirming) {
    return <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setConfirming(true)}>Mail again</Button>;
  }
  return (
    <span className="inline-flex items-center gap-1 text-xs">
      <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-danger" disabled={busy} onClick={allow}>
        {busy ? "Removing…" : "Yes, mail again"}
      </Button>
      <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={busy} onClick={() => setConfirming(false)}>Cancel</Button>
      {error && <span className="text-danger">{error}</span>}
    </span>
  );
}
