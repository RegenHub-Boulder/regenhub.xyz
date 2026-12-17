import { redirect } from "next/navigation";
import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { markerFor } from "@/lib/memberMarksData";
import { ReferralsNotReady, readReferralHub, siteBase } from "@/lib/referralsData";
import {
  CREDIT_MONTHS, CREDIT_RATE_BPS, CREDIT_STATE_LABEL, DRI_STEPS, REFERRAL_STATUS_LABEL, WARM_GOAL, formatCredit,
} from "@/lib/referrals";
import { ReferralLinks } from "@/components/referrals/ReferralLinks";
import { ReferralQr } from "@/components/referrals/ReferralQr";
import { DriChecklist } from "@/components/referrals/DriChecklist";
import { WarmInvites } from "@/components/referrals/WarmInvites";
import { Leaderboard } from "@/components/referrals/Leaderboard";
import { currentViewAs } from "@/lib/viewAsServer";
import { NotInPreview } from "@/components/portal/ViewAsBar";

export const metadata = { title: "Referrals — RegenHub" };
export const dynamic = "force-dynamic";

const day = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Denver" });

/**
 * Referrals (T-662, migration 079): the member's own link and QR code, the people they brought with the five DRI
 * steps, their private warm-invite list, and the coopetition board (counts only). Members in standing and co-op
 * members, as on "Who we'd like here".
 */
export default async function ReferralsPage() {
  if (await currentViewAs()) return <NotInPreview />;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/auth/login");
  const admin = createServiceClient();
  let marker: Awaited<ReturnType<typeof markerFor>> = null;
  try {
    marker = await markerFor(admin, user.id);
  } catch (err) {
    console.error("[referrals] member read failed:", err);
    return <p className="text-sm text-danger">Couldn&apos;t read your membership just now. Reload in a minute.</p>;
  }
  if (!marker) {
    return (
      <div className="max-w-xl space-y-3" data-testid="referrals-members-only">
        <h1 className="text-3xl font-bold text-forest">Referrals</h1>
        <p className="text-sm text-muted">Members bring in the people they&apos;d like here. This page opens once you&apos;re a member.</p>
        <Link href="/membership" className="text-sm text-sage underline">See membership</Link>
      </div>
    );
  }

  let hub: Awaited<ReturnType<typeof readReferralHub>> | null = null;
  let problem = "Couldn't read referrals just now. Reload in a minute.";
  try {
    hub = await readReferralHub(admin, marker);
  } catch (err) {
    if (err instanceof ReferralsNotReady) problem = err.message;
    else console.error("[referrals] read failed:", err);
  }
  if (!hub) {
    return (
      <div className="max-w-3xl space-y-3">
        <h1 className="text-3xl font-bold text-forest">Referrals</h1>
        <p className="text-sm text-danger">{problem}</p>
      </div>
    );
  }

  const base = siteBase();
  const freeDayUrl = `${base}/r/${hub.code}`;
  const joinUrl = `${base}/r/${hub.code}?to=/membership`;
  const percent = CREDIT_RATE_BPS / 100;

  return (
    <div className="max-w-3xl space-y-10">
      <header className="space-y-2">
        <h1 className="text-3xl font-bold text-forest">Referrals</h1>
        <p className="text-sm text-muted">
          Share your link with people you&apos;d like here. Whoever comes in through it is yours to welcome: you&apos;re
          their guide for the first weeks. While they&apos;re a paying member you earn a credit of {percent}% of their
          monthly membership for {CREDIT_MONTHS} months. One level only: their own referrals are theirs.
        </p>
      </header>

      <section aria-labelledby="your-link" className="space-y-3">
        <h2 id="your-link" className="text-sm font-semibold">Your link</h2>
        <div className="flex flex-wrap items-start gap-6">
          <div className="flex-1 min-w-64"><ReferralLinks freeDayUrl={freeDayUrl} joinUrl={joinUrl} /></div>
          <ReferralQr value={freeDayUrl} label={`QR code for ${freeDayUrl}`} />
        </div>
      </section>

      <section aria-labelledby="your-people" className="space-y-3" data-testid="my-referrals">
        <h2 id="your-people" className="text-sm font-semibold">People you brought ({hub.mine.length})</h2>
        {hub.mine.length === 0 ? (
          <div className="space-y-3">
            <p className="text-sm text-muted">
              Nobody yet. When someone asks for a free day or applies through your link, they show here with a 5-step welcome checklist to track as their guide:
            </p>
            <ol className="flex flex-wrap gap-x-4 gap-y-1.5 text-sm text-muted" data-testid="dri-preview">
              {DRI_STEPS.map((s, i) => (
                <li key={s.key}>
                  <span className="text-foreground font-medium">{i + 1}.</span> {s.label}
                </li>
              ))}
            </ol>
          </div>
        ) : (
          <ul className="divide-y divide-rule border-y border-rule">
            {hub.mine.map((r) => (
              <li key={r.id} className="py-3 space-y-1.5">
                <div className="flex flex-wrap items-baseline gap-x-3 text-sm">
                  <span className="font-medium">{r.name}</span>
                  <span className="text-muted">{REFERRAL_STATUS_LABEL[r.status]} · since {day(r.attributedAt)}</span>
                  <span className="ml-auto text-muted">
                    {r.credit.state === "earning"
                      ? `${formatCredit(r.credit.monthlyCents)}/mo, ${r.credit.monthsCredited} of ${r.credit.months} months credited`
                      : CREDIT_STATE_LABEL[r.credit.state]}
                  </span>
                </div>
                <DriChecklist id={r.id} done={r.dri} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="warm" className="space-y-3">
        <h2 id="warm" className="text-sm font-semibold">My {WARM_GOAL} warm invites</h2>
        <p className="text-xs text-muted">Only you see this list.</p>
        <WarmInvites invites={hub.invites} />
      </section>

      <section aria-labelledby="board" className="space-y-3">
        <h2 id="board" className="text-sm font-semibold">Leaderboard</h2>
        <p className="text-xs text-muted">Members ranked by the members they brought, then by who came in. Names only, never who.</p>
        <Leaderboard rows={hub.board} />
      </section>
    </div>
  );
}
