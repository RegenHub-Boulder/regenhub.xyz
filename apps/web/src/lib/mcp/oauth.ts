import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServiceClient } from "@/lib/supabase/admin";
import { TIER_SCOPES } from "./metadata";
import { cleanClientName, isAllowedRedirectUri, MAX_REDIRECT_URIS } from "./redirectUris";
import { capTier, tierOf, type McpTier } from "./tiers";

/**
 * OAuth 2.1 server logic for the RegenHub MCP, served in-app at regenhub.xyz.
 *
 * Because the MCP lives on the same origin as the admin/member auth, there's no
 * cross-host bridge: /oauth/authorize reads the Supabase session directly. This
 * module is the framework-agnostic core — DCR clients, PKCE auth codes,
 * access/refresh tokens, and verification — backed by Supabase (migrations
 * 040/041). Secrets are stored sha-256 hashed. Entry is for a co-op member, a site
 * admin or an ops admin (lib/mcp/tiers.ts, T-661); each code and token records the
 * tier its consent granted (migration 078), never more than the member's tier now.
 */

const ACCESS_TTL_SEC = Number(process.env.MCP_ACCESS_TTL_SEC ?? 3600);
const CODE_TTL_SEC = 300;
/** A refresh token lives this long, and each use swaps it for a new one: a connection lapses after 30 days unused. */
const REFRESH_TTL_SEC = Number(process.env.MCP_REFRESH_TTL_SEC ?? 30 * 86_400);
/** A swapped refresh token still answers this long, for a client whose response was lost or that refreshed twice at once. */
const ROTATION_GRACE_SEC = 60;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const pkceS256 = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
const randToken = () => randomBytes(32).toString("base64url");
// From the service-role key (always set on the server); without it (tests, a bare dev run) a key for this process.
const successorKey = createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY || randomBytes(32)).update("mcp-refresh-successor").digest();
/** The one refresh token that replaces this one: every use of the old one, a retry or a copy, gets the same successor. */
const successorOf = (refreshToken: string) => createHmac("sha256", successorKey).update(refreshToken).digest("base64url");

let _sb: ReturnType<typeof createServiceClient> | null = null;
const sb = () => (_sb ??= createServiceClient());

export class OAuthError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

export interface OAuthClient {
  client_id: string;
  redirect_uris: string[];
  client_name?: string;
}
export interface IssuedTokens {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope?: string;
}
export interface McpAuthInfo {
  token: string;
  clientId: string;
  scopes: string[];
  expiresAt?: number;
  extra: {
    memberId: number; email: string; isAdmin: boolean; isOpsAdmin: boolean; isCoopMember?: boolean;
    /** The tier this request runs at (lib/mcp/tiers.ts). Set by verifyAccessToken; absent only in hand-built auth. */
    tier?: McpTier | null;
  };
}

// ── clients (DCR) ───────────────────────────────────────────
export async function registerClient(redirectUris: string[], clientName?: string): Promise<OAuthClient> {
  if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
    throw new OAuthError("invalid_client_metadata", "redirect_uris is required");
  }
  if (redirectUris.length > MAX_REDIRECT_URIS || !redirectUris.every(isAllowedRedirectUri)) {
    throw new OAuthError("invalid_redirect_uri", "each redirect_uri must be https, http on localhost, or a known desktop app's own scheme");
  }
  const name = cleanClientName(clientName);
  const clientId = randToken();
  const { error } = await sb().from("mcp_oauth_clients").insert({
    client_id: clientId, client_secret_hash: null, redirect_uris: redirectUris, client_name: name ?? null,
  });
  if (error) throw new OAuthError("server_error", "could not register client", 500);
  return { client_id: clientId, redirect_uris: redirectUris, client_name: name };
}

/** The client, with only the redirect URIs today's rule allows (one registered before the rule can't use a bad one). */
export async function getClient(clientId: string): Promise<OAuthClient | null> {
  const { data } = await sb().from("mcp_oauth_clients").select("client_id, redirect_uris, client_name").eq("client_id", clientId).maybeSingle();
  return data ? { client_id: data.client_id, redirect_uris: (data.redirect_uris as string[]).filter(isAllowedRedirectUri), client_name: cleanClientName(data.client_name) } : null;
}

type LiveMember = { is_admin: boolean; is_ops_admin: boolean; is_coop_member: boolean; email: string | null; disabled: boolean; tier: McpTier };

/** The member with their tier now, or null (gone, disabled, or no tier). Read live on every use. */
async function getMember(memberId: number): Promise<LiveMember | null> {
  const { data } = await sb().from("members").select("is_admin, is_ops_admin, is_coop_member, email, disabled").eq("id", memberId).maybeSingle();
  const m = data as Omit<LiveMember, "tier"> | null;
  // A disabled member has no tier, whatever the flags say.
  const tier = tierOf(m);
  return m && tier ? { ...m, tier } : null;
}

/** Whether a table has migration 078's `tier` column (the code runs on the old schema first). */
const isMissingTier = (e: { message?: string; code?: string } | null) =>
  !!e && (e.code === "42703" || e.code === "PGRST204") && /\btier\b/.test(e.message ?? "");

/** Insert the rows not there yet and return those hashes, retrying without `tier` when 078 hasn't run yet. */
async function insertWithTier(table: "mcp_oauth_codes" | "mcp_oauth_tokens", rows: Record<string, unknown>[]) {
  const key = table === "mcp_oauth_codes" ? "code_hash" : "token_hash";
  const insert = (r: Record<string, unknown>[]) => sb().from(table).upsert(r, { onConflict: key, ignoreDuplicates: true }).select(key);
  let { data, error } = await insert(rows);
  if (isMissingTier(error)) ({ data, error } = await insert(rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== "tier")))));
  return { inserted: ((data ?? []) as unknown as Record<string, string>[]).map((r) => r[key]), error };
}

/** The scopes a consent grants: what was asked for, within the tier's; everything the tier has when nothing was asked. */
export function grantedScopes(tier: McpTier, requested: string[]): string[] {
  const allowed = TIER_SCOPES[tier] as readonly string[];
  const asked = requested.filter((s) => allowed.includes(s));
  return requested.length > 0 ? asked : [...allowed];
}

// ── authorization codes (PKCE) ──────────────────────────────
export async function createAuthorizationCode(p: {
  clientId: string; memberId: number; codeChallenge: string; redirectUri: string; scopes: string[]; resource?: string;
}): Promise<string> {
  const m = await getMember(p.memberId);
  if (!m) throw new OAuthError("access_denied", "not a RegenHub co-op member or admin", 403);
  const code = randToken();
  // MCP clients aren't required to ask for scopes, and ours don't — an empty
  // request would otherwise mint a token that no scope-gated tool accepts.
  // Consent here grants the member's tier now and that tier's scopes; record
  // them explicitly rather than leaving the list blank.
  const scopes = grantedScopes(m.tier, p.scopes);
  // An empty list would read as "everything" (hasScope), so a request for none of this tier's scopes is refused.
  if (scopes.length === 0) throw new OAuthError("invalid_scope", "none of the requested scopes are available to this account");
  const { error } = await insertWithTier("mcp_oauth_codes", [{
    code_hash: sha256(code), client_id: p.clientId, member_id: p.memberId,
    code_challenge: p.codeChallenge, redirect_uri: p.redirectUri, scopes, tier: m.tier,
    resource: p.resource ?? null, expires_at: new Date(Date.now() + CODE_TTL_SEC * 1000).toISOString(),
  }]);
  if (error) throw new OAuthError("server_error", "could not persist authorization code", 500);
  return code;
}

// ── token exchange ──────────────────────────────────────────
export async function exchangeAuthorizationCode(p: {
  clientId: string; code: string; codeVerifier: string; redirectUri?: string;
}): Promise<IssuedTokens> {
  const { data: row } = await sb().from("mcp_oauth_codes").select("*").eq("code_hash", sha256(p.code)).maybeSingle();
  if (!row || new Date(row.expires_at) < new Date()) throw new OAuthError("invalid_grant", "invalid or expired authorization code");
  if (row.client_id !== p.clientId) throw new OAuthError("invalid_grant", "authorization code / client mismatch");
  if (p.redirectUri && p.redirectUri !== row.redirect_uri) throw new OAuthError("invalid_grant", "redirect_uri mismatch");
  if (!p.codeVerifier || pkceS256(p.codeVerifier) !== row.code_challenge) throw new OAuthError("invalid_grant", "PKCE verification failed");
  const used = await sb().from("mcp_oauth_codes").delete().eq("code_hash", sha256(p.code)).select("code_hash"); // one-time use
  if (used.error) throw new OAuthError("server_error", "could not redeem the authorization code", 500);
  if (!used.data?.length) throw new OAuthError("invalid_grant", "invalid or expired authorization code"); // redeemed a moment ago
  await endConnection(row.client_id, row.member_id); // a new consent replaces the earlier one, stale tokens and all
  return (await issueTokens(row, randToken())).tokens;
}

export async function exchangeRefreshToken(p: { clientId: string; refreshToken: string }): Promise<IssuedTokens> {
  const { data: row } = await sb().from("mcp_oauth_tokens").select("*").eq("token_hash", sha256(p.refreshToken)).eq("kind", "refresh").maybeSingle();
  if (!row || row.client_id !== p.clientId) throw new OAuthError("invalid_grant", "invalid refresh token");
  const now = Date.now();
  if (row.revoked_at && Date.parse(row.revoked_at) <= now) {
    // A token already swapped (or revoked) is being used again: two holders, one of them maybe a thief. End this
    // client's connection for the member (RFC 9700 §4.14.2); the real one signs in again.
    await endConnection(row.client_id, row.member_id);
    throw new OAuthError("invalid_grant", "invalid refresh token");
  }
  if (refreshExpiry(row) <= now) throw new OAuthError("invalid_grant", "refresh token expired");
  if (!await getMember(row.member_id)) throw new OAuthError("invalid_grant", "not a RegenHub co-op member or admin");
  // The new pair is saved first and handed out only if the old token can still be retired after it (revoked_at a minute
  // ahead is the grace). So a failed save leaves the old token as it was, and a connection ended meanwhile stays ended.
  // The pair keeps the refresh token's grant; verification caps it at the member's tier then.
  const { tokens, refreshExpiresAt, inserted } = await issueTokens(row, successorOf(p.refreshToken));
  if (!row.revoked_at && !inserted.includes(sha256(tokens.refresh_token))) {
    // An earlier try saved the successor but never handed it out: its 30 days start now.
    const extended = await sb().from("mcp_oauth_tokens").update({ expires_at: refreshExpiresAt }).eq("token_hash", sha256(tokens.refresh_token));
    if (extended.error) throw new OAuthError("server_error", "could not rotate the refresh token", 500);
  }
  const retired = await sb().from("mcp_oauth_tokens").update({ revoked_at: new Date(now + ROTATION_GRACE_SEC * 1000).toISOString() })
    .eq("token_hash", row.token_hash).is("revoked_at", null).select("token_hash");
  if (retired.error) throw new OAuthError("server_error", "could not rotate the refresh token", 500);
  if (!retired.data?.length) {
    // Swapped within the last minute (fine: same successor), or ended since we read it: take back what we just saved.
    const { data: current, error } = await sb().from("mcp_oauth_tokens").select("revoked_at").eq("token_hash", row.token_hash).maybeSingle();
    if (error) throw new OAuthError("server_error", "could not rotate the refresh token", 500);
    if (!current?.revoked_at || Date.parse(current.revoked_at) <= Date.now()) {
      const undone = await sb().from("mcp_oauth_tokens").delete().in("token_hash", inserted);
      if (undone.error) throw new OAuthError("server_error", "could not end the connection", 500);
      throw new OAuthError("invalid_grant", "invalid refresh token");
    }
  }
  return tokens;
}

/** Refresh tokens from before they had an expiry (expires_at null) end here unless used, which swaps them for one that
 *  has it. After this date none is left: drop this constant and the null branch below. */
const NO_EXPIRY_TOKENS_END = Date.parse("2027-02-01T00:00:00Z");

const refreshExpiry = (row: { expires_at: string | null }) => (row.expires_at ? Date.parse(row.expires_at) : NO_EXPIRY_TOKENS_END);

/**
 * Drop every token of this client for this member: a client has one connection per member, the latest consent's.
 * Twice, because a refresh saves its new pair and then retires its old token: a pair saved while the first delete ran
 * isn't in that delete's snapshot, but is in the second's. A refresh that comes to retire after the first finds its old
 * token gone and takes its own pair back.
 */
async function endConnection(clientId: string, memberId: number): Promise<void> {
  for (let pass = 0; pass < 2; pass += 1) {
    const { error } = await sb().from("mcp_oauth_tokens").delete().eq("client_id", clientId).eq("member_id", memberId);
    if (error) throw new OAuthError("server_error", "could not end the earlier connection", 500);
  }
}

type Grant = { client_id: string; member_id: number; scopes: string[] | null; resource: string | null; tier?: McpTier | null };

/** Save an access token and this refresh token under a grant. `inserted`: the hashes this call added (a retry's refresh is already there). */
async function issueTokens(grant: Grant, refresh: string): Promise<{ tokens: IssuedTokens; refreshExpiresAt: string; inserted: string[] }> {
  const access = randToken();
  const scopes = grant.scopes ?? [];
  const row = (kind: "access" | "refresh", token: string, ttlSec: number) => ({
    token_hash: sha256(token), kind, client_id: grant.client_id, member_id: grant.member_id, scopes, tier: grant.tier ?? null,
    resource: grant.resource ?? null, expires_at: new Date(Date.now() + ttlSec * 1000).toISOString(),
  });
  const refreshRow = row("refresh", refresh, REFRESH_TTL_SEC);
  const { inserted, error } = await insertWithTier("mcp_oauth_tokens", [row("access", access, ACCESS_TTL_SEC), refreshRow]);
  if (error) throw new OAuthError("server_error", "could not persist tokens", 500);
  return { tokens: { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_SEC, refresh_token: refresh, scope: scopes.join(" ") || undefined }, refreshExpiresAt: refreshRow.expires_at, inserted };
}

// ── verification (Resource Server) ──────────────────────────
export async function verifyAccessToken(token: string): Promise<McpAuthInfo | null> {
  const { data: row } = await sb().from("mcp_oauth_tokens").select("*").eq("token_hash", sha256(token)).eq("kind", "access").maybeSingle();
  if (!row || row.revoked_at || (row.expires_at && new Date(row.expires_at) < new Date())) return null;
  const m = await getMember(row.member_id);
  // Live recheck — instant revoke on demotion; a token never runs above the member's tier now.
  const tier = capTier(row.tier ?? null, m?.tier ?? null);
  if (!m || !tier) return null;
  return {
    token, clientId: row.client_id, scopes: row.scopes ?? [],
    expiresAt: row.expires_at ? Math.floor(new Date(row.expires_at).getTime() / 1000) : undefined,
    extra: { memberId: row.member_id, email: m.email ?? "", isAdmin: m.is_admin, isOpsAdmin: m.is_ops_admin, isCoopMember: m.is_coop_member, tier },
  };
}

/** RFC 7009: revoking a refresh token ends its connection (its access tokens and any successor too); an access token, just itself. */
export async function revokeToken(token: string): Promise<void> {
  const { data: row, error } = await sb().from("mcp_oauth_tokens").select("kind, client_id, member_id").eq("token_hash", sha256(token)).maybeSingle();
  if (error) throw new OAuthError("server_error", "could not revoke the token", 500);
  if (!row) return;
  if (row.kind === "refresh") return endConnection(row.client_id, row.member_id);
  const revoked = await sb().from("mcp_oauth_tokens").update({ revoked_at: new Date().toISOString() }).eq("token_hash", sha256(token));
  if (revoked.error) throw new OAuthError("server_error", "could not revoke the token", 500);
}
