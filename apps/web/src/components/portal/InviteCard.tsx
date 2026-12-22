"use client";

import { useState, useEffect } from "react";
import Link from "next/link";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { UserPlus, Copy, Check, Loader2 } from "lucide-react";
import { usePreview, PREVIEW_TITLE } from "@/components/portal/PreviewContext";
import { CREDIT_MONTHS, CREDIT_RATE_BPS } from "@/lib/referrals";

/** What the card shows in a preview: no fetch (the route makes a real referral code on first read), no real link. */
export const PREVIEW_INVITE_URL = "https://regenhub.xyz/r/sample";

const CREDIT_PERCENT = CREDIT_RATE_BPS / 100;

export default function InviteCard() {
  const preview = usePreview();
  const [inviteUrl, setInviteUrl] = useState<string | null>(preview ? PREVIEW_INVITE_URL : null);
  const [loading, setLoading] = useState(!preview);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (preview) return;
    fetch("/api/portal/invite")
      .then((res) => res.json())
      .then((data) => {
        if (data.invite_url) {
          setInviteUrl(data.invite_url);
        } else {
          setError(data.error ?? "Failed to load invite link");
        }
      })
      .catch(() => setError("Failed to load invite link"))
      .finally(() => setLoading(false));
  }, [preview]);

  async function handleCopy() {
    if (!inviteUrl) return;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback for older browsers
      const el = document.createElement("textarea");
      el.value = inviteUrl;
      document.body.appendChild(el);
      el.select();
      document.execCommand("copy");
      document.body.removeChild(el);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }

  if (error) return null; // Silently hide if there's an error

  return (
    <Card className="glass-panel" data-testid="invite-card">
      <CardContent className="p-6">
        <UserPlus className="w-8 h-8 text-sage mb-3" />
        <h3 className="font-semibold mb-1">Invite a friend</h3>
        <p className="text-sm text-muted mb-4">
          Friends get instant free-day approval through your link — and you earn a {CREDIT_PERCENT}% credit for{" "}
          {CREDIT_MONTHS} months while they&apos;re a paying member.
        </p>

        {loading ? (
          <div className="flex items-center gap-2 text-sm text-muted">
            <Loader2 className="w-4 h-4 animate-spin" />
            Loading your link…
          </div>
        ) : inviteUrl ? (
          <div className="space-y-3">
            <div className="glass-panel-subtle p-3 rounded-lg">
              <p className="text-xs font-mono text-foreground break-all" data-testid="invite-card-url">
                {inviteUrl}
              </p>
            </div>
            <Button
              onClick={handleCopy}
              disabled={preview}
              title={preview ? PREVIEW_TITLE : undefined}
              variant="ghost"
              className="btn-glass gap-2 w-full"
            >
              {copied ? (
                <Check className="w-4 h-4 text-sage" />
              ) : (
                <Copy className="w-4 h-4" />
              )}
              {copied ? "Copied!" : "Copy Link"}
            </Button>
          </div>
        ) : null}

        <p className="mt-4 text-xs text-muted">
          <Link href="/portal/referrals" className="text-sage hover:underline">
            QR code, stats &amp; welcome checklist →
          </Link>
        </p>
      </CardContent>
    </Card>
  );
}
