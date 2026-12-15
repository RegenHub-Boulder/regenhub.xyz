import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { rate, type EmailPerson, type Funnel } from "@/lib/emailAnalytics";
import { emailKindLabel } from "@/lib/emailLog";
import { ANALYTICS_DAYS, type EmailAnalytics as Data } from "@/lib/emailAnalyticsData";
import { AllowAgainButton } from "./AllowAgainButton";

/**
 * /admin/mail → Analytics (T-651): what happened to the mail we sent in the last 30 days, from our own send records
 * and Amazon SES's events (lib/emailAnalytics.ts). Server-rendered; the only action is "Mail again" on a suppressed
 * address.
 */

const day = (s: string | null) =>
  s ? new Date(s).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Denver" }) : "";

const PROBLEM_WORDS = { bounce: "Bounced", complaint: "Marked as spam", reject: "Rejected by SES" } as const;

function PersonIdentity({ email, person }: { email: string; person: EmailPerson }) {
  const displayName = person.name;
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5">
      {person.memberId ? (
        <Link href={`/admin/members/${person.memberId}`} className="font-medium text-foreground underline decoration-muted underline-offset-2 hover:text-sage hover:decoration-sage">
          {displayName ?? email}
        </Link>
      ) : (
        <span className="font-medium">{displayName ?? email}</span>
      )}
      {displayName && <span className="text-xs text-muted">{email}</span>}
      <Badge>{person.sourceLabel}</Badge>
    </span>
  );
}

function Stat({ label, value, note, testId }: { label: string; value: number | string; note?: string; testId: string }) {
  return (
    <div data-testid={testId}>
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="text-2xl tabular-nums">{value}</dd>
      {note && <dd className="text-xs text-muted">{note}</dd>}
    </div>
  );
}

function FunnelCells({ f, events }: { f: Funnel; events: boolean }) {
  const cell = "py-1.5 px-2 text-right";
  if (!events) {
    return (
      <>
        <td className={cell}>{f.sent}</td>
        <td colSpan={4} className={`${cell} text-muted`}>{f.sent ? "no SES events" : "·"}</td>
      </>
    );
  }
  return (
    <>
      <td className={cell}>{f.sent}</td>
      <td className={cell}>{f.delivered}</td>
      <td className={cell}>{f.opened} <span className="text-[11px] text-muted">{rate(f.opened, f.delivered)}</span></td>
      <td className={cell}>{f.clicked} <span className="text-[11px] text-muted">{rate(f.clicked, f.delivered)}</span></td>
      <td className={`${cell} ${f.bounced + f.complained ? "text-danger" : ""}`}>{f.bounced + f.complained}</td>
    </>
  );
}

/**
 * How many click events were left out as an inbox scanner's (lib/emailAnalytics.ts `scannerClicks`), so nothing is
 * hidden. Renders nothing at zero. The headline's opens to say how they are told apart. The issues table has its own
 * line: it counts every event for the issues listed, of any age, so it can differ from the 30-day headline.
 */
function ScannerNote({ count, testId, scope }: { count: number; testId: string; scope?: string }) {
  if (count <= 0) return null;
  const line = `${count} automated inbox scanner ${count === 1 ? "click" : "clicks"} filtered`;
  if (scope) return <p className="text-xs text-muted mt-2" data-testid={testId}>{line} {scope}</p>;
  return (
    <details className="text-xs text-muted mt-2" data-testid={testId}>
      <summary className="cursor-pointer">{line}</summary>
      <p className="mt-1 max-w-prose">
        Some mail servers open every link in a message to check it before the person sees it. When one address clicks
        four or more different links within ten seconds (or three within two), those clicks are counted here and not as
        Clicked. A click by the same person after that still counts. A scanner that opens only a link or two isn&rsquo;t
        caught, and opens aren&rsquo;t filtered.
      </p>
    </details>
  );
}

const scannerTotal = (rows: { funnel: Funnel }[]) => rows.reduce((n, r) => n + r.funnel.scannerClicks, 0);

const HEAD = ["Sent", "Delivered", "Opened", "Clicked", "Bounced or spam"];

function Head({ first }: { first: string }) {
  return (
    <thead>
      <tr className="text-xs text-muted border-b border-rule">
        <th className="py-1.5 pr-3 text-left font-medium">{first}</th>
        {HEAD.map((h) => <th key={h} className="py-1.5 px-2 text-right font-medium">{h}</th>)}
      </tr>
    </thead>
  );
}

export function EmailAnalytics({ data }: { data: Data }) {
  if (data.state === "no_table") {
    return <p className="text-sm text-muted" data-testid="analytics-no-table">Email analytics start once migration 077 runs.</p>;
  }
  if (data.state === "error") {
    return <p className="text-sm text-danger" data-testid="analytics-error">Couldn&rsquo;t read the email numbers just now. Reload to try again.</p>;
  }
  const { summary: s, kinds, issues, problems, suppressions } = data;
  return (
    <div className="space-y-8 max-w-4xl pt-4" data-testid="email-analytics">
      <section>
        <h2 className="text-lg font-semibold">Last {ANALYTICS_DAYS} days</h2>
        {!s.hasEvents && (
          <p className="text-sm text-muted mt-1" data-testid="analytics-no-events">
            No delivery events yet. Delivered, opened, clicked and bounced come from Amazon SES, so they start once mail
            goes out through SES with its configuration set.
          </p>
        )}
        <dl className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-x-6 gap-y-4 mt-3">
          <Stat testId="stat-sent" label="Sent" value={s.sent} />
          <Stat testId="stat-delivered" label="Delivered" value={s.hasEvents ? s.delivered : "–"} />
          <Stat testId="stat-opened" label="Opened" value={s.hasEvents ? s.opened : "–"}
            note={s.hasEvents ? `${rate(s.opened, s.delivered)} · ${s.openedPeople} ${s.openedPeople === 1 ? "person" : "people"}` : undefined} />
          <Stat testId="stat-clicked" label="Clicked" value={s.hasEvents ? s.clicked : "–"}
            note={s.hasEvents ? `${rate(s.clicked, s.delivered)} · ${s.clickedPeople} ${s.clickedPeople === 1 ? "person" : "people"}` : undefined} />
          <Stat testId="stat-bounced" label="Bounced / spam" value={s.hasEvents ? `${s.bounced} / ${s.complained}` : "–"} />
          <Stat testId="stat-suppressed" label="Not mailed" value={s.suppressed} note={s.suppressed === 1 ? "address held back" : "addresses held back"} />
        </dl>
        <p className="text-xs text-muted mt-3">
          Rates are of delivered mail. Opens are approximate: some mail apps load every message, others block the check.
          {s.hasEvents && " Clicked leaves out inbox scanners that open every link."}
        </p>
        <ScannerNote count={s.scannerClicks} testId="scanner-note-summary" />
      </section>

      <section>
        <h2 className="text-lg font-semibold mb-2">By kind</h2>
        <div className="overflow-x-auto">
          <table className="text-sm tabular-nums border-collapse w-full" data-testid="analytics-kinds">
            <Head first="Kind" />
            <tbody>
              {kinds.map((k) => (
                <tr key={k.key} className="border-b border-rule" data-kind={k.key}>
                  <th scope="row" className="py-1.5 pr-3 text-left font-normal">{k.label}</th>
                  <FunnelCells f={k.funnel} events={k.hasEvents} />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2 className="text-lg font-semibold mb-2">Newsletter issues</h2>
        {issues.length === 0 ? <p className="text-sm text-muted">No issue sent yet.</p> : (
          <div className="overflow-x-auto">
            <table className="text-sm tabular-nums border-collapse w-full" data-testid="analytics-issues">
              <Head first="Issue" />
              <tbody>
                {issues.map((i) => (
                  <tr key={i.id} className="border-b border-rule align-top" data-issue={i.issue_key}>
                    <th scope="row" className="py-1.5 pr-3 text-left font-normal">
                      {i.subject}
                      <span className="block text-[11px] text-muted">{i.issue_key} · {day(i.sent_at)}</span>
                    </th>
                    <FunnelCells f={i.funnel} events={i.hasEvents} />
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <ScannerNote count={scannerTotal(issues)} testId="scanner-note-issues" scope="across these issues" />
      </section>

      <section>
        <h2 className="text-lg font-semibold">Bounces and spam reports</h2>
        <p className="text-sm text-muted mt-1">
          A hard bounce or a spam report stops the newsletter, group messages, notes after a night and nudges to that
          address. Sign-in links, receipts, billing and approvals still go.
        </p>
        {problems.length === 0 ? <p className="text-sm text-muted mt-2">None in the last {ANALYTICS_DAYS} days.</p> : (
          <ul className="mt-2 text-sm divide-y divide-rule" data-testid="analytics-problems">
            {problems.map((p) => (
              <li key={`${p.type}:${p.email}`} className="py-2 space-y-0.5">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <PersonIdentity email={p.email} person={p.person} />
                  <span className={p.type === "reject" ? "text-warn" : "text-danger"}>
                    {PROBLEM_WORDS[p.type]}
                    {p.type === "bounce" && p.bounceType ? ` · ${p.bounceType}` : ""}
                  </span>
                  <span className="text-muted text-xs">{day(p.when)}{p.kind ? ` · ${emailKindLabel(p.kind)}` : ""}</span>
                </div>
                {p.detail && <p className="text-xs text-muted">{p.detail}</p>}
              </li>
            ))}
          </ul>
        )}
        <h3 className="text-base font-semibold mt-6">Not mailed</h3>
        {suppressions.length === 0 ? <p className="text-sm text-muted mt-1">No address is held back.</p> : (
          <ul className="mt-1 text-sm divide-y divide-rule" data-testid="analytics-suppressions">
            {suppressions.map((x) => (
              <li key={x.email} className="py-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                <PersonIdentity email={x.email} person={x.person} />
                <span className="text-muted text-xs">{x.reason === "complaint" ? "Marked as spam" : "Bounced"} · since {day(x.created_at)}</span>
                <span className="ml-auto"><AllowAgainButton email={x.email} /></span>
                {x.detail && <span className="basis-full text-xs text-muted">{x.detail}</span>}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
