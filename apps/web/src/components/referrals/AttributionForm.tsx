"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";

/** Record a referral by hand: someone a member brought in person, with no link. */
export function AttributionForm({ members }: { members: { id: number; name: string }[] }) {
  const router = useRouter();
  const [referrer, setReferrer] = useState("");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [notes, setNotes] = useState("");
  const [reassign, setReassign] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  return (
    <form
      className="space-y-3"
      data-testid="attribution-form"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setMessage(null);
        const res = await fetch("/api/admin/referrals", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ referrer_member_id: Number(referrer), email, name, notes, reassign }),
        }).catch(() => null);
        const json = (res ? await res.json().catch(() => ({})) : {}) as { error?: string; reassigned?: boolean };
        if (res?.ok) {
          setMessage({ ok: true, text: json.reassigned ? "Moved to the new referrer." : "Recorded." });
          setEmail(""); setName(""); setNotes(""); setReassign(false);
          router.refresh();
        } else setMessage({ ok: false, text: json.error ?? "Couldn't save that." });
        setBusy(false);
      }}
    >
      <div className="grid gap-2 sm:grid-cols-2">
        <select className="glass-input" value={referrer} onChange={(e) => setReferrer(e.target.value)} aria-label="Member who brought them" required>
          <option value="">Member who brought them…</option>
          {members.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select>
        <input className="glass-input" type="email" placeholder="Their email" value={email} onChange={(e) => setEmail(e.target.value)} aria-label="Their email" required />
        <input className="glass-input" placeholder="Their name (optional)" value={name} onChange={(e) => setName(e.target.value)} aria-label="Their name" />
        <input className="glass-input" placeholder="Note (optional)" value={notes} maxLength={1000} onChange={(e) => setNotes(e.target.value)} aria-label="Note" />
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <label className="inline-flex items-center gap-1.5 text-sm text-muted">
          <input type="checkbox" checked={reassign} onChange={(e) => setReassign(e.target.checked)} className="accent-sage" />
          Move it if someone else already referred them
        </label>
        <Button type="submit" className="btn-glass text-sm" disabled={busy || !referrer || !email.trim()}>Record referral</Button>
      </div>
      {message && <p className={`text-sm ${message.ok ? "text-ok" : "text-danger"}`}>{message.text}</p>}
    </form>
  );
}
