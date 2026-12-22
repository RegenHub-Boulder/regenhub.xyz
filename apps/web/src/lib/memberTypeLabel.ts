/** Plain words for `members.member_type` (the plan labels in lib/plans.ts use the same names). Client-safe. */
const MEMBER_TYPE_LABEL: Record<string, string> = {
  cold_desk: "Cold Desk",
  hot_desk: "Hot Desk",
  hub_friend: "Hub Friend",
  day_pass: "Day Pass",
};

export function memberTypeLabel(type: string | null | undefined): string {
  if (!type) return "—";
  return MEMBER_TYPE_LABEL[type] ?? type.replace(/_/g, " ");
}

/**
 * The portal's line under "Hi, Sam" (T-1514, U-32). A `day_pass` member row covers both someone with a few passes
 * and someone on a $30/$50/$100 day plan, so the plan decides: a day plan is "Day plan member", passes alone are
 * "Day pass guest"; a desk or hub friend is "<type> member".
 */
export function memberRoleLine(type: string | null | undefined, hasPlan: boolean): string {
  if (type === "day_pass") return hasPlan ? "Day plan member" : "Day pass guest";
  return `${memberTypeLabel(type)} member`;
}
