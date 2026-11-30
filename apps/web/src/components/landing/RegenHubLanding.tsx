import Link from "next/link";
import { Suspense } from "react";
import { MemberDirectory } from "@/components/landing/MemberDirectory";
import HeroInterestForm from "@/components/landing/HeroInterestForm";
import CommunityGallery from "@/components/landing/CommunityGallery";
import HomeNights from "@/components/landing/HomeNights";
import HomeHero, { type HomeVisitor } from "@/components/landing/HomeHero";
import HomeWorkHere from "@/components/landing/HomeWorkHere";
import { PublicHeader } from "@/components/layout/PublicHeader";
import { PublicFooter } from "@/components/layout/PublicFooter";
import { MEMBERSHIP_FROM_CENTS, formatCents } from "@/lib/plans";
import HomeMembership from "@/components/landing/HomeMembership";


/** The book's section opening: a short centred rule, then an italic heading and its line. */
function Section({ title, line, children, label }: { title?: string; line?: string; children: React.ReactNode; label?: string }) {
  return (
    <section className="px-6 py-10" aria-label={label}>
      <div className="mx-auto max-w-[40rem]">
        <hr className="mx-auto mb-10 w-12 border-ink/40" />
        {title && (
          <div className="text-center mb-8">
            <h2 className="text-[1.6rem] leading-tight mb-2 text-forest">{title}</h2>
            {line && <p className="text-[1.05rem] text-muted">{line}</p>}
          </div>
        )}
        {children}
      </div>
    </section>
  );
}

/**
 * The home page (T-482, T-538 "lead with coworking"): coworking first (the hero and its button, picked by who is
 * looking), the next nights, what a day at the space is ("Work here"), membership as one ladder from the cheapest
 * plan to a desk of your own with the free day and day pass in one line under it, the members, photos and staying in
 * touch (the footer has the address, email and Telegram). Every price comes from lib/plans.ts, as on /membership.
 */
export default function RegenHubLanding({ visitor = { kind: "guest" } }: { visitor?: HomeVisitor }) {
  const from = formatCents(MEMBERSHIP_FROM_CENTS);
  return (
    <div className="min-h-screen overflow-x-hidden">
      <PublicHeader />

      <HomeHero visitor={visitor} />

      {/* The next nights, from the same calendar /events reads */}
      <Section title="Coming up">
        <Suspense
          fallback={
            <p className="text-center">
              <Link href="/events" className="text-sage hover:underline">See the nights on the events page →</Link>
            </p>
          }
        >
          <HomeNights />
        </Suspense>
      </Section>

      {/* Work here: what a day at the space is */}
      <Section title="Work here">
        <HomeWorkHere />
      </Section>

      {/* Membership: the main offer */}
      <Section
        title={`Membership, from ${from} a month`}
        line="Membership gets you into the rooms where members show their work and help each other with it."
      >
        <HomeMembership />
      </Section>

      {/* Members */}
      <Section title="Members" line="Some of the people who work here.">
        <MemberDirectory />
      </Section>

      {/* Photos */}
      <CommunityGallery />

      {/* Stay in touch, for anyone without a member row (as before T-538) */}
      {(visitor.kind === "guest" || (visitor.kind === "signed-in" && !visitor.hasMember)) && (
        <Section title="Stay in touch" line="Leave your email and we'll write when there's something on.">
          <HeroInterestForm />
        </Section>
      )}

      <PublicFooter />
    </div>
  );
}
