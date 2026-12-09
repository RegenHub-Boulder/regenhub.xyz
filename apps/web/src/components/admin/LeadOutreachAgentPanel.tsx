"use client";

import { useState } from "react";

/** The prompt a co-op member pastes into their agent once the RegenHub MCP is connected. */
export function agentPrompt(mcpUrl: string): string {
  return [
    `Use the RegenHub MCP (${mcpUrl}) to help me clean our warm leads.`,
    "1. Call list_warm_leads with status new (and unclaimed_only) to get people nobody has looked at.",
    "2. For each one, look at what they wrote, where they came from and the notes. If it's clear where they live, call annotate_lead with",
    "   status prime_boulder (Boulder area), not_in_boulder or not_a_fit, a short location_note, and a note saying how you know.",
    "3. Don't guess: if you can't tell, leave them new and say why in a note.",
    "4. Then list the prime_boulder leads nobody has claimed, so I can pick who to call (claim_lead claims one).",
    "Keep everything inside RegenHub: these are real people's emails.",
  ].join("\n");
}

/**
 * "Enrich with your agent": where the MCP is and a prompt to start from. Collapsed by default so the list comes first.
 */
export function LeadOutreachAgentPanel({ mcpUrl }: { mcpUrl: string }) {
  const [copied, setCopied] = useState<string | null>(null);
  const prompt = agentPrompt(mcpUrl);
  const copy = async (what: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(what);
    } catch {
      setCopied(null);
    }
  };
  return (
    <details className="border border-rule rounded px-3 py-2 text-sm" data-testid="lead-agent-panel">
      <summary className="cursor-pointer font-medium">Enrich with your agent</summary>
      <div className="mt-2 space-y-2 text-muted">
        <p>
          Connect your AI agent to the RegenHub MCP and it can read these leads, add notes and set statuses as you. Co-op
          members get the leads and the scoreboard, nothing else: no billing, door locks or member records.
        </p>
        <p className="flex items-center gap-2 flex-wrap">
          <code className="text-foreground break-all">claude mcp add --transport http regenhub {mcpUrl}</code>
          <button type="button" className="btn-glass text-xs h-7 px-2"
            onClick={() => copy("cmd", `claude mcp add --transport http regenhub ${mcpUrl}`)}>
            {copied === "cmd" ? "Copied" : "Copy"}
          </button>
        </p>
        <pre className="whitespace-pre-wrap text-xs bg-tint border border-rule rounded p-2 text-foreground">{prompt}</pre>
        <button type="button" className="btn-glass text-xs h-7 px-2" onClick={() => copy("prompt", prompt)}>
          {copied === "prompt" ? "Copied" : "Copy the prompt"}
        </button>
      </div>
    </details>
  );
}
