/**
 * A live subsidized membership (migration 083, T-1416) holds a desk plan; the member's type follows that plan. Changing
 * `member_type` by hand (the admin member form, the bot's /admin → Change type) would leave the $0 subsidy on a tier
 * the member no longer has, so both refuse a different type while one is live and point to Adjust membership, which
 * changes or ends the subsidy and the type together.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SubsidyDb = { from: (table: string) => any };

export const SUBSIDY_TYPE_LOCKED =
  "This member's desk is subsidized. Change or end the subsidy from Adjust membership on their admin page; that changes the member type with it.";

/** The plan of the member's live subsidy, or null when they have none. Throws if it can't tell. */
export async function liveSubsidyPlan(db: SubsidyDb, memberId: number): Promise<string | null> {
  const { data, error } = await db.from("subscriptions").select("plan_key")
    .eq("member_id", memberId).eq("payment_rail", "subsidized").eq("status", "active").maybeSingle();
  if (error) throw new Error(`subsidy read failed: ${error.message}`);
  return (data as { plan_key: string | null } | null)?.plan_key ?? null;
}

/** True when a type change would strand a live subsidy: there is one, and the new type isn't its plan. */
export const strandsSubsidy = (subsidyPlan: string | null, newType: string) => subsidyPlan !== null && subsidyPlan !== newType;
