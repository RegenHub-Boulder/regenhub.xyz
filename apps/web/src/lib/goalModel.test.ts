import { describe, expect, it } from "vitest";
import {
  REVENUE_GOALS, about, funnelFor, funnelWords, goalOutcome, growNewMembers, holdNewMembers, outcomeSentences,
  type ModelInputs, type RevenueGoal,
} from "./goalModel";
import { MODEL_ESTIMATES, completeMonths, measuredChurn, modelDefaults, newMemberRevenue } from "./goalModelInputs";
import type { LeakFunnels } from "./leakFunnel";
import type { SubRow } from "./scoreboard";

const STEPS = [{ label: "come in", rate: 0.1 }, { label: "join", rate: 0.1 }];
const inputs = (over: Partial<ModelInputs> = {}): ModelInputs => ({ churn: 0.1, top: "free days approved", steps: STEPS, arpuCents: 25_000, ...over });

describe("the model's arithmetic", () => {
  it("Michael's case: 20 hot desks, 2 lost a month, 10% at each step → 200 → 20 → 2", () => {
    // Steady state ~20 hot desks ($250 each = $5,000), losing 2 a month = 10% churn.
    const hold = holdNewMembers(20 * 25_000, 2 / 20, 25_000);
    expect(hold).toBeCloseTo(2, 10);
    const funnel = funnelFor(hold, STEPS);
    expect(funnel.map((n) => Math.round(n * 1e9) / 1e9)).toEqual([200, 20, 2]);
    expect(funnelWords(funnel, inputs())).toBe("200 free days approved → 20 come in → 2 join");
  });

  it("holding with no churn takes nobody; a 0% step can't be filled", () => {
    expect(holdNewMembers(275_000, 0, 5_000)).toBe(0);
    expect(holdNewMembers(275_000, 0, 0)).toBe(0); // nobody leaves: nobody needed, whatever they'd pay
    expect(funnelFor(2, [{ label: "x", rate: 0 }])[0]).toBe(Infinity);
    expect(about(Infinity)).toBe("no number of");
  });

  it("growing with no churn: the gap over what each new member pays, spread over the months", () => {
    // $0 → $3,000 in 3 months at $100 a member: 30 members, 10 a month.
    expect(growNewMembers(0, 300_000, 3, 0, 10_000)).toBeCloseTo(10, 10);
  });

  it("growing with churn: hand-worked, and the month-by-month recurrence lands on the goal", () => {
    // R0 $1,000, half lost each month, one month: 1000·0.5 + n·100 = 3000 → n = 25.
    expect(growNewMembers(100_000, 300_000, 1, 0.5, 10_000)).toBeCloseTo(25, 10);
    // 6 months at 5% churn from $1,710 to $2,750 with $45 members: simulate R(t+1) = R(t)(1−c) + n·a.
    const n = growNewMembers(171_000, 275_000, 6, 0.05, 4_500);
    let r = 171_000;
    for (let t = 0; t < 6; t++) r = r * 0.95 + n * 4_500;
    expect(r).toBeCloseTo(275_000, 6);
  });

  it("a goal already reached needs only holding; a passed date says so", () => {
    const goal: RevenueGoal = { key: "short", title: "Short term", covers: "rent", targetCents: 200_000, date: "2027-01-20" };
    const now = new Date("2026-12-01T12:00:00Z");
    const reached = goalOutcome(goal, 250_000, now, inputs());
    expect(reached).toMatchObject({ reached: true, growNew: null, growFunnel: null });
    expect(outcomeSentences(reached, inputs())[0]).toBe("We're at $2,000 or more already.");
    const late = goalOutcome(goal, 100_000, new Date("2027-02-01T12:00:00Z"), inputs());
    expect(late.growNew).toBeNull();
    expect(outcomeSentences(late, inputs())[0]).toBe("The date for $2,000 has passed.");
  });

  it("says it in plain sentences", () => {
    const goal: RevenueGoal = { key: "long", title: "Long term", covers: "x", targetCents: 500_000, date: "2027-11-19" };
    const o = goalOutcome(goal, 500_000, new Date("2026-12-01T12:00:00Z"), inputs());
    expect(outcomeSentences(o, inputs())[1]).toBe(
      "To hold $5,000 we need about 2 new members a month, which means about 200 free days approved a month.",
    );
  });

  it("has the two goals, short then long", () => {
    expect(REVENUE_GOALS.map((g) => [g.key, g.targetCents])).toEqual([["short", 275_000], ["long", 500_000]]);
  });
});

// ── The starting numbers ─────────────────────────────────────────────────────

let nextId = 1;
const sub = (member: number, created: string, over: Partial<SubRow> = {}): SubRow => ({
  id: nextId++, member_id: member, plan_key: "member_2day", status: "active", monthly_cents: 5_000, net_cents: 5_000,
  payment_rail: "stripe", created_at: created, canceled_at: null, ...over,
} as SubRow);
const NOW = new Date("2026-11-30T18:00:00Z");

describe("churn from subscription history", () => {
  it("weighs each member who left by what they paid; a plan change isn't a loss", () => {
    nextId = 1;
    const subs = [
      sub(1, "2026-01-10T18:00:00Z"),
      sub(2, "2026-01-10T18:00:00Z"),
      // Member 3 ($50) left mid-October.
      sub(3, "2026-01-10T18:00:00Z", { status: "canceled", canceled_at: "2026-10-15T18:00:00Z" }),
      // Member 4 moved from $50 to a $250 desk in September: one subscription ended, another began the same day.
      sub(4, "2026-01-10T18:00:00Z", { status: "canceled", canceled_at: "2026-09-12T18:00:00Z" }),
      sub(4, "2026-09-12T18:00:00Z", { plan_key: "hot_desk", monthly_cents: 25_000, net_cents: 25_000 }),
    ];
    expect(completeMonths(NOW)).toEqual(["2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10"]);
    const c = measuredChurn(subs, NOW);
    // May–Sep start: 4 × $50 = $200 each; Oct start: 3 × $50 + $250 = $400. Lost: member 3's $50 in October.
    expect(c).toMatchObject({ lost: 1, base: 24, lostCents: 5_000, baseCents: 5 * 20_000 + 40_000 });
    expect(c.rate).toBeCloseTo(5_000 / 140_000, 10);
  });

  it("a move to a cheaper plan and a past-due spell aren't losses", () => {
    nextId = 1;
    const subs = [
      // Member 1: a $250 desk until Oct 10, then a $30 day plan.
      sub(1, "2026-01-10T18:00:00Z", { plan_key: "hot_desk", monthly_cents: 25_000, net_cents: 25_000, status: "canceled", canceled_at: "2026-10-10T18:00:00Z" }),
      sub(1, "2026-10-10T18:00:00Z", { plan_key: "member_basic", monthly_cents: 3_000, net_cents: 3_000 }),
      // Member 2: $50, past due since Oct 20 and still billed.
      sub(2, "2026-01-10T18:00:00Z", { status: "past_due", past_due_since: "2026-10-20T18:00:00Z" }),
    ];
    const c = measuredChurn(subs, NOW, ["2026-10"]);
    expect(c).toMatchObject({ lost: 0, base: 2, lostCents: 0, baseCents: 30_000 });
  });

  it("a desk leaving weighs more than a day plan", () => {
    nextId = 1;
    const subs = [
      sub(1, "2026-01-10T18:00:00Z", { plan_key: "member_basic", monthly_cents: 3_000, net_cents: 3_000 }),
      sub(2, "2026-01-10T18:00:00Z", { plan_key: "hot_desk", monthly_cents: 25_000, net_cents: 25_000, status: "canceled", canceled_at: "2026-10-15T18:00:00Z" }),
    ];
    // One of two members left (50% of heads), but $250 of $280 a month (89% of revenue) in October.
    const c = measuredChurn(subs, NOW, ["2026-10"]);
    expect(c.rate).toBeCloseTo(25_000 / 28_000, 10);
  });

  it("thin or zero churn falls back to the estimate, marked as one", () => {
    nextId = 1;
    const d = modelDefaults({ subs: [sub(1, "2026-01-10T18:00:00Z")], now: NOW, leaks: null, netCents: 5_000 });
    expect(d.inputs.churn).toBe(MODEL_ESTIMATES.churn);
    expect(d.sources.churn).toMatchObject({ estimate: true });
    expect(d.sources.churn.text).toMatch(/only 6 member-months/);
    // No funnel read: both rates are estimates, and the recent count isn't shown.
    expect(d.inputs.steps.map((s) => s.rate)).toEqual([MODEL_ESTIMATES.cameIn, MODEL_ESTIMATES.joined]);
    expect(d.sources.steps.every((s) => s.estimate)).toBe(true);
    expect(d.topRecent).toBeNull();
  });
});

describe("what a new member pays", () => {
  it("averages the first plan of members who first joined in the window, with the mix", () => {
    nextId = 1;
    const subs = [
      sub(1, "2025-03-01T18:00:00Z", { plan_key: "cold_desk", monthly_cents: 50_000, net_cents: 50_000 }), // before the window
      sub(2, "2026-07-02T18:00:00Z", { plan_key: "member_basic", monthly_cents: 3_000, net_cents: 3_000 }),
      sub(3, "2026-08-02T18:00:00Z", { plan_key: "member_basic", monthly_cents: 3_000, net_cents: 3_000 }),
      sub(4, "2026-09-02T18:00:00Z", { plan_key: "hot_desk", monthly_cents: 25_000, net_cents: 25_000 }),
    ];
    const r = newMemberRevenue(subs, NOW);
    expect(r).toMatchObject({ members: 3, avgCents: 10_333 });
    expect(r.mix).toBe("2 $30 plan, 1 Hot desk");
    const d = modelDefaults({ subs, now: NOW, leaks: null, netCents: 81_000 });
    expect(d.inputs.arpuCents).toBe(10_300); // rounded to whole dollars once, for the page and the MCP alike
    expect(d.sources.arpu).toMatchObject({ estimate: false });
  });

  it("with fewer than three new members, uses today's average", () => {
    nextId = 1;
    const subs = [sub(1, "2025-03-01T18:00:00Z", { plan_key: "hot_desk", monthly_cents: 25_000, net_cents: 25_000 })];
    const d = modelDefaults({ subs, now: NOW, leaks: null, netCents: 25_000 });
    expect(d.inputs.arpuCents).toBe(25_000);
    expect(d.sources.arpu).toMatchObject({ estimate: true });
    expect(d.sources.arpu.text).toMatch(/today's 1 paying members/);
  });
});

describe("conversion rates from the drop-off funnel", () => {
  it("takes the free-day door's settled counts, and the recent months' starts", () => {
    const leaks = {
      cardPeriods: "stripe", biggest: null,
      doors: [{
        door: "free_day", label: "", started: 40, alreadyMembers: 0, noMemberRow: 0, read: true,
        steps: [
          { key: "came_in", label: "", count: 0, ofPrev: null, ofStart: null, settled: { prev: 30, reached: 18 } },
          { key: "joined", label: "", count: 0, ofPrev: null, ofStart: null, settled: { prev: 12, reached: 3 } },
        ],
        cohorts: [{ month: "2026-10", started: 9, steps: [] }, { month: "2026-11", started: 4, steps: [] }],
      }],
    } as unknown as LeakFunnels;
    const d = modelDefaults({ subs: [], now: NOW, leaks, netCents: 0 });
    expect(d.inputs.steps.map((s) => s.rate)).toEqual([0.6, 0.25]);
    expect(d.sources.steps[0]).toMatchObject({ estimate: false });
    expect(d.sources.steps[0].text).toMatch(/^18 of 30 /);
    expect(d.topRecent).toEqual({ lastMonth: "2026-10", last: 9, thisMonth: "2026-11", soFar: 4 });
  });
});

describe("edge words", () => {
  it("zero new members need zero people at every step, even through a 0% step", () => {
    expect(funnelFor(0, [{ label: "x", rate: 0 }, { label: "y", rate: 0.5 }])).toEqual([0, 0, 0]);
  });
  it("a tiny number doesn't read as 0, and $0 a member says it can't be done", () => {
    expect(about(0.01)).toBe("under 0.1");
    expect(about(-1)).toBe("0");
    const goal: RevenueGoal = { key: "long", title: "Long term", covers: "x", targetCents: 500_000, date: "2027-11-19" };
    const o = goalOutcome(goal, 0, new Date("2026-12-01T12:00:00Z"), inputs({ arpuCents: 0 }));
    expect(outcomeSentences(o, inputs({ arpuCents: 0 }))).toEqual(["At $0 a new member, no number of new members reaches or holds $5,000."]);
  });
});
