import Link from "next/link";
import { Button } from "@/components/ui/button";
import { BrushEnso } from "@/components/landing/BrushEnso";

/**
 * Who is looking at the home page, for its main button (T-538). `guest`: not signed in. `signed-in`: signed in but
 * not a member in standing (lib/memberStanding.ts), so a free day or an application, not a door. `member`: a member
 * in standing.
 */
export type HomeVisitor =
  | { kind: "guest" }
  | { kind: "signed-in"; name: string | null }
  | { kind: "member"; name: string };

/**
 * The strongest button leads to joining (Kevin, 11-25 family meeting): a free day for a stranger, "Join the hub" for
 * someone signed in who isn't a member yet, the portal for a member. The schedule is the quieter second button.
 */
export function heroPrimary(v: HomeVisitor): { label: string; href: string } {
  if (v.kind === "member") return { label: "Open your portal", href: "/portal" };
  if (v.kind === "signed-in") return { label: "Join the hub", href: "/membership" };
  return { label: "Try a free day", href: "/freeday" };
}

/** The home page's first screen (T-538): coworking first, the co-op and the nights around it. */
export default function HomeHero({ visitor }: { visitor: HomeVisitor }) {
  const primary = heroPrimary(visitor);
  const first = visitor.kind === "guest" ? null : visitor.name?.split(" ")[0] || null;
  return (
    <section className="px-6 pt-8 pb-2 md:pt-12">
      <div className="max-w-[40rem] mx-auto text-center">
        {/* The ensō draws; the title and its line settle in once. The actions are there at once. */}
        <BrushEnso />
        <h1 className="arrive text-[clamp(1.75rem,4.6vw,2.4rem)] italic leading-tight mb-3 text-foreground [--arrive-at:250ms]">
          Coworking in downtown Boulder
        </h1>
        <p className="arrive text-[1.05rem] text-muted mb-8 max-w-lg mx-auto [--arrive-at:370ms] [--arrive-rise:4px]">
          Come work for a day or every day, among a co-op of builders. Weekdays 8 to 6; the nights are where we meet.
          Your first day is free.
        </p>
        <div className="flex flex-col sm:flex-row gap-4 justify-center">
          <Link href={primary.href} data-testid="home-primary-cta">
            <Button className="btn-primary-glass px-8 py-3 text-lg w-full sm:w-auto">{primary.label}</Button>
          </Link>
          <Link href="/events">
            <Button className="btn-glass px-8 py-3 text-lg w-full sm:w-auto">See what&apos;s on</Button>
          </Link>
        </div>
        {visitor.kind === "signed-in" && (
          <p className="mt-6 text-sm text-muted">
            {first ? <>You&apos;re signed in, {first}. </> : <>You&apos;re signed in. </>}
            <Link href="/portal" className="text-sage hover:underline">
              Open your portal →
            </Link>
          </p>
        )}
        {visitor.kind === "member" && first && <p className="mt-6 text-sm text-muted">You&apos;re in, {first}.</p>}
      </div>
    </section>
  );
}
