import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { loginUrlFor } from "@/lib/safeNext";
import { portalViewer } from "@/lib/admin";

/**
 * The portal admin pages (members, billing, access, mail, referrals, shifts…): RegenHub admins only (`members.is_admin`,
 * not disabled). Today (/admin), the Scoreboard and People sit outside this group: co-op members open them too (T-687).
 * /admin/events (and /admin/stewards, which redirects there) sits outside this group: its authority is the Techne role, not this flag.
 */
export default async function StaffLayout({ children }: { children: React.ReactNode }) {
  const { user, isAdmin, canApprove } = await portalViewer();
  if (!user) redirect(loginUrlFor((await headers()).get("x-pathname")));
  // A co-op member who isn't a site admin lands on Today, the co-op workspace's home (app/admin/page.tsx).
  if (!isAdmin) redirect(canApprove ? "/admin" : "/portal");
  return <>{children}</>;
}
