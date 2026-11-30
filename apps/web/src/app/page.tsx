import type { Metadata } from "next";
import { OG_IMAGES } from "@/lib/metadata";
import { MEMBERSHIP_FROM_CENTS, formatCents } from "@/lib/plans";
import { createClient } from "@/lib/supabase/server";
import RegenHubLanding from "@/components/landing/RegenHubLanding";
import type { HomeVisitor } from "@/components/landing/HomeHero";
import { PAYING_STATUSES, isMemberInStanding } from "@/lib/memberStanding";

const SHARE_LINE = `Coworking in downtown Boulder, among a co-op of builders. Day passes, or membership from ${formatCents(MEMBERSHIP_FROM_CENTS)} a month; Techne Tuesdays are open to everyone.`;

export const metadata: Metadata = {
  title: "RegenHub Boulder — coworking in downtown Boulder",
  description: `${SHARE_LINE} Your first day is free.`,
  keywords: ["coworking", "Boulder", "downtown Boulder", "day pass", "cooperative", "Techne Tuesdays", "community", "events"],
  openGraph: {
    title: "RegenHub Boulder",
    description: SHARE_LINE,
    url: "https://regenhub.xyz",
    siteName: "RegenHub Boulder",
    type: "website",
    locale: "en_US",
    images: OG_IMAGES,
  },
  twitter: {
    card: "summary_large_image",
    title: "RegenHub Boulder",
    description: SHARE_LINE,
    images: OG_IMAGES,
  },
};

export default async function Home() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  // Who is looking picks the hero's main button (T-538): a free day, "Join the hub", or the portal.
  let visitor: HomeVisitor = { kind: "guest" };
  if (user) {
    const { data: member } = await supabase
      .from("members")
      .select("id, name, member_type, disabled")
      .eq("supabase_user_id", user.id)
      .maybeSingle();
    let inStanding = false;
    if (member) {
      // Filter by member_id: an admin's RLS reads every subscription.
      const { data: subs } = await supabase
        .from("subscriptions")
        .select("status, monthly_cents")
        .eq("member_id", member.id)
        .in("status", PAYING_STATUSES);
      inStanding = isMemberInStanding(member, subs ?? []);
    }
    visitor = inStanding && member ? { kind: "member", name: member.name } : { kind: "signed-in", name: member?.name ?? null };
  }

  return <RegenHubLanding visitor={visitor} />;
}
