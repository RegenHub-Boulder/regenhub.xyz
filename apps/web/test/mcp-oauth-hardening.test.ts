import { createHash } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "./pgDb";

// MCP OAuth (audit S-05) on a real Postgres: who may register, what the consent page shows, how refresh tokens end.
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));

let db: PgDb;
let oauth: typeof import("@/lib/mcp/oauth");
beforeEach(async () => {
  vi.resetModules(); // oauth.ts keeps its client for the life of the module
  db = await makePgDb();
  vi.mocked((await import("@/lib/supabase/admin")).createServiceClient).mockReturnValue(db as never);
  vi.mocked((await import("@/lib/supabase/server")).createClient).mockResolvedValue({
    from: db.from, auth: { getUser: async () => ({ data: { user: { id: USER } } }) },
  } as never);
  oauth = await import("@/lib/mcp/oauth");
  await db.sql("insert into auth.users (id, email) values ($1, 'ada@example.test')", [USER]);
  await db.sql(`insert into members (id, name, email, is_admin, is_ops_admin, member_type, supabase_user_id) values (1, 'Ada', 'ada@example.test', true, true, 'day_pass', '${USER}')`);
});
afterEach(async () => { vi.useRealTimers(); await db.close(); });
const USER = "00000000-0000-4000-8000-0000000000a1";
const CB = "http://localhost:3118/callback";

const register = async (body: unknown) => (await import("@/app/oauth/register/route")).POST(
  new Request("http://x/oauth/register", { method: "POST", body: JSON.stringify(body), headers: { "cf-connecting-ip": "203.0.113.9" } }));

describe("registration", () => {
  it.each([CB, "http://127.0.0.1/cb", "http://[::1]:9/cb", "https://claude.ai/api/mcp/auth_callback", "cursor://anysphere.cursor-mcp/oauth/callback"])(
    "takes %s", async (uri) => { expect((await register({ redirect_uris: [uri] })).status).toBe(201); });

  it.each([
    "javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd", "myapp://cb", "http://evil.example/cb", "http://localhost.evil.example/cb",
    "https://*.example.com/cb", "https://claude.ai@evil.example/cb", "https://ok.example/cb#x", "https://ok.example\\@evil.example", "/cb", "", "https://ok.example/\u202ebc",
    `https://ok.example/${"x".repeat(2000)}`, 7,
  ])("refuses %s", async (uri) => {
    const res = await register({ redirect_uris: [CB, uri] });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_redirect_uri" });
    expect(await db.sql("select client_id from mcp_oauth_clients")).toEqual([]);
  });

  it("caps how many URIs and how long a name, and drops invisible characters from it", async () => {
    expect((await register({ redirect_uris: Array(11).fill(CB) })).status).toBe(400);
    const res = await register({ redirect_uris: [CB], client_name: `Claude‮​ Code\n${"x".repeat(500)}` });
    const { client_name } = await res.json();
    expect(client_name).toMatch(/^Claude Codex+$/);
    expect(client_name).toHaveLength(80);
  });

  it("is limited per IP", async () => {
    const { IP_LIMITS, ipBucket } = await import("@/lib/techne/guard");
    await db.sql("insert into techne_rate_hits (bucket) select $1 from generate_series(1, $2::int)", [ipBucket("mcp_register", "203.0.113.9"), IP_LIMITS.mcp_register]);
    expect((await register({ redirect_uris: [CB] })).status).toBe(429);
  });
});

describe("the consent page", () => {
  const page = async (client_id: string, redirect_uri: string) => {
    const { default: AuthorizePage } = await import("@/app/oauth/authorize/page");
    return renderToStaticMarkup(await AuthorizePage({ searchParams: Promise.resolve({ client_id, redirect_uri, code_challenge: "c" }) }));
  };

  it("names the host the access goes to, and warns when that isn't this device", async () => {
    const evil = await oauth.registerClient(["https://evil.example/cb"], "Claude Code");
    const html = await page(evil.client_id, "https://evil.example/cb");
    expect(html).toMatch(/data-testid="mcp-redirect".*Access goes to.*>evil\.example</);
    expect(html).toContain("A website, not an app on this device.");
    const local = await oauth.registerClient([CB], "Claude Code");
    const ok = await page(local.client_id, CB);
    expect(ok).toContain(">localhost:3118<");
    expect(ok).toContain("An app on this device.");
    expect(ok).not.toContain("A website");
  });

  it("refuses a bad redirect registered before the rule", async () => {
    await db.sql("insert into mcp_oauth_clients (client_id, redirect_uris) values ('old', array['http://evil.example/cb'])");
    expect(await page("old", "http://evil.example/cb")).toContain("Unrecognized client");
  });
});

describe("refresh tokens", () => {
  const DAY = 86_400_000;
  const connect = async () => consent((await oauth.registerClient([CB])).client_id);
  async function consent(client_id: string) {
    const code = await oauth.createAuthorizationCode({ clientId: client_id, memberId: 1, codeChallenge: createHash("sha256").update("v").digest("base64url"), redirectUri: CB, scopes: [] });
    return { client_id, ...await oauth.exchangeAuthorizationCode({ clientId: client_id, code, codeVerifier: "v" }) };
  }
  const later = (ms: number) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() + ms); };
  const refresh = (clientId: string, refreshToken: string) => oauth.exchangeRefreshToken({ clientId, refreshToken });

  it("each use gives a new one with its own 30 days and the same grant; unused for 30 days it ends", async () => {
    const first = await connect();
    later(29 * DAY);
    const second = await refresh(first.client_id, first.refresh_token);
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect(second.scope).toBe(first.scope);
    expect(await oauth.verifyAccessToken(second.access_token)).toMatchObject({ extra: { tier: "ops" } });
    later(29 * DAY);
    const third = await refresh(first.client_id, second.refresh_token);
    later(31 * DAY);
    await expect(refresh(first.client_id, third.refresh_token)).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it("a retry within the minute still works; a later reuse ends the whole connection, and only that one", async () => {
    const mine = await connect();
    const other = await connect();
    const next = await refresh(mine.client_id, mine.refresh_token);
    later(30_000);
    expect((await refresh(mine.client_id, mine.refresh_token)).refresh_token).toBe(next.refresh_token);
    expect(await oauth.verifyAccessToken(next.access_token)).not.toBeNull();
    later(60_000);
    await expect(refresh(mine.client_id, mine.refresh_token)).rejects.toMatchObject({ code: "invalid_grant" });
    expect(await oauth.verifyAccessToken(next.access_token)).toBeNull();
    await expect(refresh(mine.client_id, next.refresh_token)).rejects.toMatchObject({ code: "invalid_grant" });
    expect(await oauth.verifyAccessToken(other.access_token)).not.toBeNull();
  });

  it("signing in again replaces the connection, and the old one's tokens can't end the new one", async () => {
    const old = await connect();
    await refresh(old.client_id, old.refresh_token);
    const now = await consent(old.client_id);
    expect(await oauth.verifyAccessToken(old.access_token)).toBeNull();
    later(120_000);
    await expect(refresh(old.client_id, old.refresh_token)).rejects.toMatchObject({ code: "invalid_grant" });
    expect(await oauth.verifyAccessToken(now.access_token)).not.toBeNull();
  });

  it("two holders of one token get one successor, so whoever uses it second is caught", async () => {
    const c = await connect();
    const [thief, owner] = await Promise.all([refresh(c.client_id, c.refresh_token), refresh(c.client_id, c.refresh_token)]);
    expect(thief.refresh_token).toBe(owner.refresh_token);
    const stolen = await refresh(c.client_id, thief.refresh_token);
    later(61_000);
    await expect(refresh(c.client_id, owner.refresh_token)).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(refresh(c.client_id, stolen.refresh_token)).rejects.toMatchObject({ code: "invalid_grant" });
    expect(await oauth.verifyAccessToken(stolen.access_token)).toBeNull();
  });

  const live = () => db.sql("select token_hash from mcp_oauth_tokens");
  it.each([
    ["before it saves the new pair", 0], ["after it saved the new pair, before the old token is retired", 1],
  ])("a connection ended while a refresh runs stays ended: %s", async (_l, writesBefore) => {
    const c = await connect();
    for (let i = 0; i < writesBefore; i += 1) db.beforeNextWrite("mcp_oauth_tokens", () => {});
    db.beforeNextWrite("mcp_oauth_tokens", () => oauth.revokeToken(c.refresh_token));
    await expect(refresh(c.client_id, c.refresh_token)).rejects.toMatchObject({ code: "invalid_grant" });
    expect(await live()).toEqual([]);
  });

  it("a refresh that finishes while the connection is being ended is ended too", async () => {
    const c = await connect();
    let late: { access_token: string } | undefined;
    // What the first delete's snapshot misses: a pair saved, and its old token retired, while that delete ran.
    db.beforeNextWrite("mcp_oauth_tokens", async () => { late = await refresh(c.client_id, c.refresh_token); });
    await db.exec(`create table missed as select token_hash from mcp_oauth_tokens;
      create function miss() returns trigger language plpgsql as $$ begin
        if (select count(*) from missed) > 0 and not exists (select 1 from missed where token_hash = old.token_hash) then return null; end if; return old; end $$;
      create trigger miss before delete on mcp_oauth_tokens for each row execute function miss();`);
    db.beforeNextWrite("mcp_oauth_tokens", () => db.sql("delete from missed"));
    await oauth.revokeToken(c.refresh_token);
    expect(late).toBeDefined();
    expect(await oauth.verifyAccessToken(late!.access_token)).toBeNull();
    expect(await live()).toEqual([]);
  });

  it("a successor saved by a try that failed gets its full 30 days when it is handed out", async () => {
    const c = await connect();
    await db.exec(`create function refuse() returns trigger language plpgsql as $$ begin raise exception 'down'; end $$;
      create trigger refuse before update on mcp_oauth_tokens for each row execute function refuse();`);
    await expect(refresh(c.client_id, c.refresh_token)).rejects.toMatchObject({ code: "server_error" });
    await db.exec("drop trigger refuse on mcp_oauth_tokens");
    later(29 * DAY);
    const next = await refresh(c.client_id, c.refresh_token);
    later(29 * DAY);
    expect((await refresh(c.client_id, next.refresh_token)).access_token).toBeTruthy();
  });

  it("a revoke that fails says so, in a form a browser client can read", async () => {
    const c = await connect();
    await db.exec(`create function refuse() returns trigger language plpgsql as $$ begin raise exception 'down'; end $$;
      create trigger refuse before delete on mcp_oauth_tokens for each row execute function refuse();`);
    const { POST } = await import("@/app/oauth/revoke/route");
    const res = await POST(new Request("http://x/oauth/revoke", { method: "POST", body: new URLSearchParams({ token: c.refresh_token }) }));
    expect(res.status).toBe(503);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await res.json()).toMatchObject({ error: "server_error" });
  });

  it("revoking a swapped refresh token ends its successor; revoking an access token ends only itself", async () => {
    const c = await connect();
    const next = await refresh(c.client_id, c.refresh_token);
    await oauth.revokeToken(c.access_token);
    expect(await oauth.verifyAccessToken(c.access_token)).toBeNull();
    expect(await oauth.verifyAccessToken(next.access_token)).not.toBeNull();
    await oauth.revokeToken(c.refresh_token);
    expect(await oauth.verifyAccessToken(next.access_token)).toBeNull();
    await expect(refresh(c.client_id, next.refresh_token)).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it("an authorization code is redeemed once, by one of two at once", async () => {
    const { client_id } = await oauth.registerClient([CB]);
    const code = await oauth.createAuthorizationCode({ clientId: client_id, memberId: 1, codeChallenge: createHash("sha256").update("v").digest("base64url"), redirectUri: CB, scopes: [] });
    const both = await Promise.allSettled([1, 2].map(() => oauth.exchangeAuthorizationCode({ clientId: client_id, code, codeVerifier: "v" })));
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  it("a revoke that lands mid-refresh wins; a failed save gives the old token back", async () => {
    const a = await connect();
    db.beforeNextWrite("mcp_oauth_tokens", () => db.sql("update mcp_oauth_tokens set revoked_at = now() where kind = 'refresh'"));
    await expect(refresh(a.client_id, a.refresh_token)).rejects.toMatchObject({ code: "invalid_grant" });

    const b = await connect();
    await db.exec(`create function refuse() returns trigger language plpgsql as $$ begin raise exception 'down'; end $$;
      create trigger refuse before insert on mcp_oauth_tokens for each row execute function refuse();`);
    await expect(refresh(b.client_id, b.refresh_token)).rejects.toMatchObject({ code: "server_error" });
    await db.exec("drop trigger refuse on mcp_oauth_tokens");
    later(5 * 60_000);
    expect((await refresh(b.client_id, b.refresh_token)).access_token).toBeTruthy();
  });

  it("a revoked one stops at once; one from before expiries is swapped when used, until the cut-off", async () => {
    const a = await connect();
    await oauth.revokeToken(a.refresh_token);
    await expect(refresh(a.client_id, a.refresh_token)).rejects.toMatchObject({ code: "invalid_grant" });
    for (const t of ["used", "forgotten"]) {
      await db.sql(`insert into mcp_oauth_tokens (token_hash, kind, client_id, member_id, scopes, created_at) values ($1, 'refresh', $2, 1, array['read'], now() - interval '200 days')`,
        [createHash("sha256").update(t).digest("hex"), a.client_id]);
    }
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2027-01-31T12:00:00Z");
    expect((await refresh(a.client_id, "used")).refresh_token).toBeTruthy();
    vi.setSystemTime("2027-02-01T12:00:00Z");
    await expect(refresh(a.client_id, "forgotten")).rejects.toMatchObject({ code: "invalid_grant" });
  });
});
