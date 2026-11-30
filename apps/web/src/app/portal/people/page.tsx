import { redirect } from "next/navigation";
import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { NOTE_MAX } from "@/lib/memberMarks";
import { markerFor, readPeopleBoard } from "@/lib/memberMarksData";
import { PeopleBoard } from "@/components/portal/PeopleBoard";
import { currentViewAs } from "@/lib/viewAsServer";
import { NotInPreview } from "@/components/portal/ViewAsBar";

export const metadata = { title: "Who we'd like here — RegenHub" };
export const dynamic = "force-dynamic";

/**
 * "I'd like them here" (T-538): members in standing and co-op members see who's shown interest but isn't a member,
 * and mark the people they'd like at the hub. Names, how they found us and what they work on; never an address.
 */
export default async function PeoplePage() {
  // An admin's portal preview (lib/viewAs.ts) shows only the member home.
  if (await currentViewAs()) return <NotInPreview />;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/auth/login");
  const admin = createServiceClient();
  let marker: Awaited<ReturnType<typeof markerFor>> = null;
  try {
    marker = await markerFor(admin, user.id);
  } catch (err) {
    console.error("[people] member read failed:", err);
    return <p className="text-sm text-danger">Couldn&apos;t read the list just now. Reload in a minute.</p>;
  }

  if (!marker) {
    return (
      <div className="max-w-xl space-y-3" data-testid="people-members-only">
        <h1 className="text-3xl font-bold text-forest">Who we&apos;d like here</h1>
        <p className="text-sm text-muted">
          This page is for members: they mark the people they&apos;d like to see join. It opens once you&apos;re a member.
        </p>
        <Link href="/membership" className="text-sm text-sage underline">See membership</Link>
      </div>
    );
  }

  let board: Awaited<ReturnType<typeof readPeopleBoard>> | null = null;
  try {
    board = await readPeopleBoard(admin, marker);
  } catch (err) {
    console.error("[people] read failed:", err);
  }

  return (
    <div className="max-w-3xl space-y-6">
      <header className="space-y-2">
        <h1 className="text-3xl font-bold text-forest">Who we&apos;d like here</h1>
        <p className="text-sm text-muted">
          People who&apos;ve had a free day, come to a night or joined the list, and aren&apos;t members. Mark the ones
          you&apos;d like at the hub. Other members see your name and note. When {board?.threshold ?? 2} of us mark
          someone, the members&apos; chat hears about it so one of us reaches out.
        </p>
      </header>
      {!board ? (
        <p className="text-sm text-danger">Couldn&apos;t read the list just now. Reload in a minute.</p>
      ) : (
        <>
          {board.rsvpsUnread && (
            <p className="text-sm text-warn">Techne didn&apos;t answer, so recent RSVPs may be missing.</p>
          )}
          <PeopleBoard people={board.people} threshold={board.threshold} noteMax={NOTE_MAX} />
        </>
      )}
    </div>
  );
}
