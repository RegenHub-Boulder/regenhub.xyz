import Link from "next/link";
import { LeadOutreachRow } from "@/components/admin/LeadOutreachRow";
import { LeadOutreachAgentPanel } from "@/components/admin/LeadOutreachAgentPanel";
import { NOT_READY, SOURCE_FILTERS, STATUS_FILTERS, type Lead, type LeadFilter } from "@/lib/leadOutreach";

/**
 * People → Outreach (T-661): warm leads who aren't members, to clean up, claim and call. Filters are links (one URL per
 * view, like Free days); the list and its actions read and write through lib/leadOutreach.ts, the same code as the
 * MCP's lead tools. Co-op members and site admins only: it shows emails.
 */
export function LeadOutreach({ leads, total, filter, ready, viewerId, isAdmin, mcpUrl }: {
  leads: Lead[];
  /** All leads before the filter. */
  total: number;
  filter: LeadFilter;
  ready: boolean;
  viewerId: number;
  isAdmin: boolean;
  mcpUrl: string;
}) {
  const query = (patch: Record<string, string | undefined>) => {
    const q = new URLSearchParams({ tab: "outreach" });
    const cur: Record<string, string | undefined> = {
      status: filter.status, source: filter.source, q: filter.q, ...patch,
    };
    for (const [k, v] of Object.entries(cur)) if (v && v !== "all") q.set(k, v);
    return q;
  };
  const href = (patch: Record<string, string | undefined>) => `/admin/people?${query(patch).toString()}`;
  const csv = (() => { const q = query({}); q.delete("tab"); return `/api/admin/leads/export?${q.toString()}`; })();

  const linkClass = (on: boolean) =>
    `px-2.5 py-1 text-sm rounded border whitespace-nowrap ${on ? "border-ink text-foreground bg-tint" : "border-rule text-muted hover:text-foreground"}`;

  return (
    <div className="space-y-4" data-testid="lead-outreach">
      <p className="text-sm text-muted">
        People who claimed a free day, bought a day pass, joined the stay-in-touch list or applied, and aren&apos;t members.
        Mark who&apos;s in Boulder, claim the ones you&apos;ll call, and leave a note for the next person.
      </p>
      {!ready && <p className="text-sm text-warn" data-testid="leads-not-ready">{NOT_READY} Until then nothing here can be saved.</p>}

      <div className="space-y-2">
        <nav aria-label="Status" className="flex gap-1.5 flex-wrap">
          {STATUS_FILTERS.map((s) => (
            <Link key={s.key} href={href({ status: s.key })} aria-current={(filter.status ?? "all") === s.key ? "page" : undefined}
              className={linkClass((filter.status ?? "all") === s.key)}>{s.label}</Link>
          ))}
        </nav>
        <nav aria-label="Source" className="flex gap-1.5 flex-wrap">
          {SOURCE_FILTERS.map((s) => (
            <Link key={s.key} href={href({ source: s.key })} aria-current={(filter.source ?? "all") === s.key ? "page" : undefined}
              className={linkClass((filter.source ?? "all") === s.key)}>{s.label}</Link>
          ))}
        </nav>
        <form action="/admin/people" method="get" className="flex gap-2 items-center flex-wrap">
          <input type="hidden" name="tab" value="outreach" />
          {filter.status && <input type="hidden" name="status" value={filter.status} />}
          {filter.source && <input type="hidden" name="source" value={filter.source} />}
          <input name="q" defaultValue={filter.q ?? ""} placeholder="Search name, email or note" aria-label="Search leads"
            className="glass-input text-sm px-2 py-1.5 rounded w-64 max-w-full" />
          <button type="submit" className="btn-glass text-xs h-8 px-3">Search</button>
          <span className="text-sm text-muted tabular-nums" data-testid="lead-count">{leads.length} of {total}</span>
          <a href={csv} className="btn-glass text-xs h-8 px-3 inline-flex items-center ml-auto" data-testid="leads-csv">Download CSV</a>
        </form>
      </div>

      <LeadOutreachAgentPanel mcpUrl={mcpUrl} />

      {leads.length === 0 ? (
        <p className="text-sm text-muted py-4">Nobody matches.</p>
      ) : (
        <ul className="divide-y divide-rule border-y border-rule">
          {leads.map((l) => (
            <LeadOutreachRow key={l.email} lead={l} ready={ready} viewerId={viewerId} isAdmin={isAdmin} />
          ))}
        </ul>
      )}
    </div>
  );
}
