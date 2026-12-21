/** Client-safe constants for subsidized memberships (T-1416); lib/membershipAdjust.ts holds the server side. */

/** The plans a subsidy may name: the desks. */
export const SUBSIDY_PLAN_KEYS = ["cold_desk", "hot_desk"] as const;
export type SubsidyPlanKey = (typeof SUBSIDY_PLAN_KEYS)[number];
export const isSubsidyPlan = (key: unknown): key is SubsidyPlanKey =>
  typeof key === "string" && (SUBSIDY_PLAN_KEYS as readonly string[]).includes(key);

export const REASON_MAX = 300;

/** "YYYY-MM-DD", a real calendar date. */
export function isIsoDate(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}
