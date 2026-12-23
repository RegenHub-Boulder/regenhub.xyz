import Link from "next/link";
import { ArrowRight, CalendarClock, ClipboardList, UserPlus, Users } from "lucide-react";

const COOP_LINKS = [
  { href: "/admin", label: "Co-op Today", icon: ClipboardList },
  { href: "/admin/people?tab=outreach", label: "Warm Leads", icon: Users },
  { href: "/portal/referrals", label: "Referrals", icon: UserPlus },
  { href: "/portal/steward-shifts", label: "Steward Shifts", icon: CalendarClock },
] as const;

/**
 * "Co-op this week" action strip on /portal for co-op members and admins: one tap to Today,
 * Warm Leads, Referrals, and Steward Shifts on desktop and mobile without opening a nav drawer.
 */
export function CoopActionStrip() {
  return (
    <section
      aria-labelledby="coop-this-week"
      className="glass-panel p-5 space-y-3"
      data-testid="coop-action-strip"
    >
      <div className="flex items-baseline justify-between gap-3">
        <h2 id="coop-this-week" className="text-sm font-semibold text-forest">
          Co-op this week
        </h2>
        <span className="text-xs text-muted">Member-owners</span>
      </div>
      <nav aria-label="Co-op actions" className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {COOP_LINKS.map(({ href, label, icon: Icon }) => (
          <Link
            key={href}
            href={href}
            className="border border-rule bg-tint rounded-lg px-3 py-2.5 flex items-center justify-between gap-1.5 text-sm text-foreground hover:text-sage transition-colors"
          >
            <span className="flex items-center gap-2 min-w-0">
              <Icon className="w-4 h-4 text-sage shrink-0" />
              <span className="leading-snug">{label}</span>
            </span>
            <ArrowRight className="hidden sm:block w-3.5 h-3.5 text-muted shrink-0" />
          </Link>
        ))}
      </nav>
    </section>
  );
}
