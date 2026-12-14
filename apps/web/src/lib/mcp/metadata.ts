/** OAuth metadata for the RegenHub MCP. Issuer = the site origin; endpoints live
 *  under /oauth/*, the resource is /mcp. Scopes anticipate the per-tier surface. */

// `write` (T-687): marking recommended actions (mark_recommended_action).
export const MCP_SCOPES = ["read", "deploy", "locks", "migrate", "billing", "leads", "write"] as const;

export type McpScope = (typeof MCP_SCOPES)[number];

/**
 * Does this token carry `scope`?
 *
 * An EMPTY scope list means "everything". MCP clients aren't required to send a
 * `scope` parameter and the ones we use don't — `/oauth/authorize` passes
 * through whatever arrived, so every token issued before scopes were enforced
 * has `scopes: []`. Entry was then gated on `is_ops_admin`, so an unscoped
 * token is a full grant, not a privilege-free one. `createAuthorizationCode`
 * now always records the tier's scopes explicitly (never an empty list); this
 * keeps the old tokens working. Scopes never widen a tier: what a token may do
 * is decided by its tier first (lib/mcp/tiers.ts).
 */
export function hasScope(scopes: string[] | undefined, scope: McpScope): boolean {
  if (!scopes || scopes.length === 0) return true;
  return scopes.includes(scope);
}

/**
 * The scopes each tier's consent may grant (T-661). The tier, not the scope, decides what a token may do
 * (lib/mcp/tiers.ts); scopes only narrow it further when a client asks for less.
 */
export const TIER_SCOPES: Record<"coop" | "admin" | "ops", readonly McpScope[]> = {
  coop: ["read", "leads", "write"],
  admin: ["read", "leads", "write"],
  ops: MCP_SCOPES,
};

export function siteOrigin(): string {
  return (process.env.NEXT_PUBLIC_SITE_URL ?? "https://regenhub.xyz").replace(/\/$/, "");
}

export function authServerMetadata() {
  const o = siteOrigin();
  return {
    issuer: o,
    authorization_endpoint: `${o}/oauth/authorize`,
    token_endpoint: `${o}/oauth/token`,
    registration_endpoint: `${o}/oauth/register`,
    revocation_endpoint: `${o}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...MCP_SCOPES],
  };
}

export function protectedResourceMetadata() {
  const o = siteOrigin();
  return {
    resource: `${o}/mcp`,
    authorization_servers: [o],
    scopes_supported: [...MCP_SCOPES],
    resource_name: "RegenHub MCP",
  };
}

export function protectedResourceMetadataUrl(): string {
  return `${siteOrigin()}/.well-known/oauth-protected-resource/mcp`;
}
