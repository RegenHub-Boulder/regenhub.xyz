import { redirect } from "next/navigation";
import { requireAdminMember } from "@/lib/admin";
import { createServiceClient } from "@/lib/supabase/admin";
import { ShiftsNotReady, readAdminBoard } from "@/lib/stewardShiftsData";
import { isPeriodMonth, monthWords, periodMonth } from "@/lib/stewardShifts";
import { AdminShiftBoard } from "@/components/steward-shifts/AdminShiftBoard";

export const metadata = { title: "Steward shifts — RegenHub Admin" };
export const dynamic = "force-dynamic";

/**
 * Steward Shifts for admins (T-664): the shifts (make, edit, archive), who asked and who holds each (confirm, end),
 * the month's check-ins (verify) and the month's credits per member, with a CSV. Site admins only ((staff)/layout.tsx).
 * Credits are accounting only: apply them by hand.
 */
export default async function AdminStewardShiftsPage({ searchParams }: { searchParams: Promise<{ month?: string }> }) {
  // Checked here too: a layout can be skipped on a partial render, and the reads below use the service role.
  if (!await requireAdminMember()) redirect("/portal");
  const asked = (await searchParams).month;
  const month = isPeriodMonth(asked) ? asked : periodMonth();
  let board: Awaited<ReturnType<typeof readAdminBoard>> | null = null;
  let notReady = false;
  try {
    board = await readAdminBoard(createServiceClient(), month);
  } catch (err) {
    if (err instanceof ShiftsNotReady) notReady = true;
    else console.error("[steward shifts] admin page read failed:", err);
  }

  return (
    <div className="max-w-4xl space-y-6">
      <header>
        <h1 className="text-3xl font-bold text-forest">Steward shifts</h1>
        <p className="text-muted mt-1 text-sm">
          The hub&apos;s recurring jobs and the monthly credit each one earns. Members ask from their portal; you confirm,
          verify their monthly check-in, and apply the month&apos;s credits by hand (nothing here changes a bill).
        </p>
      </header>
      {notReady ? (
        <p className="text-sm text-warn">Steward shifts start once migration 081 runs.</p>
      ) : !board ? (
        <p className="text-sm text-danger">Couldn&apos;t read the shifts just now. Reload in a minute.</p>
      ) : (
        <AdminShiftBoard board={board} monthLabel={monthWords(month)} thisMonth={periodMonth()} />
      )}
    </div>
  );
}
