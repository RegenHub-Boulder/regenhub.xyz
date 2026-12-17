import Link from "next/link";
import { MEMBERSHIP_FROM_CENTS, formatCents } from "@/lib/plans";

const MEMBERSHIP_FROM = formatCents(MEMBERSHIP_FROM_CENTS);

/**
 * Compact footer bridge on event detail and series pages inviting visitors to try a free day or join RegenHub.
 */
export function EventJoinBridge() {
  return (
    <aside
      className="glass-panel-subtle p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 text-sm"
      data-testid="event-join-bridge"
    >
      <p className="text-muted">
        <span className="font-medium text-foreground">New to RegenHub?</span>{" "}
        Try a free coworking day or join from {MEMBERSHIP_FROM}/mo.
      </p>
      <div className="flex flex-wrap items-center gap-4 shrink-0">
        <Link href="/freeday" className="text-sage font-medium hover:underline">
          Try a free day →
        </Link>
        <Link href="/membership" className="text-muted hover:text-foreground underline">
          Membership
        </Link>
      </div>
    </aside>
  );
}
