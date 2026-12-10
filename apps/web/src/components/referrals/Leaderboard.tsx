import { formatCredit, type LeaderRow } from "@/lib/referrals";

/** The coopetition board: referrers and their counts, never who they brought. */
export function Leaderboard({ rows, credit = true }: { rows: LeaderRow[]; credit?: boolean }) {
  if (!rows.length) return <p className="text-sm text-muted">Nobody has brought anyone in yet. Be the first.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm" data-testid="leaderboard">
        <thead>
          <tr className="border-b border-rule text-left text-xs text-muted">
            <th className="py-2 pr-3 font-medium">#</th>
            <th className="py-2 pr-3 font-medium">Member</th>
            <th className="py-2 pr-3 font-medium text-right">Members brought</th>
            <th className="py-2 pr-3 font-medium text-right">Came in</th>
            <th className="py-2 pr-3 font-medium text-right">Invited</th>
            <th className="py-2 pr-3 font-medium text-right">Onboarding done</th>
            {credit && <th className="py-2 font-medium text-right">Credit / mo</th>}
          </tr>
        </thead>
        <tbody className="divide-y divide-rule">
          {rows.map((r, i) => (
            <tr key={i} className={r.mine ? "bg-tint" : undefined}>
              <td className="py-2 pr-3 tabular-nums">{r.rank}</td>
              <td className="py-2 pr-3">{r.name}{r.mine && <span className="text-muted"> (you)</span>}</td>
              <td className="py-2 pr-3 text-right tabular-nums">{r.converted}</td>
              <td className="py-2 pr-3 text-right tabular-nums">{r.visited}</td>
              <td className="py-2 pr-3 text-right tabular-nums">{r.invited}</td>
              <td className="py-2 pr-3 text-right tabular-nums">{r.driPercent}%</td>
              {credit && <td className="py-2 text-right tabular-nums">{formatCredit(r.monthlyCreditCents)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
