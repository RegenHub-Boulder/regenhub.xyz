import { expect, it } from "vitest";
import { GET } from "./route";
import { MEMBERSHIP_LADDER, PLANS } from "@/lib/plans";

it("serves the ladder at the site's own prices, readable from any site, with nothing internal", async () => {
  const res = GET();
  expect(res.headers.get("access-control-allow-origin")).toBe("*");
  expect(res.headers.get("cache-control")).toMatch(/^public, max-age=\d+/);
  const body = await res.json();
  expect(body.plans.map((p: { label: string; monthly_cents: number }) => [p.label, p.monthly_cents]))
    .toEqual(MEMBERSHIP_LADDER.map((p) => [p.label, p.defaultMonthlyCents]));
  expect(body.plans.map((p: { kind: string; days_per_month: number | null }) => [p.kind, p.days_per_month]))
    .toEqual([["days", 1], ["days", 2], ["days", 5], ["desk", null], ["desk", null]]);
  // The public contract (docs/PLANS-API.md): exactly these fields, so a new internal one on PLANS can't slip out.
  expect(Object.keys(body)).toEqual(["version", "currency", "membership_from_cents", "plans", "day_pass", "links"]);
  for (const p of body.plans) expect(Object.keys(p)).toEqual(["key", "label", "kind", "monthly_cents", "days_per_month", "description"]);
  expect(body.plans).toHaveLength(Object.keys(PLANS).length);
  expect(JSON.stringify(body)).not.toMatch(/stripe|product/i);
});
