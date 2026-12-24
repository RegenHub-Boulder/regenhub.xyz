"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Image from "next/image";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ANSWER_MAX, EMAIL_MAX, NAME_MAX, SHORT_ANSWER_MAX } from "@/lib/publicForm";
import { Label } from "@/components/ui/label";
import { Card, CardContent } from "@/components/ui/card";
import {
  Loader2,
  CheckCircle,
  ArrowLeft,
  Zap,
  Users,
  Wifi,
  Coffee,
  MapPin,
  ArrowRight,
  Clock,
  UserCheck,
  Ticket,
  Key,
} from "lucide-react";
import HubEssentials from "@/components/portal/HubEssentials";
import FirstVisitGuide, { type FirstVisitInfo } from "@/components/freeday/FirstVisitGuide";
import { BRING_LINE } from "@regenhub/shared/firstVisitWords";
import regenHubFull from "@/assets/regenhub-full.svg";
import { DAY_PASS_MEMBER_CENTS, DAY_PASS_PUBLIC_CENTS, MEMBERSHIP_FROM_CENTS, formatCents } from "@/lib/plans";
import { FREE_DAY_LAPSE_DAYS } from "@regenhub/shared/prices";

const DAY_PASS = formatCents(DAY_PASS_PUBLIC_CENTS);
const DAY_PASS_MEMBER = formatCents(DAY_PASS_MEMBER_CENTS);
const MEMBERSHIP_FROM = formatCents(MEMBERSHIP_FROM_CENTS);

export type FreeDayClaim = {
  id: number;
  email: string;
  name: string;
  /** Legacy — older claims have a chosen date. New claims store null and activate any weekday. */
  claimed_date: string | null;
  day_code_id: number | null;
  status: "pending" | "reserved" | "activated" | "expired" | "cancelled";
};

type Props = {
  /** Set when user is authenticated but has no claim yet */
  authenticatedEmail?: string;
  /** Existing claim data */
  claim?: FreeDayClaim;
  /** Code from an already-activated claim */
  existingCode?: { code: string; expires_at: string | null };
  /** An old ?ref= invite of an active co-op member: pre-approved, questions hidden. */
  inviter?: { name: string; invite_code?: string };
  /** First name of whoever sent the /r/<code> link: shown only; the request still waits for review. */
  referredBy?: string;
  /** Their last free day was approved but never used, and lapsed: the form asks again. */
  lapsed?: boolean;
  /** An approved claim: who's usually in, the days they can say they're coming, the day they said. */
  firstVisit?: FirstVisitInfo;
};

function formatDate(dateStr: string): string {
  return new Date(dateStr + "T12:00:00").toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
  });
}

function formatTime(isoStr: string): string {
  return new Date(isoStr).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

export default function FreeDayForm({
  authenticatedEmail,
  claim,
  existingCode,
  inviter,
  referredBy,
  lapsed,
  firstVisit,
}: Props) {
  const router = useRouter();

  // Form state — no date input anymore; claim now, visit any weekday
  const [name, setName] = useState("");
  const [email, setEmail] = useState(authenticatedEmail ?? "");
  const [about, setAbout] = useState("");
  const [whyJoin, setWhyJoin] = useState("");
  const [knowAtHub, setKnowAtHub] = useState("");
  const [telegram, setTelegram] = useState("");

  // UI state
  const [loading, setLoading] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [submittedStatus, setSubmittedStatus] = useState<string | null>(null);
  const [activating, setActivating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [alreadyMember, setAlreadyMember] = useState(false);

  // Activation result
  const [doorCode, setDoorCode] = useState<string | null>(
    existingCode?.code ?? null
  );
  const [expiresAt, setExpiresAt] = useState<string | null>(
    existingCode?.expires_at ?? null
  );
  const [lockStatus, setLockStatus] = useState<string | null>(null);

  const isInvited = !!inviter;

  // ── Handlers ────────────────────────────────────────────────

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);

    try {
      const res = await fetch("/api/freeday", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          email: authenticatedEmail ?? email,
          invite_code: inviter?.invite_code || undefined,
          invited: isInvited || undefined,
          about: about.trim() || undefined,
          why_join: whyJoin.trim() || undefined,
          know_at_hub: knowAtHub.trim() || undefined,
          telegram: telegram.trim() || undefined,
        }),
      });
      const json = await res.json();
      setAlreadyMember(!!json.already_member);
      if (!res.ok) throw new Error(json.error ?? "Failed to submit");

      if (json.authenticated) {
        router.refresh();
      } else {
        setSubmitted(true);
        setSubmittedStatus(json.status ?? null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setLoading(false);
    }
  }

  async function handleActivate() {
    setActivating(true);
    setError(null);

    try {
      const res = await fetch("/api/freeday/activate", { method: "POST" });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "Activation failed");

      setDoorCode(json.code);
      setExpiresAt(json.expires_at);
      setLockStatus(json.lock_status ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setActivating(false);
    }
  }

  // ── Render: Email sent ──────────────────────────────────────

  if (submitted) {
    const isPending = submittedStatus === "pending";
    return (
      <div className="min-h-[60vh] flex items-center justify-center px-6">
        <Card className="glass-panel-strong max-w-md w-full">
          <CardContent className="p-10 text-center">
            {isPending ? (
              <Clock className="w-12 h-12 text-sage mx-auto mb-4" />
            ) : (
              <CheckCircle className="w-12 h-12 text-sage mx-auto mb-4" />
            )}
            <h1 className="text-2xl font-bold text-forest mb-3">
              {isPending ? "Got it" : "Check your email"}
            </h1>
            <p className="text-muted mb-2">
              We&apos;ve sent a sign-in link to{" "}
              <strong className="text-foreground">{email}</strong>.
            </p>
            <p className="text-sm text-muted mb-8">
              {isPending
                ? "A member will look at it within a day, and we'll email you. The link in that email shows where it stands."
                : "Click the link to confirm your email and get your free day pass code."}
            </p>
            <Link href="/">
              <Button variant="ghost" className="btn-glass gap-2">
                <ArrowLeft className="w-4 h-4" />
                Back to homepage
              </Button>
            </Link>
          </CardContent>
        </Card>
      </div>
    );
  }

  // ── Render: Pending approval ────────────────────────────────

  if (claim?.status === "pending") {
    return (
      <div className="min-h-[60vh] flex items-center justify-center px-6">
        <Card className="glass-panel-strong max-w-md w-full">
          <CardContent className="p-10 text-center">
            <Clock className="w-12 h-12 text-sage mx-auto mb-4" />
<h1 className="text-2xl font-bold text-forest mb-3">
              Waiting for a member
            </h1>
            <p className="text-muted mb-2">
              Your free day is waiting for a member to approve it.
              {claim.claimed_date && (
                <> Originally requested for <strong className="text-foreground">{formatDate(claim.claimed_date)}</strong>.</>
              )}
            </p>
            <p className="text-sm text-muted mb-6">
              We answer within a day. Check back here or watch your email.
            </p>
            <div className="glass-panel-subtle p-4 rounded-lg text-left space-y-2">
              <div className="flex items-center gap-2 text-sm text-muted">
                <MapPin className="w-4 h-4 text-sage" />
                1515 Walnut St, Suite 200, Boulder
              </div>
              <div className="flex items-center gap-2 text-sm text-muted">
                <Coffee className="w-4 h-4 text-sage" />
                Hours: 8 AM – 6 PM
              </div>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  // ── Render: Used (the code from that day has run out) ───────

  if (claim?.status === "activated" && !doorCode) {
    return (
      <div className="px-6 py-12">
        <div className="max-w-2xl mx-auto space-y-8">
          <div className="text-center">
            <Link href="/">
              <Image
                src={regenHubFull}
                alt="RegenHub"
                height={80}
                className="h-20 w-auto mx-auto mb-6 hover:opacity-80 transition-opacity"
              />
            </Link>
            <h1 className="text-3xl md:text-4xl font-bold text-forest mb-2">
              Hope You Enjoyed Your Day!
            </h1>
            <p className="text-muted">
              You&apos;ve had your free day. Here&apos;s how to come back.
            </p>
          </div>

          <div className="grid sm:grid-cols-2 gap-4">
            <Card className="glass-panel hover-lift">
              <CardContent className="p-6">
                <Ticket className="w-8 h-8 text-gold mb-3" />
                <h3 className="font-semibold mb-1">Day Passes</h3>
                <p className="text-2xl font-bold text-gold mb-2">{DAY_PASS}/day</p>
                <p className="text-sm text-muted mb-4">
                  Come back anytime with a day pass. {DAY_PASS_MEMBER} for members. No commitment, just buy a pass and get a door code.
                </p>
                <Link href="/portal/passes">
                  <Button className="btn-primary-glass w-full gap-2">
                    Get a Day Pass
                    <ArrowRight className="w-4 h-4" />
                  </Button>
                </Link>
              </CardContent>
            </Card>

            <Card className="glass-panel hover-lift">
              <CardContent className="p-6">
                <Key className="w-8 h-8 text-sage mb-3" />
                <h3 className="font-semibold mb-1">Become a Member</h3>
                <p className="text-2xl font-bold text-gold mb-2">From {MEMBERSHIP_FROM}/mo</p>
                <p className="text-sm text-muted mb-4">
                  Monthly day passes that accumulate, member rate on extras, members-only events. Desk membership too if you want a permanent code.
                </p>
                <Link href="/membership">
                  <Button className="btn-glass w-full gap-2">
                    See tiers
                    <ArrowRight className="w-4 h-4" />
                  </Button>
                </Link>
              </CardContent>
            </Card>
          </div>

          <div className="text-center">
            <Link href="/portal" className="text-sm text-muted hover:text-sage transition-colors underline">
              Go to your portal
            </Link>
          </div>
        </div>
      </div>
    );
  }

  // ── Render: Activated — show door code ──────────────────────

  if (doorCode) {
    return (
      <div className="px-6 py-12">
        <div className="max-w-2xl mx-auto space-y-8">
          <div className="text-center">
            <Link href="/">
              <Image
                src={regenHubFull}
                alt="RegenHub"
                height={80}
                className="h-20 w-auto mx-auto mb-6 hover:opacity-80 transition-opacity"
              />
            </Link>
            <h1 className="text-3xl md:text-4xl font-bold text-forest mb-2">
              You&apos;re All Set!
            </h1>
            <p className="text-muted">
              Your free day at RegenHub is ready. Here&apos;s your door code.
            </p>
          </div>

          <Card className="glass-panel-strong">
            <CardContent className="p-8 text-center">
              <p className="text-sm text-muted mb-2">
                Your Door Code
              </p>
              <p className="text-5xl md:text-6xl font-serif font-normal text-foreground lining-nums tabular-nums tracking-[0.14em] mb-4">
                {doorCode}
              </p>
              {expiresAt && (
                <p className="text-sm text-muted">
                  Valid until{" "}
                  <strong className="text-foreground">
                    {formatTime(expiresAt)}
                  </strong>
                </p>
              )}
              {lockStatus && (
                <p className={`text-sm mt-2 ${lockStatus.includes("didn't respond") ? "text-warn" : "text-ok"}`}>
                  {lockStatus}
                </p>
              )}
            </CardContent>
          </Card>

          <div className="text-center space-y-1 text-muted" data-testid="first-visit-today">
            {firstVisit?.usuallyHere && <p>{firstVisit.usuallyHere}</p>}
            <p className="text-sm">{BRING_LINE} Say hi when you&apos;re in.</p>
          </div>

          <HubEssentials defaultExpanded freeDay />

          <div className="glass-panel-subtle p-6 rounded-xl">
            <h3 className="text-sm font-semibold text-forest mb-4 text-center">
              Want to come back?
            </h3>
            <div className="grid sm:grid-cols-2 gap-4">
              <div className="text-center">
                <Ticket className="w-6 h-6 text-gold mx-auto mb-2" />
                <p className="text-sm font-medium mb-1">Day Pass — {DAY_PASS} ({DAY_PASS_MEMBER} members)</p>
                <p className="text-xs text-muted mb-3">No commitment, just show up</p>
                <Link href="/portal/passes">
                  <Button size="sm" className="btn-primary-glass gap-1.5 text-xs">
                    Get a pass <ArrowRight className="w-3 h-3" />
                  </Button>
                </Link>
              </div>
              <div className="text-center">
                <Key className="w-6 h-6 text-sage mx-auto mb-2" />
                <p className="text-sm font-medium mb-1">Membership — from {MEMBERSHIP_FROM}/mo</p>
                <p className="text-xs text-muted mb-3">Monthly day passes + member rate</p>
                <Link href="/membership">
                  <Button size="sm" className="btn-glass gap-1.5 text-xs">
                    See tiers <ArrowRight className="w-3 h-3" />
                  </Button>
                </Link>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ── Render: Reserved — activate button (today or anytime) ───────

  if (claim?.status === "reserved") {
    return (
      <div className="px-6 py-12">
        <div className="max-w-md mx-auto space-y-10">
          <div className="text-center">
            <Zap className="w-12 h-12 text-gold mx-auto mb-4" />
            <h1 className="text-2xl font-bold text-forest mb-3">
              Your Free Day
            </h1>
            <p className="text-muted mb-6">
              Come any weekday, 8 AM to 6 PM. When you&apos;re here, get your door code; it works until 6 PM that day.
              {claim.claimed_date && (
                <> You originally asked for {formatDate(claim.claimed_date)}; any weekday is fine now.</>
              )}
            </p>

            {error && (
              <p className="text-sm text-danger mb-4">{error}</p>
            )}

            <Button
              onClick={handleActivate}
              disabled={activating}
              className="btn-primary-glass w-full py-4 text-lg font-semibold gap-2"
            >
              {activating ? (
                <Loader2 className="w-5 h-5 animate-spin" />
              ) : (
                <Zap className="w-5 h-5" />
              )}
              {activating ? "Setting up your code…" : "Get My Door Code"}
            </Button>
          </div>

          {firstVisit && <FirstVisitGuide info={firstVisit} />}
        </div>
      </div>
    );
  }

  // ── Render: Landing page / signup form ──────────────────────

  return (
    <div className="px-6 py-12">
      <div className="max-w-2xl mx-auto space-y-8">
        {/* Hero */}
        <div className="text-center">
          <Link href="/">
            <Image
              src={regenHubFull}
              alt="RegenHub"
              height={80}
              className="h-20 w-auto mx-auto mb-6 hover:opacity-80 transition-opacity"
            />
          </Link>
          <h1 className="text-3xl md:text-4xl font-bold text-forest mb-3">
            Try RegenHub for a Day — On Us
          </h1>
          <p className="text-muted max-w-lg mx-auto">
            Experience Boulder&apos;s regenerative coworking space with a free
            day pass, Monday through Friday. No commitment — just show up and
            see if it&apos;s right for you.
          </p>
        </div>

        {lapsed && (
          <p className="text-center text-sm text-muted" data-testid="freeday-lapsed">
            Your last free day wasn&apos;t used within {FREE_DAY_LAPSE_DAYS} days, so it lapsed. You can ask again below.
          </p>
        )}

        {/* Invite badge: an old invite, or who sent the /r/ link */}
        {(isInvited || referredBy) && (
          <div className="flex items-center justify-center gap-2 text-sm">
            <div className="glass-panel-subtle px-4 py-2 rounded-full flex items-center gap-2">
              <UserCheck className="w-4 h-4 text-sage" />
              <span className="text-muted">
                {isInvited ? "Invited by " : "Referred by "}
                <strong className="text-foreground">{isInvited ? inviter.name : referredBy}</strong>
              </span>
            </div>
          </div>
        )}

        {/* Value props */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          {[
            { icon: Wifi, label: "High-speed fiber" },
            { icon: Coffee, label: "Coffee & kitchen" },
            { icon: Users, label: "Community vibes" },
            { icon: MapPin, label: "Downtown Boulder" },
          ].map(({ icon: Icon, label }) => (
            <div
              key={label}
              className="glass-panel-subtle p-4 text-center rounded-xl"
            >
              <Icon className="w-6 h-6 text-sage mx-auto mb-2" />
              <p className="text-xs text-muted">{label}</p>
            </div>
          ))}
        </div>

        {/* Form */}
        <Card className="glass-panel">
          <CardContent className="p-8">
            <form onSubmit={handleSubmit} className="space-y-6">
              <div className="grid sm:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="name">Your name *</Label>
                  <Input
                    id="name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    required
                    maxLength={NAME_MAX}
                    placeholder="Full name"
                    className="glass-input"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="email">Email *</Label>
                  <Input
                    id="email"
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                    maxLength={EMAIL_MAX}
                    placeholder="you@example.com"
                    className="glass-input"
                    readOnly={!!authenticatedEmail}
                    disabled={!!authenticatedEmail}
                  />
                </div>
              </div>

              <div className="glass-panel-subtle p-3 text-sm text-muted">
                {isInvited ? (
                  <>
                    You can use your free day any weekday between 8 AM and 6 PM Mountain Time —
                    no need to pick a specific date now. You&apos;re pre-approved through your invite:
                    confirm your email and grab your door code on the day you come in.
                  </>
                ) : (
                  <>
                    You can use your free day any weekday between 8 AM and 6 PM Mountain Time —
                    no need to pick a specific date now. Once your application is approved,
                    you&apos;ll get an email with a link to grab your door code on the day you come in.
                  </>
                )}
              </div>

              {/* Application questions — shown when no invite */}
              {!isInvited && (
                <>
                  <div className="space-y-2">
                    <Label htmlFor="about">What are you working on? *</Label>
                    <textarea
                      id="about"
                      value={about}
                      onChange={(e) => setAbout(e.target.value)}
                      rows={3}
                      required
                      maxLength={ANSWER_MAX}
                      placeholder="Projects, interests, skills — give us a feel for what you bring to the community"
                      className="w-full rounded-md px-3 py-2 text-sm glass-input resize-none"
                    />
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="why_join">Why do you want to visit RegenHub? *</Label>
                    <textarea
                      id="why_join"
                      value={whyJoin}
                      onChange={(e) => setWhyJoin(e.target.value)}
                      rows={3}
                      required
                      maxLength={ANSWER_MAX}
                      placeholder="What draws you to regenerative community? What are you hoping to find here?"
                      className="w-full rounded-md px-3 py-2 text-sm glass-input resize-none"
                    />
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="know_at_hub">Anyone you know at RegenHub?</Label>
                    <input
                      id="know_at_hub"
                      type="text"
                      value={knowAtHub}
                      onChange={(e) => setKnowAtHub(e.target.value)}
                      maxLength={SHORT_ANSWER_MAX}
                      placeholder="Member name(s), or how you heard about us — optional but helpful"
                      className="w-full rounded-md px-3 py-2 text-sm glass-input"
                    />
                  </div>

                </>
              )}

              {/* Telegram handle — shown on BOTH paths (invited included): it
                  propagates onto the member row at approval so the bot
                  recognizes them, and our community lives on Telegram. */}
              <div className="space-y-2">
                <Label htmlFor="telegram">Telegram username</Label>
                <input
                  id="telegram"
                  type="text"
                  value={telegram}
                  onChange={(e) => setTelegram(e.target.value)}
                  placeholder="@yourhandle — optional; our community lives on Telegram"
                  className="w-full rounded-md px-3 py-2 text-sm glass-input"
                />
              </div>

              {error && (
                <p className="text-sm text-danger">
                  {error}
                  {alreadyMember && <> <Link href="/portal" className="underline">Go to your portal</Link></>}
                </p>
              )}

              <Button
                type="submit"
                disabled={loading}
                className="btn-primary-glass w-full py-3 text-base font-semibold gap-2"
              >
                {loading ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Zap className="w-4 h-4" />
                )}
                {loading
                  ? "Submitting…"
                  : isInvited
                    ? "Claim Your Free Day"
                    : "Apply for a Free Day"}
              </Button>

              <p className="text-xs text-center text-muted">
                Already a member?{" "}
                <Link
                  href="/portal"
                  className="underline hover:text-sage transition-colors"
                >
                  Sign in to your portal
                </Link>
              </p>
            </form>
          </CardContent>
        </Card>

        {/* How it works */}
        <div className="glass-panel-subtle p-6 rounded-xl">
          <h3 className="text-sm font-semibold text-forest mb-3 text-center">
            How it works
          </h3>
          <div className="grid grid-cols-3 gap-4 text-center">
            {(isInvited
              ? [
                  { step: "1", text: "Confirm your email" },
                  { step: "2", text: "Get your door code" },
                  { step: "3", text: "Show up & co-work!" },
                ]
              : [
                  { step: "1", text: "Apply & confirm email" },
                  { step: "2", text: "Get approved" },
                  { step: "3", text: "Show up & co-work!" },
                ]
            ).map(({ step, text }) => (
<div key={step}>
                <div className="w-8 h-8 rounded-full border border-ink/40 flex items-center justify-center mx-auto mb-2">
                  <span className="text-sm text-foreground">{step}</span>
                </div>
                <p className="text-xs text-muted">{text}</p>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
