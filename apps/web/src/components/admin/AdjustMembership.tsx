"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { getAllPlansSorted, isDeskPlan, planLabel } from "@/lib/plans";
import { SUBSIDY_PLAN_KEYS } from "@/lib/membershipAdjustPlans";
import type { Subscription } from "@/lib/supabase/types";

/**
 * "Adjust membership" on the member page's Billing box (T-1416): a card membership's plan and rate, a fully
 * subsidized desk, or ending a subsidy. One POST to /api/admin/members/[id]/membership (lib/membershipAdjust.ts).
 */
type Mode = "paid" | "subsidized";

const PLANS = getAllPlansSorted().sort((a, b) => b.def.defaultMonthlyCents - a.def.defaultMonthlyCents);
const field = "mt-1 w-full bg-tint border border-rule rounded px-2 py-1.5 text-sm text-foreground";

export function AdjustMembership({ memberId, memberName, activeSubscription, canApprove }: {
  memberId: number;
  memberName: string;
  activeSubscription: Pick<Subscription, "payment_rail" | "plan_key" | "monthly_cents" | "subsidy_reason" | "subsidy_review_on"> | null;
  /** A co-op member: every subsidy and any desk rate needs one (lib/approval.ts). */
  canApprove: boolean;
}) {
  const router = useRouter();
  const rail = activeSubscription?.payment_rail ?? null;
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>(rail === "subsidized" || !rail ? "subsidized" : "paid");
  const [planKey, setPlanKey] = useState<string>(activeSubscription?.plan_key ?? "cold_desk");
  const [dollars, setDollars] = useState(String((activeSubscription?.monthly_cents ?? 0) / 100 || ""));
  const [discountDollars, setDiscountDollars] = useState("");
  const [discountMonths, setDiscountMonths] = useState("");
  const [note, setNote] = useState("");
  const [reason, setReason] = useState(activeSubscription?.subsidy_reason ?? "");
  const [reviewOn, setReviewOn] = useState(activeSubscription?.subsidy_review_on?.slice(0, 10) ?? "");
  const [ending, setEnding] = useState(false);
  const [endReason, setEndReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ text: string; warnings: string[] } | null>(null);

  const subsidyPlan = (SUBSIDY_PLAN_KEYS as readonly string[]).includes(planKey);
  const deskChange = mode === "subsidized" || isDeskPlan(planKey) || (rail === "stripe" && isDeskPlan(activeSubscription?.plan_key));
  const paidRail = rail === "stripe" || rail === "onchain";

  async function send(body: Record<string, unknown>, summary: (data: Record<string, unknown>) => string) {
    setBusy(true); setError(null); setDone(null);
    try {
      const res = await fetch(`/api/admin/members/${memberId}/membership`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) { setError(data?.error ?? "Couldn't change the membership"); return; }
      setDone({ text: summary(data), warnings: (data?.warnings as string[] | undefined) ?? [] });
      setOpen(false); setEnding(false);
      router.refresh();
    } finally { setBusy(false); }
  }

  function submit() {
    if (mode === "subsidized") {
      return send({ action: "subsidize", plan_key: planKey, reason: reason.trim(), review_on: reviewOn || undefined },
        (d) => `${memberName} is on a subsidized ${planLabel(planKey)} ($0/mo)${d.door && (d.door as { slot: number | null }).slot ? `, door code in slot ${(d.door as { slot: number }).slot}` : ""}.`);
    }
    const monthlyCents = Math.round((parseFloat(dollars || "0") || 0) * 100);
    const discountCents = Math.round((parseFloat(discountDollars || "0") || 0) * 100);
    const months = parseInt(discountMonths || "0", 10) || 0;
    return send({
      action: "set_rate", plan_key: planKey, monthly_cents: monthlyCents, note: note.trim() || undefined,
      ...(discountCents > 0 ? { discount_cents: discountCents, discount_duration: months > 0 ? "repeating" : "forever", ...(months > 0 ? { discount_months: months } : {}) } : {}),
    }, () => `${planLabel(planKey)} at $${monthlyCents / 100}/mo from their next bill.`);
  }

  if (!open && !ending) {
    return (
      <div className="space-y-1">
        <div className="flex gap-2 flex-wrap">
          <Button size="sm" onClick={() => { setOpen(true); setDone(null); }} className="btn-glass text-xs h-7 gap-1.5" data-testid="adjust-membership">
            <SlidersHorizontal className="w-3.5 h-3.5" /> Adjust membership
          </Button>
          {rail === "subsidized" && (
            <Button size="sm" onClick={() => { setEnding(true); setDone(null); }} className="bg-danger/10 hover:bg-danger/20 text-danger border border-danger/40 text-xs h-7">
              End subsidy
            </Button>
          )}
        </div>
        {done && (
          <div className="text-xs space-y-1" role="status">
            <p className="text-ok">{done.text}</p>
            {done.warnings.map((w) => <p key={w} className="text-warn">{w}</p>)}
          </div>
        )}
      </div>
    );
  }

  if (ending) {
    return (
      <div className="border border-danger/40 rounded p-3 space-y-2 text-sm" data-testid="end-subsidy">
        <p>
          End {memberName}&apos;s subsidized {planLabel(activeSubscription?.plan_key ?? "")}? Their desk and door code end now.
          Desk access stays on, so they can pick a paid plan.
        </p>
        <label className="text-xs text-muted block">Why (for the record)
          <input value={endReason} onChange={(e) => setEndReason(e.target.value)} className={field} placeholder="e.g. Role ended" />
        </label>
        {!canApprove && <p className="text-xs text-warn">Co-op members set a desk&apos;s membership.</p>}
        <div className="flex gap-2">
          <Button size="sm" disabled={busy || !canApprove} onClick={() => send({ action: "end_subsidy", reason: endReason.trim() || undefined }, () => "Subsidy ended.")}
            className="bg-danger/10 hover:bg-danger/20 text-danger border border-danger/40 text-xs gap-1 h-7">
            {busy && <Loader2 className="w-3 h-3 animate-spin" />} End subsidy
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEnding(false)} className="text-xs h-7 text-muted">Keep it</Button>
        </div>
        {error && <p className="text-xs text-danger">{error}</p>}
      </div>
    );
  }

  return (
    <div className="border border-rule rounded p-3 space-y-3 text-sm" data-testid="adjust-form">
      <div>
        <p className="text-xs text-muted mb-1.5 font-medium">Plan</p>
        <div className="flex gap-1.5 flex-wrap">
          {PLANS.filter((p) => mode === "paid" || (SUBSIDY_PLAN_KEYS as readonly string[]).includes(p.key)).map((p) => (
            <button key={p.key} type="button" onClick={() => { setPlanKey(p.key); if (mode === "paid") setDollars(String(p.def.defaultMonthlyCents / 100)); }}
              className={`px-2 py-1 rounded text-xs border ${planKey === p.key ? "bg-tint border-ink text-foreground font-medium" : "border-rule text-muted"}`}>
              {p.def.label}
            </button>
          ))}
        </div>
      </div>

      <fieldset className="flex gap-4 text-xs">
        <label className="flex items-center gap-1.5">
          <input type="radio" name="adjust-mode" checked={mode === "paid"} onChange={() => setMode("paid")} /> Paid rate
        </label>
        <label className="flex items-center gap-1.5">
          <input type="radio" name="adjust-mode" checked={mode === "subsidized"} onChange={() => { setMode("subsidized"); if (!subsidyPlan) setPlanKey("cold_desk"); }} />
          Fully subsidized ($0/mo)
        </label>
      </fieldset>

      {mode === "paid" ? (
        rail !== "stripe" ? (
          <p className="text-xs text-muted">
            {rail === "onchain" ? "They pay in USDC: change the plan with the crypto plan editor below."
              : rail === "subsidized" ? "They're subsidized. To have them pay, end the subsidy, then send a checkout link."
              : "No card membership to change. Send a checkout link with Generate Stripe link."}
          </p>
        ) : (
          <div className="grid sm:grid-cols-3 gap-3">
            <label className="text-xs text-muted">Monthly rate ($)
              <input type="number" min="1" step="1" value={dollars} onChange={(e) => setDollars(e.target.value)} className={field} />
            </label>
            <label className="text-xs text-muted">Discount ($ off, optional)
              <input type="number" min="0" step="1" value={discountDollars} onChange={(e) => setDiscountDollars(e.target.value)} className={field} />
            </label>
            <label className="text-xs text-muted">For months (blank = always)
              <input type="number" min="1" max="36" value={discountMonths} onChange={(e) => setDiscountMonths(e.target.value)} className={field} />
            </label>
            <label className="text-xs text-muted sm:col-span-3">Note (needed below the plan&apos;s price or with a discount)
              <input value={note} onChange={(e) => setNote(e.target.value)} className={field} placeholder="e.g. Founding member rate" />
            </label>
            <p className="text-xs text-muted sm:col-span-3">Changes their Stripe subscription from the next bill; nothing is charged or refunded now.</p>
          </div>
        )
      ) : (
        <div className="grid sm:grid-cols-3 gap-3">
          <label className="text-xs text-muted sm:col-span-2">Reason (required)
            <input value={reason} onChange={(e) => setReason(e.target.value)} className={field} placeholder="e.g. Facilities manager" />
          </label>
          <label className="text-xs text-muted">Review by (optional)
            <input type="date" value={reviewOn} onChange={(e) => setReviewOn(e.target.value)} className={field} />
          </label>
          <p className="text-xs sm:col-span-3" data-testid="subsidy-summary">
            {paidRail
              ? <span className="text-warn">Ends their {rail === "onchain" ? "USDC" : "Stripe"} billing now, so they won&apos;t be charged again (no refund). Keeps desk access and their door code.</span>
              : <span className="text-muted">The hub pays: $0/mo, approved with desk access and a permanent door code. Nothing ends on the review date; it&apos;s a reminder.</span>}
          </p>
        </div>
      )}

      {deskChange && !canApprove && <p className="text-xs text-warn">Co-op members set a desk&apos;s membership.</p>}
      <div className="flex gap-2">
        <Button size="sm" disabled={busy || (deskChange && !canApprove) || (mode === "paid" && rail !== "stripe")} onClick={submit}
          className="btn-glass text-xs h-7 gap-1">
          {busy && <Loader2 className="w-3 h-3 animate-spin" />}
          {mode === "subsidized" ? (rail === "subsidized" ? "Save subsidy" : "Make subsidized") : "Set rate"}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setOpen(false)} className="text-xs h-7 text-muted">Cancel</Button>
      </div>
      {error && <p className="text-xs text-danger">{error}</p>}
    </div>
  );
}
