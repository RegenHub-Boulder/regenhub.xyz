"use client";

import { useState } from "react";

/** One referral link with a Copy button. */
function LinkRow({ label, url }: { label: string; url: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-1">
      <p className="text-xs text-muted">{label}</p>
      <div className="flex items-center gap-2">
        <code className="flex-1 truncate border border-rule bg-tint px-2 py-1.5 text-sm" data-testid="referral-link">{url}</code>
        <button
          type="button"
          className="text-sm text-sage underline whitespace-nowrap"
          onClick={async () => {
            await navigator.clipboard?.writeText(url).catch(() => undefined);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
  );
}

export function ReferralLinks({ freeDayUrl, joinUrl }: { freeDayUrl: string; joinUrl: string }) {
  return (
    <div className="space-y-3">
      <LinkRow label="For a free day" url={freeDayUrl} />
      <LinkRow label="For joining" url={joinUrl} />
    </div>
  );
}
