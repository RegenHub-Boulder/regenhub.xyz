"use client";

import { useMemo, useState } from "react";
import { REVENUE_GOALS, goalOutcome, outcomeSentences, type ModelInputs } from "@/lib/goalModel";
import type { ModelDefaults, Source } from "@/lib/goalModelInputs";

/**
 * "What it takes" on /admin/scoreboard (T-538): the assumptions as one sentence with the numbers editable in place
 * (in this browser only, never saved), each number's source in small type, then plain sentences per goal.
 */

const monthName = (key: string) =>
  new Date(`${key}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "long", timeZone: "UTC" });
const round1 = (n: number) => Math.round(n * 10) / 10;

/** A number field that keeps what was typed (so it can be cleared and retyped); a blank or bad entry counts as 0. */
function Num({ value, onChange, label, suffix, prefix, testId }: {
  value: string; onChange: (v: string) => void; label: string; suffix?: string; prefix?: string; testId: string;
}) {
  return (
    <span className="whitespace-nowrap">
      {prefix}
      <input
        type="number" inputMode="decimal" min={0} step="any" aria-label={label} data-testid={testId}
        value={value} onChange={(e) => onChange(e.target.value)}
        className="mx-0.5 w-16 rounded border border-rule bg-sheet px-1.5 py-0.5 text-right tabular-nums text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
      {suffix}
    </span>
  );
}

/** What a field holds, as a number: 0 for blank or bad, never below 0. */
const num = (v: string) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

function SourceLine({ what, s }: { what: string; s: Source }) {
  return (
    <li>
      <span className="font-medium">{what}:</span> {s.estimate ? <span className="text-warn">{s.text}</span> : s.text}
    </li>
  );
}

export function WhatItTakes({ defaults, nowCents, nowIso }: { defaults: ModelDefaults; nowCents: number; nowIso: string }) {
  const start = {
    churn: String(round1(defaults.inputs.churn * 100)),
    cameIn: String(round1(defaults.inputs.steps[0].rate * 100)),
    joined: String(round1(defaults.inputs.steps[1].rate * 100)),
    arpu: String(Math.round(defaults.inputs.arpuCents / 100)),
  };
  const [v, setV] = useState(start);
  const set = (k: keyof typeof start) => (n: string) => setV((p) => ({ ...p, [k]: n }));
  const changed = (Object.keys(start) as (keyof typeof start)[]).some((k) => v[k] !== start[k]);

  // Untouched, the model runs on exactly the inputs the server (and the MCP) used.
  const inputs: ModelInputs = useMemo(() => changed ? {
    churn: Math.min(num(v.churn), 100) / 100,
    top: defaults.inputs.top,
    steps: [
      { label: defaults.inputs.steps[0].label, rate: Math.min(num(v.cameIn), 100) / 100 },
      { label: defaults.inputs.steps[1].label, rate: Math.min(num(v.joined), 100) / 100 },
    ],
    arpuCents: Math.round(num(v.arpu) * 100),
  } : defaults.inputs, [v, changed, defaults.inputs]);
  const outcomes = REVENUE_GOALS.map((g) => goalOutcome(g, nowCents, new Date(nowIso), inputs));
  const recent = defaults.topRecent;

  return (
    <div className="space-y-4 text-sm" data-testid="what-it-takes">
      <div>
        <p className="leading-8">
          We lose <Num value={v.churn} onChange={set("churn")} label="Paying members lost a month (%)" suffix="%" testId="in-churn" /> of
          paying members a month. Of {inputs.top}, <Num value={v.cameIn} onChange={set("cameIn")} label="Free days that come in (%)" suffix="%" testId="in-came-in" /> come
          in and <Num value={v.joined} onChange={set("joined")} label="Of those who come in, share who join (%)" suffix="%" testId="in-joined" /> of
          those join. A new member pays <Num value={v.arpu} onChange={set("arpu")} label="What a new member pays a month ($)" prefix="$" testId="in-arpu" /> a month.
          {changed && (
            <button type="button" onClick={() => setV(start)} className="ml-2 text-xs text-sage hover:underline" data-testid="reset-model">
              Back to our numbers
            </button>
          )}
        </p>
        <ul className="mt-1 space-y-0.5 text-xs text-muted" data-testid="model-sources">
          <SourceLine what="Lost a month" s={defaults.sources.churn} />
          <SourceLine what="Come in" s={defaults.sources.steps[0]} />
          <SourceLine what="Join" s={defaults.sources.steps[1]} />
          <SourceLine what="A new member pays" s={defaults.sources.arpu} />
        </ul>
      </div>

      {outcomes.map((o) => (
        <div key={o.goal.key} data-testid={`model-${o.goal.key}`}>
          <p className="text-xs font-semibold text-sage">{o.goal.title}</p>
          {outcomeSentences(o, inputs).map((line) => <p key={line}>{line}</p>)}
        </div>
      ))}

      {recent && (
        <p data-testid="model-recent">
          Free days approved in {monthName(recent.lastMonth)}: <strong className="tabular-nums">{recent.last}</strong>; so far in {monthName(recent.thisMonth)}: <strong className="tabular-nums">{recent.soFar}</strong>.
        </p>
      )}
      <p className="text-xs text-muted">
        Counts only the free-day way in: members who join after a day pass or a night lower these numbers. Revenue, not
        head count, so a day plan and a desk each count at what they pay. Changes here stay in this browser.
      </p>
    </div>
  );
}
