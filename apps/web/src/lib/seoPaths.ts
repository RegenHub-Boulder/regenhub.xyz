/** The public pages the sitemap lists (T-663). */
export const SITEMAP_PATHS = ["/", "/freeday", "/membership", "/events", "/members", "/news", "/llms.txt"] as const;

/** Never crawled: the private pages, sign-in, the hub wall, the API, the MCP and referral links (`/r/<code>`, T-662). */
export const ROBOTS_DISALLOW = ["/admin", "/portal", "/api", "/wall", "/oauth", "/auth", "/staging", "/mcp", "/r/"] as const;
