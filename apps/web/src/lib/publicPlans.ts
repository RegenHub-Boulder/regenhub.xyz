import { DAY_PASS_MEMBER_CENTS, DAY_PASS_PUBLIC_CENTS, getSelfServePlans, isDeskPlan, MEMBERSHIP_FROM_CENTS } from "@/lib/plans";

const SITE = "https://regenhub.xyz";

/**
 * The public plan catalog, field by field so nothing internal to PLANS (Stripe env names, member types) gets out.
 * A public contract (docs/PLANS-API.md): add fields freely; renaming or removing one is a new `version`.
 */
export function publicPlans() {
  return {
    version: 1,
    currency: "usd",
    membership_from_cents: MEMBERSHIP_FROM_CENTS,
    // Cheapest first.
    plans: getSelfServePlans().map(({ key, def }) => ({
      key,
      label: def.label,
      kind: isDeskPlan(key) ? ("desk" as const) : ("days" as const),
      monthly_cents: def.defaultMonthlyCents,
      /** Coworking days a month; null = every day (a desk). */
      days_per_month: def.monthlyDayPasses ?? null,
      description: def.description,
    })),
    day_pass: { public_cents: DAY_PASS_PUBLIC_CENTS, member_cents: DAY_PASS_MEMBER_CENTS },
    links: { membership: `${SITE}/membership`, apply: `${SITE}/apply`, free_day: `${SITE}/freeday` },
  };
}
