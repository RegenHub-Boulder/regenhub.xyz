import { registerClient, OAuthError } from "@/lib/mcp/oauth";
import { createServiceClient } from "@/lib/supabase/admin";
import { withinIpLimit } from "@/lib/techne/guard";

// Dynamic Client Registration (RFC 7591). Public/PKCE clients only. Open to anyone, as MCP clients need: a
// registration grants nothing by itself. It's limited per IP, the redirect URIs are checked (lib/mcp/redirectUris.ts),
// and the consent page shows where the access goes.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    if (!await withinIpLimit(createServiceClient(), request, "mcp_register")) {
      return Response.json({ error: "temporarily_unavailable", error_description: "Too many registrations. Try again in an hour." }, {
        status: 429, headers: { "Access-Control-Allow-Origin": "*", "Retry-After": "3600" },
      });
    }
    const body = ((await request.json().catch(() => null)) ?? {}) as { redirect_uris?: string[]; client_name?: string };
    const client = await registerClient(body.redirect_uris ?? [], body.client_name);
    return Response.json(
      {
        client_id: client.client_id,
        redirect_uris: client.redirect_uris,
        client_name: client.client_name,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      },
      { status: 201, headers: { "Access-Control-Allow-Origin": "*" } },
    );
  } catch (e) {
    if (e instanceof OAuthError) return Response.json({ error: e.code, error_description: e.message }, { status: e.status });
    return Response.json({ error: "server_error" }, { status: 500 });
  }
}
