"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Loader2 } from "lucide-react";
import { CryptoInvoices, type InvoiceRow } from "@/components/admin/CancelMembership";
import type { OpenCardInvoice, WaiveRail, WaiveResult } from "@/lib/invoiceWaive";
import { PAST_DUE_CARD } from "@/lib/invoiceWaiveWords";
import { REASON_MAX, REASON_MIN, normalizeReason } from "@/lib/scoreboardActionKinds";

// "Waive…" on the member page's Billing card (T-1513, lib/invoiceWaive.ts): forgive one open invoice, card or USDC,
// without ending the membership. MemberInvoices is the one mount in SubscriptionCard: the crypto invoices (with a
// Waive… on each open one) and the open card invoices read from Stripe.

const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** Whether the result needs the admin's attention (a warning, or still past due). */
const needsLook = (r: WaiveResult) => r.warnings.length > 0 || r.otherOverdue;

function summary(r: WaiveResult): string {
  if (r.outcome === "already_void") {
    const door = [...(r.doorRestored ? ["Their door code is back."] : []), ...r.warnings];
    return `It was already void. ${door.length ? door.join(" ") : "Nothing changed."}`;
  }
  const parts = [`Waived ${r.amountCents != null ? usd(r.amountCents) : "the invoice"}.`];
  if (r.periodAdvanced) parts.push("The next period will be billed as usual.");
  if (r.pastDueCleared) parts.push(r.rail === "onchain" ? "No longer past due." : PAST_DUE_CARD);
  if (r.otherOverdue) parts.push("Another invoice is still overdue, so they stay past due.");
  if (r.doorRestored) parts.push("Their door code is back.");
  return [...parts, ...r.warnings].join(" ");
}

/** The button and its confirm dialog, for one invoice. */
export function WaiveInvoiceButton({ memberId, rail, invoiceId, label, amountCents, onDone }: {
  memberId: number; rail: WaiveRail; invoiceId: string | number; label: string; amountCents: number;
  /** What happened, for the list to show above itself. */
  onDone: (result: WaiveResult) => void;
}) {
  const router = useRouter();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reasonOk = normalizeReason(reason).length >= REASON_MIN;

  function open() {
    setReason("");
    setError(null);
    dialogRef.current?.showModal();
  }

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/members/${memberId}/waive-invoice`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rail, invoice_id: invoiceId, reason }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(data?.error ?? "Couldn't waive it.");
        return;
      }
      dialogRef.current?.close();
      onDone(data as WaiveResult);
      router.refresh();
    } catch {
      setError(`Lost the connection, so it may have been waived. Waive it again${rail === "onchain" ? " before reloading the page" : ""} to finish it, then check their desk and door code.`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button size="sm" variant="ghost" onClick={open} className="text-xs h-6 px-2 border border-rule">
        Waive…
      </Button>
      <dialog
        ref={dialogRef}
        aria-labelledby={`waive-title-${rail}-${invoiceId}`}
        className="glass-panel-strong rounded-xl p-0 m-auto max-w-md w-[calc(100%-2rem)] text-left text-foreground backdrop:bg-ink/10 backdrop:backdrop-blur-sm"
      >
        <div className="p-6 space-y-4 text-sm">
          <h2 id={`waive-title-${rail}-${invoiceId}`} className="text-lg font-semibold">Waive this invoice?</h2>
          <p>
            Forgive {usd(amountCents)} ({label}). They aren&apos;t charged for it; their membership carries on, and if
            this was why the door was taken it comes back.
          </p>
          {rail === "onchain" && (
            <p className="text-xs text-muted">
              A payment they signed but hasn&apos;t been sent is stopped. If one is sent anyway, it isn&apos;t credited
              and shows on their activity for a refund.
            </p>
          )}
          <label className="block">
            <span className="text-xs text-muted">Why (required, saved to the audit log)</span>
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={2}
              maxLength={REASON_MAX}
              className="mt-1 w-full bg-tint border border-rule rounded px-2 py-1.5 text-sm focus:outline-none focus:border-sage/50"
            />
          </label>
          {error && <p className="text-xs text-danger" role="alert">{error}</p>}
          <div className="flex gap-2 justify-end">
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => dialogRef.current?.close()} className="text-xs h-8">
              Keep it
            </Button>
            <Button size="sm" disabled={busy || !reasonOk} onClick={confirm} className="btn-glass text-xs h-8 gap-1">
              {busy && <Loader2 className="w-3 h-3 animate-spin" />}
              Waive {usd(amountCents)}
            </Button>
          </div>
        </div>
      </dialog>
    </>
  );
}

/** The member's open card invoices, read from Stripe once when the card shows. Nothing when there are none. */
export function OpenCardInvoices({ memberId, onDone }: { memberId: number; onDone: (result: WaiveResult) => void }) {
  const [invoices, setInvoices] = useState<OpenCardInvoice[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    fetch(`/api/admin/members/${memberId}/waive-invoice`)
      .then(async (res) => {
        const data = await res.json().catch(() => null);
        if (!live) return;
        if (!res.ok) setError(data?.error ?? "Couldn't read open card invoices.");
        else setInvoices((data?.invoices ?? []) as OpenCardInvoice[]);
      })
      .catch(() => live && setError("Couldn't read open card invoices."));
    return () => { live = false; };
  }, [memberId]);

  if (error) return <p className="pt-3 border-t border-rule text-xs text-muted">{error}</p>;
  if (!invoices?.length) return null;
  return (
    <div className="pt-3 border-t border-rule">
      <p className="text-xs text-muted mb-2 font-medium">Open card invoices</p>
      <table className="w-full text-xs">
        <thead>
          <tr className="text-left text-muted">
            <th className="pb-1 pr-3 font-medium">Invoice</th>
            <th className="pb-1 pr-3 font-medium">Created</th>
            <th className="pb-1 pr-3 font-medium">Amount</th>
            <th className="pb-1 font-medium"><span className="sr-only">Waive</span></th>
          </tr>
        </thead>
        <tbody>
          {invoices.map((inv) => (
            <tr key={inv.id} className="border-t border-rule">
              <td className="py-1.5 pr-3 font-mono text-muted">{inv.number ?? inv.id}</td>
              <td className="py-1.5 pr-3">
                {new Date(inv.created * 1000).toLocaleDateString("en-US", { timeZone: "America/Denver", month: "short", day: "numeric", year: "numeric" })}
                {inv.attempts > 0 && <span className="text-danger"> · {inv.attempts} failed {inv.attempts === 1 ? "try" : "tries"}</span>}
                {inv.unfinished && <span className="text-warn"> · waive not finished; waive it again</span>}
              </td>
              <td className="py-1.5 pr-3">{usd(inv.amountCents)}</td>
              <td className="py-1.5 text-right">
                <WaiveInvoiceButton memberId={memberId} rail="stripe" invoiceId={inv.id} amountCents={inv.amountCents}
                  label={`card invoice ${inv.number ?? inv.id}`}
                  onDone={(result) => { setInvoices((all) => all?.filter((i) => i.id !== inv.id) ?? null); onDone(result); }} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The Billing card's invoices: crypto (with Waive… on each open one), then open card invoices. */
export function MemberInvoices({ memberId, invoices }: { memberId: number; invoices: InvoiceRow[] }) {
  const [result, setResult] = useState<WaiveResult | null>(null);
  // Hidden at once, not on the refresh: a second click before it lands would replace the result with "already void".
  const [waived, setWaived] = useState<ReadonlySet<number>>(new Set());
  return (
    <>
      <p role="status" data-testid="waive-result" className={result ? `pt-3 text-xs ${needsLook(result) ? "text-warn" : "text-ok"}` : "sr-only"}>
        {result ? summary(result) : ""}
      </p>
      <CryptoInvoices
        invoices={invoices}
        action={(inv) => (inv.status === "open" || inv.status === "exception") && !waived.has(inv.id) ? (
          <WaiveInvoiceButton memberId={memberId} rail="onchain" invoiceId={inv.id} amountCents={inv.amount_cents} label={`invoice #${inv.id}`}
            onDone={(r) => { setWaived((s) => new Set(s).add(inv.id)); setResult(r); }} />
        ) : null}
      />
      <OpenCardInvoices memberId={memberId} onDone={setResult} />
    </>
  );
}
