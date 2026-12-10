import { redirect } from "next/navigation";
import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { markerFor } from "@/lib/memberMarksData";
import { ShiftsNotReady, ownMemberId, readMemberBoard } from "@/lib/stewardShiftsData";
import { CHECKIN_NOTE_MAX, COMMIT_NOTE_MAX, monthWords } from "@/lib/stewardShifts";
import { ShiftBoard } from "@/components/steward-shifts/ShiftBoard";
import { currentViewAs } from "@/lib/viewAsServer";
import { NotInPreview } from "@/components/portal/ViewAsBar";

export const metadata = { title: "Steward shifts — RegenHub" };
export const dynamic = "force-dynamic";

/**
 * Steward Shifts (T-664): the hub's recurring jobs, each worth a monthly membership credit. Members in standing and
 * co-op members ask to hold one each month, step down, and check in once a month. Names only, never an address.
 */
export default async function StewardShiftsPage() {
  // An admin's portal preview (lib/viewAs.ts) shows only the member home.
  if (await currentViewAs()) return <NotInPreview />;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/auth/login");
  const admin = createServiceClient();

  const heading = (
    <header className="space-y-2">
      <h1 className="text-3xl font-bold text-forest">Steward shifts</h1>
      <p className="text-sm text-muted">
        The jobs that keep the hub running. Hold one each month and it comes off your membership. Ask for a shift, an
        admin confirms it, and you check in once a month with what you did.
      </p>
    </header>
  );

  // A member in standing (or co-op) uses the board; one who has lapsed sees only their own shifts (check in, step down).
  let memberId: number | null = null;
  let lapsed = false;
  try {
    memberId = (await markerFor(admin, user.id))?.id ?? null;
    if (!memberId) {
      memberId = await ownMemberId(admin, user.id);
      lapsed = true;
    }
  } catch (err) {
    console.error("[steward shifts] member read failed:", err);
    return <p className="text-sm text-danger">Couldn&apos;t read the shifts just now. Reload in a minute.</p>;
  }
  let board: Awaited<ReturnType<typeof readMemberBoard>> | null = null;
  let notReady = false;
  try {
    if (memberId) board = await readMemberBoard(admin, memberId);
  } catch (err) {
    if (err instanceof ShiftsNotReady) notReady = true;
    else console.error("[steward shifts] read failed:", err);
  }
  const own = (board?.shifts ?? []).filter((s) => s.mine);
  const membersOnly = (
    <div className="max-w-xl space-y-3" data-testid="shifts-members-only">
      {heading}
      <p className="text-sm text-muted">Shifts open once you&apos;re a member.</p>
      <Link href="/membership" className="text-sm text-sage underline">See membership</Link>
    </div>
  );
  if (!memberId) return membersOnly;
  if (notReady) return <div className="max-w-3xl space-y-6">{heading}<p className="text-sm text-muted">Shifts start soon.</p></div>;
  if (!board) {
    return (
      <div className="max-w-3xl space-y-6">
        {heading}
        <p className="text-sm text-danger">Couldn&apos;t read the shifts just now. Reload in a minute.</p>
      </div>
    );
  }
  if (lapsed && own.length === 0) return membersOnly;

  return (
    <div className="max-w-3xl space-y-6">
      {heading}
      {lapsed && (
        <p className="text-sm text-warn">
          Your membership has lapsed, so your shifts earn no credit from this month. You can still check in for the
          months you held them and step down here, or rejoin to keep them.
        </p>
      )}
      <ShiftBoard
        shifts={lapsed ? own : board.shifts}
        lapsed={lapsed}
        monthLabel={monthWords(board.month)}
        lastMonth={board.lastMonth}
        lastMonthLabel={monthWords(board.lastMonth)}
        commitNoteMax={COMMIT_NOTE_MAX}
        checkinNoteMax={CHECKIN_NOTE_MAX}
      />
    </div>
  );
}
