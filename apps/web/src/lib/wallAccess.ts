import { createHash, timingSafeEqual } from "node:crypto";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { hubMemberById } from "@/lib/presence";

/**
 * Who may see the hub wall (/wall, T-663). It shows who is physically in the hub right now, so never the open
 * internet: a hub member signed in (lib/presence.ts `isHubMember`), or the wall screen in the hub, which opens
 * `/wall?k=<HUB_WALL_TOKEN>`. Anyone else signed out goes to sign-in; a signed-in non-member gets a 404.
 */
export type WallAccess = "token" | "member" | "login" | "denied";

/** Pure: does `given` match the wall token? Timing-safe; an unset or empty token matches nothing. */
export function wallTokenMatches(given: string | null | undefined, expected: string | null | undefined): boolean {
  if (!given || !expected) return false;
  // Hash both so the comparison is over equal lengths and the token's length doesn't leak.
  const a = createHash("sha256").update(given, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

export async function wallAccess(k: string | undefined): Promise<WallAccess> {
  if (wallTokenMatches(k, process.env.HUB_WALL_TOKEN)) return "token";
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return "login";
  const service = createServiceClient();
  const { data: member, error } = await service.from("members").select("id").eq("supabase_user_id", user.id).maybeSingle();
  if (error) throw new Error(`member read failed: ${error.message}`);
  if (!member) return "denied";
  return (await hubMemberById(service, (member as { id: number }).id)) ? "member" : "denied";
}
