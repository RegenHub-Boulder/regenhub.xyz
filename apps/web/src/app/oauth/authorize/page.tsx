import type { ReactNode } from "react";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getClient, createAuthorizationCode, grantedScopes } from "@/lib/mcp/oauth";
import { redirectTarget } from "@/lib/mcp/redirectUris";
import { TIER_LABEL, TIER_WORDS, tierOf } from "@/lib/mcp/tiers";

export const dynamic = "force-dynamic";
export const metadata = { title: "Connect the RegenHub MCP" };

/**
 * Approve: re-validate session + tier + client, mint the code, redirect to the client. Who may connect (T-661): a co-op
 * member, a site admin or an ops admin, not disabled (lib/mcp/tiers.ts tierOf); createAuthorizationCode checks again
 * and records the tier granted.
 */
async function approve(formData: FormData) {
  "use server";
  const client_id = String(formData.get("client_id") ?? "");
  const redirect_uri = String(formData.get("redirect_uri") ?? "");
  const code_challenge = String(formData.get("code_challenge") ?? "");
  const state = String(formData.get("state") ?? "");
  const scope = String(formData.get("scope") ?? "");

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/auth/login");
  const { data: member } = await supabase.from("members")
    .select("id, is_admin, is_ops_admin, is_coop_member, disabled").eq("supabase_user_id", user.id).single();
  if (!member || !tierOf(member)) throw new Error("co-op member or admin access required");

  const client = await getClient(client_id);
  if (!client || !client.redirect_uris.includes(redirect_uri)) throw new Error("invalid client or redirect_uri");

  const code = await createAuthorizationCode({
    clientId: client_id, memberId: member.id, codeChallenge: code_challenge,
    redirectUri: redirect_uri, scopes: scope ? scope.split(/\s+/).filter(Boolean) : [],
  });

  const url = new URL(redirect_uri);
  url.searchParams.set("code", code);
  if (state) url.searchParams.set("state", state);
  redirect(url.toString());
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <main className="min-h-[70vh] flex items-center justify-center px-6">
      <div className="glass-panel-strong max-w-md w-full p-8 text-center space-y-4">{children}</div>
    </main>
  );
}

export default async function AuthorizePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  // A repeated parameter arrives as an array: take the first. Repeated `scope`s are all kept, space-separated.
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const client_id = first(sp.client_id) ?? "";
  const redirect_uri = first(sp.redirect_uri) ?? "";
  const code_challenge = first(sp.code_challenge) ?? "";
  const state = first(sp.state) ?? "";
  const scope = ([] as string[]).concat(sp.scope ?? []).join(" ").trim();
  const response_type = first(sp.response_type) ?? "code";
  const method = first(sp.code_challenge_method) ?? "S256";

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(sp)) for (const one of ([] as string[]).concat(v ?? [])) q.append(k, one);
    const qs = q.toString();
    redirect(`/auth/login?next=${encodeURIComponent(`/oauth/authorize?${qs}`)}`);
  }

  const { data: member } = await supabase
    .from("members")
    .select("id, email, is_admin, is_ops_admin, is_coop_member, disabled")
    .eq("supabase_user_id", user!.id)
    .single();

  const tier = tierOf(member);
  if (!member || !tier) {
    return (
      <Shell>
        <h1 className="text-lg font-bold text-forest">Co-op members and admins only</h1>
        <p className="text-sm text-muted">Connecting the RegenHub MCP is for co-op members and site admins, and your account isn&apos;t one. Ask an admin if you think it should be.</p>
      </Shell>
    );
  }
  if (response_type !== "code" || method !== "S256" || !client_id || !redirect_uri || !code_challenge) {
    return (
      <Shell>
        <h1 className="text-lg font-bold text-forest">Invalid request</h1>
        <p className="text-sm text-muted">This authorization request is missing required parameters or uses an unsupported method.</p>
      </Shell>
    );
  }
  const client = await getClient(client_id);
  if (!client || !client.redirect_uris.includes(redirect_uri)) {
    return (
      <Shell>
        <h1 className="text-lg font-bold text-forest">Unrecognized client</h1>
        <p className="text-sm text-muted">This client isn&apos;t registered, or its redirect URL doesn&apos;t match what was registered.</p>
      </Shell>
    );
  }
  // What this consent grants: the requested scopes within the tier's (lib/mcp/oauth.ts grantedScopes).
  const granted = grantedScopes(tier, scope.split(/\s+/).filter(Boolean));
  if (granted.length === 0) {
    // Nothing asked for is available to this account: tell the client so (RFC 6749 §4.1.2.1), not a crash.
    const back = new URL(redirect_uri);
    back.searchParams.set("error", "invalid_scope");
    if (state) back.searchParams.set("state", state);
    redirect(back.toString());
  }

  const target = redirectTarget(redirect_uri);
  return (
    <Shell>
      <h1 className="text-xl font-bold text-forest">Connect to RegenHub MCP</h1>
      {/* The redirect host is the one thing here the client can't make up: the name below is whatever it calls itself. */}
      <div className="text-sm text-left border border-rule rounded p-3 space-y-1" data-testid="mcp-redirect">
        <p>Access goes to</p>
        <p className="text-lg font-bold break-all">{target.where}</p>
        <p className="text-xs text-muted break-all">{redirect_uri}</p>
        {target.onThisDevice
          ? <p className="text-muted">An app on this device.</p>
          : <p className="font-medium text-warn">A website, not an app on this device. Authorize only if you know it and started this there.</p>}
      </div>
      <p className="text-sm text-muted">
        A client calling itself <strong>{client.client_name || "an MCP client"}</strong> wants to access the RegenHub MCP{" "}
        <strong>as you</strong>{member.email ? ` (${member.email})` : ""}
        {" "}with scopes <code className="text-foreground">{granted.join(" ")}</code>. Only continue if
        you just started this from a tool you trust.
      </p>
      <div className="text-sm text-left border border-rule rounded p-3 space-y-1" data-testid="mcp-tier">
        <p><span className="font-medium">Your access: {TIER_LABEL[tier]}</span></p>
        <p className="text-muted">{TIER_WORDS[tier]}</p>
      </div>
      <form action={approve} className="flex gap-3 justify-center pt-2">
        <input type="hidden" name="client_id" value={client_id} />
        <input type="hidden" name="redirect_uri" value={redirect_uri} />
        <input type="hidden" name="code_challenge" value={code_challenge} />
        <input type="hidden" name="state" value={state} />
        <input type="hidden" name="scope" value={scope} />
        <button type="submit" className="btn-primary-glass px-5 py-2 text-sm">Authorize</button>
        <a href="/admin" className="btn-glass px-5 py-2 text-sm inline-flex items-center">Cancel</a>
      </form>
    </Shell>
  );
}
