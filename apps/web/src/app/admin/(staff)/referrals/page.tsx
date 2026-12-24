import { redirect } from "next/navigation";
import { requireAdminMember } from "@/lib/admin";
import { createServiceClient } from "@/lib/supabase/admin";
import { ReferralsNotReady, readLedger } from "@/lib/referralsData";
import { CREDIT_MONTHS, CREDIT_RATE_BPS, CREDIT_STATE_LABEL, DRI_STEPS, REFERRAL_STATUS_LABEL, formatCredit } from "@/lib/referrals";
import { Leaderboard } from "@/components/referrals/Leaderboard";
import { AttributionForm } from "@/components/referrals/AttributionForm";

export const metadata = { title: "Referrals — RegenHub Admin" };
export const dynamic = "force-dynamic";

const day = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Denver" }) : "–";

const SOURCE: Record<string, string> = { link: "Link", free_day: "Free day", application: "Application", manual: "By hand" };

/**
 * The referrals ledger (T-662, migration 079), site admins only ((staff) layout). Who brought whom, each referral's
 * 20% × 12-month credit, and a total per referrer. Read-only accounting: nothing here touches Stripe; an admin applies
 * credits by hand.
 */
export default async function AdminReferralsPage() {
  // Checked here too: a layout can be skipped on a partial render, and the reads below use the service role.
  if (!await requireAdminMember()) redirect("/portal");
  const admin = createServiceClient();
  let ledger: Awaited<ReturnType<typeof readLedger>> | null = null;
  let problem = "Couldn't read referrals just now.";
  try {
    ledger = await readLedger(admin);
  } catch (err) {
    if (err instanceof ReferralsNotReady) problem = err.message;
    else console.error("[admin referrals] read failed:", err);
  }
  const { data: memberRows } = await admin.from("members").select("id, name, disabled").order("name");
  const members = ((memberRows ?? []) as { id: number; name: string; disabled: boolean | null }[]).filter((m) => !m.disabled);

  return (
    <div className="max-w-6xl space-y-10">
      <header className="space-y-2">
        <h1 className="text-3xl font-bold text-forest">Referrals</h1>
        <p className="text-sm text-muted">
          One level: a member earns {CREDIT_RATE_BPS / 100}% of the monthly membership of each person they brought, for{" "}
          {CREDIT_MONTHS} months from when that person started paying. Nothing here touches Stripe: apply credits by hand.
          Accrued counts only the months they were paying, at that plan; an estimate.
        </p>
      </header>

      {!ledger ? <p className="text-sm text-danger">{problem}</p> : (
        <>
          <section aria-labelledby="by-referrer" className="space-y-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 id="by-referrer" className="text-sm font-semibold">Credit by referrer</h2>
              <a href="/api/admin/referrals" className="text-sm text-sage underline">Download CSV</a>
            </div>
            {ledger.summary.length === 0 ? <p className="text-sm text-muted">No referrals yet.</p> : (
              <table className="w-full text-sm" data-testid="credit-summary">
                <thead>
                  <tr className="border-b border-rule text-left text-xs text-muted">
                    <th className="py-2 pr-3 font-medium">Referrer</th>
                    <th className="py-2 pr-3 font-medium text-right">Referrals</th>
                    <th className="py-2 pr-3 font-medium text-right">Members now</th>
                    <th className="py-2 pr-3 font-medium text-right">Credit this month</th>
                    <th className="py-2 font-medium text-right">Accrued so far (est.)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-rule">
                  {ledger.summary.map((s) => (
                    <tr key={s.referrerId}>
                      <td className="py-2 pr-3"><a className="underline" href={`/admin/members/${s.referrerId}`}>{s.referrer}</a></td>
                      <td className="py-2 pr-3 text-right tabular-nums">{s.referrals}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">{s.members}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">{formatCredit(s.monthlyCents)}</td>
                      <td className="py-2 text-right tabular-nums">{formatCredit(s.accruedCents)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section aria-labelledby="attributions" className="space-y-3">
            <h2 id="attributions" className="text-sm font-semibold">Every referral ({ledger.rows.length})</h2>
            {ledger.rows.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-sm" data-testid="attribution-table">
                  <thead>
                    <tr className="border-b border-rule text-left text-xs text-muted">
                      <th className="py-2 pr-3 font-medium">Person</th>
                      <th className="py-2 pr-3 font-medium">Brought by</th>
                      <th className="py-2 pr-3 font-medium">How</th>
                      <th className="py-2 pr-3 font-medium">Where they are</th>
                      <th className="py-2 pr-3 font-medium">Paying since</th>
                      <th className="py-2 pr-3 font-medium">Credit</th>
                      <th className="py-2 font-medium text-right">Onboarding</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-rule">
                    {ledger.rows.map((r) => (
                      <tr key={r.id}>
                        <td className="py-2 pr-3">
                          {r.referredMemberId ? <a className="underline" href={`/admin/members/${r.referredMemberId}`}>{r.name ?? r.email}</a> : (r.name ?? r.email)}
                          <div className="text-xs text-muted">{r.email}</div>
                        </td>
                        <td className="py-2 pr-3">{r.referrer}</td>
                        <td className="py-2 pr-3">{SOURCE[r.source] ?? r.source}<div className="text-xs text-muted">{day(r.attributedAt)}</div></td>
                        <td className="py-2 pr-3">{REFERRAL_STATUS_LABEL[r.status]}</td>
                        <td className="py-2 pr-3">{day(r.convertedAt)}</td>
                        <td className="py-2 pr-3">
                          {r.credit.state === "earning"
                            ? `${formatCredit(r.credit.monthlyCents)}/mo, ${r.credit.monthsCredited} of ${r.credit.months} months credited`
                            : CREDIT_STATE_LABEL[r.credit.state]}
                          {r.credit.endsAt && <div className="text-xs text-muted">ends {day(r.credit.endsAt)}</div>}
                        </td>
                        <td className="py-2 text-right tabular-nums">{r.driDone} of {DRI_STEPS.length}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section aria-labelledby="board" className="space-y-3">
            <h2 id="board" className="text-sm font-semibold">Leaderboard, as members see it</h2>
            <Leaderboard rows={ledger.board} />
          </section>
        </>
      )}

      <section aria-labelledby="by-hand" className="space-y-3">
        <h2 id="by-hand" className="text-sm font-semibold">Record a referral by hand</h2>
        <p className="text-xs text-muted">For someone a member brought in person. A person already referred keeps their first referrer unless you move it.</p>
        <AttributionForm members={members.map(({ id, name }) => ({ id, name }))} />
      </section>
    </div>
  );
}
