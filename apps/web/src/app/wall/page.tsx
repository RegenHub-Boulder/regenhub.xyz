import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { createServiceClient } from "@/lib/supabase/admin";
import { readPresence, toPublic } from "@/lib/presence";
import { wallAccess } from "@/lib/wallAccess";
import { fetchNextNights } from "@/lib/seriesEvents";
import { siteUrl } from "@/lib/metadata";
import { HubWall } from "@/components/presence/HubWall";
import { WallRefresh } from "@/components/presence/WallRefresh";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Who's in the hub — RegenHub",
  robots: { index: false, follow: false },
  // The screen's URL carries its token: never send it on as a referrer.
  referrer: "no-referrer",
};

/**
 * /wall (T-663): the screen in the hub. Only for a hub member signed in, or the screen itself with
 * `?k=<HUB_WALL_TOKEN>` (lib/wallAccess.ts). Re-reads once a minute.
 */
export default async function WallPage({ searchParams }: { searchParams: Promise<{ k?: string | string[] }> }) {
  const { k } = await searchParams;
  const access = await wallAccess(typeof k === "string" ? k : undefined);
  if (access === "login") redirect("/auth/login?next=/wall");
  if (access === "denied") notFound();

  const now = new Date();
  const [presence, nights] = await Promise.all([
    readPresence(createServiceClient(), now),
    fetchNextNights(now).catch(() => null),
  ]);
  return (
    <>
      <HubWall
        now={now}
        people={presence.available ? presence.people.map(toPublic) : null}
        nights={nights}
        freeDayUrl={new URL("/freeday", siteUrl()).toString()}
        isMemberView={access === "member"}
      />
      <WallRefresh />
    </>
  );
}
