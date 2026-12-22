"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Loader2, ArrowUpDown, Check, Undo2 } from "lucide-react";
import { usePreview, PREVIEW_TITLE } from "@/components/portal/PreviewContext";

import { getSelfServePlans, isDeskPlan } from "@/lib/plans";

// Cheapest first so the ladder reads naturally upward
const SELF_SERVE_PLANS = getSelfServePlans().map(({ key, def }) => ({
  key,
  label: def.label,
  dollars: def.defaultMonthlyCents / 100,
  passes: def.monthlyDayPasses ?? 0,
  desk: isDeskPlan(key),
}));

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
}

type LadderPlan = (typeof SELF_SERVE_PLANS)[number];

/** The confirmation's one line: from what, to what, at what price, from when. */
export function planChangeLine(from: { label: string; monthlyCents: number }, to: { label: string; dollars: number }, takesEffect: string): string {
  return `${from.label} (${usd(from.monthlyCents)}/mo) → ${to.label} (${usd(to.dollars * 100)}/mo), ${takesEffect}.`;
}

/** $30, or $27.50: cents only when there are some. */
const usd = (cents: number) => `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;

interface Props {
  currentPlanKey: string;
  currentMonthlyCents: number;
  /** End of the period already paid for: when a desk → daily switch takes effect. */
  currentPeriodEnd?: string | null;
  hasDiscount?: boolean;
  /** Desk access (lib/approval.ts): without it a day-plan member isn't offered the desks; they ask about one. */
  deskAccess?: boolean;
}

export function ChangePlanButton({ currentPlanKey, currentMonthlyCents, currentPeriodEnd, hasDiscount, deskAccess = false }: Props) {
  const router = useRouter();
  const preview = usePreview();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [target, setTarget] = useState<string | null>(null);
  /** The plan picked and waiting for Confirm: nothing changes until then. */
  const [pending, setPending] = useState<LadderPlan | null>(null);
  const [error, setError] = useState<string | null>(null);

  const current = SELF_SERVE_PLANS.find((p) => p.key === currentPlanKey);
  // Only show change-plan when current plan is in the self-serve ladder
  if (!current) return null;

  // From a desk, the self-serve move is to a daily plan; desk ↔ desk needs an admin.
  // From a day plan, the desks only with desk access.
  const options = SELF_SERVE_PLANS.filter((p) => p.key !== currentPlanKey && !(current.desk && p.desk) && (current.desk || !p.desk || deskAccess));
  const whenPaidPeriodEnds = currentPeriodEnd ? formatDate(currentPeriodEnd) : "the end of the period you've paid for";

  async function switchTo(planKey: string) {
    setBusy(true);
    setError(null);
    setTarget(planKey);
    try {
      const res = await fetch("/api/portal/change-plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan_key: planKey }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(data?.error ?? "Could not switch plan");
        setTarget(null);
        return;
      }
      setOpen(false);
      setPending(null);
      router.refresh();
    } catch {
      setError("Couldn't reach the server. Check your connection and try again.");
      setTarget(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button onClick={() => { setOpen(!open); setPending(null); }} disabled={preview} title={preview ? PREVIEW_TITLE : undefined} className="btn-glass gap-2 text-sm">
        <ArrowUpDown className="w-4 h-4" />
        Change plan
      </Button>

      {open && (
        <div className="glass-panel p-4 border border-sage/20 space-y-3 mt-3 max-w-xl">
          <div>
            <p className="text-sm font-medium">{current.desk ? "Move to a daily plan" : "Pick a different tier"}</p>
            {current.desk ? (
              <p className="text-xs text-muted mt-1">
                Currently on <span className="text-foreground font-medium">{current.label}</span> at ${currentMonthlyCents / 100}/mo.
                The switch takes effect on <span className="text-foreground font-medium">{whenPaidPeriodEnds}</span>, when the
                period you&apos;ve paid for ends. You keep your desk and your door code until then. There&apos;s no
                proration: the new plan bills from that date, and from then on you use day passes like other daily members.
                You can cancel the switch any time before it takes effect.
                {hasDiscount && " Any active discount stays attached and continues to apply."}
              </p>
            ) : (
              <p className="text-xs text-muted mt-1">
                Currently on <span className="text-foreground font-medium">{current.label}</span> at ${currentMonthlyCents / 100}/mo.
                The change takes effect immediately. Stripe will prorate the difference on your next renewal invoice.
                {hasDiscount && " Any active discount stays attached and continues to apply."}
              </p>
            )}
          </div>

          <div className="space-y-2">
            {options.map((p) => {
              const isUpgrade = p.dollars > current.dollars;
              return (
                <button
                  key={p.key}
                  type="button"
                  disabled={busy || preview}
                  title={preview ? PREVIEW_TITLE : undefined}
                  onClick={() => { setError(null); setPending(p); }}
                  aria-pressed={pending?.key === p.key}
                  className={`w-full glass-panel p-3 text-left hover:bg-ink/10 transition-colors flex items-center justify-between gap-3 disabled:opacity-50 ${pending?.key === p.key ? "border border-sage/60" : ""}`}
                >
                  <div>
                    <p className="text-sm font-medium">{p.label}</p>
                    <p className="text-xs text-muted">
                      {p.desk ? "Permanent door code + 24/7 access" : `${p.passes} day pass${p.passes === 1 ? "" : "es"} credited monthly`}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-sm font-semibold">${p.dollars}/mo</p>
                    <p className="text-xs text-muted">
                      {current.desk ? `from ${whenPaidPeriodEnds}` : isUpgrade ? "↑ upgrade" : "↓ downgrade"}
                    </p>
                  </div>
                  {target === p.key && busy && <Loader2 className="w-4 h-4 animate-spin text-sage" />}
                  {target === p.key && !busy && !error && <Check className="w-4 h-4 text-ok" />}
                </button>
              );
            })}
          </div>

          {pending && (
            <div className="glass-panel p-3 border border-sage/40 space-y-2" role="alertdialog" aria-label="Confirm plan change">
              <p className="text-sm">
                Change your plan? {planChangeLine(
                  { label: current.label, monthlyCents: currentMonthlyCents },
                  pending,
                  current.desk ? `from ${whenPaidPeriodEnds}` : "starting now, prorated on your next invoice",
                )}
              </p>
              <div className="flex gap-2">
                <Button size="sm" disabled={busy || preview} onClick={() => switchTo(pending.key)} className="btn-primary-glass gap-1 text-xs h-7">
                  {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
                  Confirm
                </Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setPending(null)} className="text-muted text-xs h-7">
                  Cancel
                </Button>
              </div>
            </div>
          )}

          {error && <p className="text-xs text-danger">{error}</p>}

          {current.desk && (
            <div className="pt-2 border-t border-rule">
              <p className="text-xs text-muted">
                Moving between Hot and Cold Desk still needs an admin touch — email{" "}
                <a href="mailto:boulder.regenhub@gmail.com" className="text-sage hover:underline">boulder.regenhub@gmail.com</a>.
              </p>
            </div>
          )}

          <Button size="sm" variant="ghost" onClick={() => { setOpen(false); setPending(null); }} className="text-muted text-xs">
            Cancel
          </Button>
        </div>
      )}
    </>
  );
}

/** Drop a pending desk → daily switch before it takes effect. */
export function CancelPlanSwitchButton({ keepLabel }: { keepLabel: string }) {
  const router = useRouter();
  const preview = usePreview();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function keep() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/portal/change-plan", { method: "DELETE" });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(data?.error ?? "Could not cancel the switch");
        return;
      }
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <Button onClick={keep} disabled={busy || preview} title={preview ? PREVIEW_TITLE : undefined} className="btn-glass gap-2 text-sm">
        {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Undo2 className="w-4 h-4" />}
        Keep {keepLabel}
      </Button>
      {error && <p className="text-xs text-danger max-w-xs">{error}</p>}
    </div>
  );
}
