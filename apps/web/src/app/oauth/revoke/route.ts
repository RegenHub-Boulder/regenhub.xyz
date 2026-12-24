import { OAuthError, revokeToken } from "@/lib/mcp/oauth";

// RFC 7009 — 200 even for unknown tokens; 503 (try again) when the token could not be revoked.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const ct = request.headers.get("content-type") ?? "";
  let token: string | undefined;
  if (ct.includes("application/json")) {
    token = ((await request.json().catch(() => ({}))) as { token?: string }).token;
  } else {
    token = new URLSearchParams(await request.text()).get("token") ?? undefined;
  }
  try {
    if (token) await revokeToken(token);
  } catch (cause) {
    if (!(cause instanceof OAuthError)) throw cause;
    return Response.json({ error: cause.code, error_description: cause.message }, { status: 503, headers: { "Access-Control-Allow-Origin": "*" } });
  }
  return new Response(null, { status: 200, headers: { "Access-Control-Allow-Origin": "*" } });
}
