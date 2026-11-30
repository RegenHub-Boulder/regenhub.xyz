import Link from "next/link";
import { HUB_ADDRESS } from "@/components/layout/publicNav";
import { DAY_PASS_PUBLIC_CENTS, MEMBERSHIP_FROM_CENTS, MEMBERSHIP_LADDER, formatCents } from "@/lib/plans";

/**
 * "Work here" (T-538): what a day at the space is, high on the home page. Hours and what's in the room are the
 * portal's Hub Essentials words (components/portal/HubEssentials.tsx), the plans one line from lib/plans.ts.
 */
export default function HomeWorkHere() {
  const top = formatCents(Math.max(...MEMBERSHIP_LADDER.map((p) => p.defaultMonthlyCents)));
  const rows: { label: string; body: React.ReactNode }[] = [
    { label: "Where", body: <>{HUB_ADDRESS}, up the stairs from the lobby.</> },
    {
      label: "Hours",
      body: (
        <>
          Weekdays 8 AM to 6 PM on a free day, a day pass or a day plan. Members on the every-day plans come and go 24/7
          with their own door code.
        </>
      ),
    },
    {
      label: "In the space",
      body: (
        <>
          Fiber internet, standing desks, a kitchen with coffee and tea, meeting rooms and three sound-proof phone
          booths.
        </>
      ),
    },
    {
      label: "Plans",
      body: (
        <>
          Your first day is free, then a day pass is {formatCents(DAY_PASS_PUBLIC_CENTS)}. Membership runs from{" "}
          {formatCents(MEMBERSHIP_FROM_CENTS)} to {top} a month.{" "}
          <Link href="/membership" className="text-sage hover:underline whitespace-nowrap">
            See the plans →
          </Link>
        </>
      ),
    },
  ];
  return (
    <dl className="border-b border-rule" data-testid="home-work-here">
      {rows.map((r) => (
        <div key={r.label} className="border-t border-rule py-3 grid grid-cols-[7.5rem_1fr] sm:grid-cols-[8.5rem_1fr] items-baseline gap-x-4">
          <dt className="text-muted">{r.label}</dt>
          <dd>{r.body}</dd>
        </div>
      ))}
    </dl>
  );
}
