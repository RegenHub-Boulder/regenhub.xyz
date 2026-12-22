import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "./pgDb";

// MCP tiers (T-661) end to end: the real OAuth core (codes, tokens, live verification) on a Postgres with every
// migration applied, then the real MCP server over its Web-standard transport with the auth verifyAccessToken returns.
// A co-op member's token reaches ping, the scoreboard, the reach-out list and the lead tools, and nothing else; a site
// admin's reaches the admin tools but no billing write or migration; a disabled member reaches nothing.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));

import { createServiceClient } from "@/lib/supabase/admin";
import { createAuthorizationCode, exchangeAuthorizationCode, exchangeRefreshToken, verifyAccessToken, type McpAuthInfo } from "@/lib/mcp/oauth";
import { handleMcpRequest } from "@/lib/mcp/server";
import { TOOL_TIERS, toolsFor } from "@/lib/mcp/tiers";
import {
  billingSummaryHandler, cancelSubscriptionHandler, changeMemberPlanHandler, getMemberBillingHandler, listMembersHandler,
  listOpenInvoicesHandler, voidStripeInvoiceHandler,
} from "@/lib/mcp/billingTools";
import { listMigrationsHandler, runMigrationHandler } from "@/lib/mcp/migrationTools";

let db: PgDb;
afterAll(async () => { await db?.close(); });

const VERIFIER = "v".repeat(50);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

beforeAll(async () => {
  db = await makePgDb();
  vi.mocked(createServiceClient).mockReturnValue(db as never);
  await db.exec(`
    insert into members (id, name, email, member_type, is_coop_member, is_admin, is_ops_admin, disabled) values
      (1, 'Jose Coop', 'jose@example.test', 'day_pass', true, false, false, false),
      (2, 'Mia Admin', 'mia@example.test', 'day_pass', false, true, false, false),
      (3, 'Ada Ops', 'ada@example.test', 'day_pass', false, true, true, false),
      (4, 'Dee Disabled Coop', 'dee@example.test', 'day_pass', true, false, false, true),
      (5, 'Pat Member', 'pat@example.test', 'hot_desk', false, false, false, false),
      (6, 'Opal OpsOnly', 'opal@example.test', 'day_pass', false, false, true, false);
    select setval('members_id_seq', 100);
    insert into interests (email, name) values ('sam@example.test', 'Sam Lee');
    insert into mcp_oauth_clients (client_id, redirect_uris) values ('c', array['http://localhost/cb']);`);
});

async function connect(memberId: number, scopes: string[] = []) {
  const code = await createAuthorizationCode({ clientId: "c", memberId, codeChallenge: CHALLENGE, redirectUri: "http://localhost/cb", scopes });
  return exchangeAuthorizationCode({ clientId: "c", code, codeVerifier: VERIFIER, redirectUri: "http://localhost/cb" });
}

function rpc(body: unknown, session?: string) {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (session) { headers["mcp-session-id"] = session; headers["mcp-protocol-version"] = "2025-06-18"; }
  return new Request("http://localhost/mcp", { method: "POST", headers, body: JSON.stringify(body) });
}
async function open(auth: McpAuthInfo): Promise<string> {
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };
  const res = await handleMcpRequest(rpc(init), auth, init);
  const session = res.headers.get("mcp-session-id")!;
  const note = { jsonrpc: "2.0", method: "notifications/initialized" };
  await handleMcpRequest(rpc(note, session), auth, note);
  return session;
}
async function listTools(auth: McpAuthInfo, session: string): Promise<string[]> {
  const body = { jsonrpc: "2.0", id: 2, method: "tools/list" };
  const json = await (await handleMcpRequest(rpc(body, session), auth, body)).json() as { result: { tools: { name: string }[] } };
  return json.result.tools.map((t) => t.name).sort();
}
async function call(auth: McpAuthInfo, session: string, name: string, args: Record<string, unknown> = {}) {
  const body = { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } };
  const json = await (await handleMcpRequest(rpc(body, session), auth, body)).json() as
    { result?: { isError?: boolean; content: { text: string }[] }; error?: { message: string } };
  return { isError: json.result?.isError ?? !!json.error, text: json.result?.content.map((c) => c.text).join("\n") ?? json.error?.message ?? "" };
}

// Each admin and ops tool with arguments its schema accepts, so a refusal is the tier's, not the validator's.
const ADMIN_CALLS: Record<string, Record<string, unknown>> = {
  list_members: {},
  get_member_billing: { member_id: 5 },
  list_open_invoices: {},
  billing_summary: {},
  save_newsletter_draft: { issue_key: "2026-W50", subject: "Hi", markdown_body: "Body" },
  audit_approvals: {},
  send_checkout_email: { application_id: 1 },
};
const OPS_CALLS: Record<string, Record<string, unknown>> = {
  list_migrations: {},
  run_migration: { filename: "078_lead_outreach_and_mcp_scopes.sql" },
  waive_invoice: { rail: "stripe", invoice_id: "in_123", reason: "test reason", confirm: true },
  void_stripe_invoice: { invoice_id: "in_123", reason: "test reason", confirm: true },
  cancel_subscription: { member_id: 5, mode: "now", reason: "test reason", confirm: true },
  change_member_plan: { member_id: 5, plan_key: "member_basic", confirm: true },
};

describe("OAuth: who may connect, and at what tier", () => {
  it("a co-op member connects at the coop tier with the coop scopes", async () => {
    const tokens = await connect(1);
    expect(tokens.scope).toBe("read leads write");
    const auth = await verifyAccessToken(tokens.access_token);
    expect(auth?.extra).toMatchObject({ memberId: 1, tier: "coop", isAdmin: false });
    expect(await db.sql("select distinct tier from mcp_oauth_tokens where member_id = 1")).toEqual([{ tier: "coop" }]);
    // A request for scopes beyond the tier gets only the tier's.
    expect((await connect(1, ["read", "billing", "migrate"])).scope).toBe("read");
    await expect(connect(1, ["billing"])).rejects.toMatchObject({ code: "invalid_scope" });
  });

  it("a disabled co-op member, a plain member and an ops flag without admin are refused", async () => {
    for (const id of [4, 5, 6]) await expect(connect(id)).rejects.toMatchObject({ code: "access_denied" });
  });

  it("a token never runs above the member's tier now, and stops when they're disabled", async () => {
    const coop = await connect(1);
    await db.sql("update members set is_admin = true where id = 1");
    expect((await verifyAccessToken(coop.access_token))?.extra.tier).toBe("coop"); // granted coop stays coop
    await db.sql("update members set is_admin = false where id = 1");

    const admin = await connect(3); // ops
    await db.sql("update members set is_ops_admin = false where id = 3");
    expect((await verifyAccessToken(admin.access_token))?.extra.tier).toBe("admin");
    await db.sql("update members set is_ops_admin = true where id = 3");
    expect((await verifyAccessToken(admin.access_token))?.extra.tier).toBe("ops");

    await db.sql("update members set disabled = true where id = 1");
    expect(await verifyAccessToken(coop.access_token)).toBeNull();
    await expect(exchangeRefreshToken({ clientId: "c", refreshToken: coop.refresh_token })).rejects.toMatchObject({ code: "invalid_grant" });
    await db.sql("update members set disabled = false where id = 1");
    const refreshed = await exchangeRefreshToken({ clientId: "c", refreshToken: coop.refresh_token });
    expect((await verifyAccessToken(refreshed.access_token))?.extra.tier).toBe("coop");
  });

  it("a token from before 078 (no tier) gets the member's live tier", async () => {
    await db.sql(`insert into mcp_oauth_tokens (token_hash, kind, client_id, member_id, scopes, expires_at)
      values ($1, 'access', 'c', 3, '{}', now() + interval '1 hour')`, [createHash("sha256").update("legacy").digest("hex")]);
    expect((await verifyAccessToken("legacy"))?.extra.tier).toBe("ops");
  });
});

describe("the MCP surface per tier", () => {
  it("a co-op token sees only the coop tools and is refused every admin and ops tool", async () => {
    const auth = (await verifyAccessToken((await connect(1)).access_token))!;
    const session = await open(auth);
    expect(await listTools(auth, session)).toEqual(toolsFor("coop").sort());
    expect(await listTools(auth, session)).toEqual(
      ["annotate_lead", "claim_lead", "export_leads_csv", "list_warm_leads", "mark_recommended_action", "ping", "reach_out_list",
        "recommended_actions", "scoreboard_summary"]);
    for (const [name, args] of Object.entries({ ...ADMIN_CALLS, ...OPS_CALLS })) {
      const r = await call(auth, session, name, args);
      expect(r.isError, name).toBe(true);
    }
    // Nothing was written by any of them.
    expect(await db.sql("select count(*)::int as n from newsletter_issues")).toEqual([{ n: 0 }]);
    expect(await db.sql("select count(*)::int as n from admin_actions")).toEqual([{ n: 0 }]);

    expect((await call(auth, session, "ping")).text).toMatch(/tier coop/);
    const leads = await call(auth, session, "list_warm_leads", {});
    expect(leads.isError).toBe(false);
    expect(leads.text).toContain("sam@example.test");
    const noted = await call(auth, session, "annotate_lead", { email: "sam@example.test", status: "prime_boulder", note: "Lives on Pearl St" });
    expect(noted.isError).toBe(false);
    expect(await db.sql("select author_member_id, note from lead_outreach_notes")).toEqual([{ author_member_id: 1, note: "Lives on Pearl St" }]);
    expect((await call(auth, session, "claim_lead", { email: "sam@example.test", action: "claim" })).text).toMatch(/Claimed/);
    expect((await call(auth, session, "export_leads_csv", {})).text).toMatch(/^name,email,status/);
  });

  it("every handler refuses a coop caller even when reached directly (a session opened before a demotion)", async () => {
    const coop: McpAuthInfo = { token: "t", clientId: "c", scopes: ["read", "billing", "migrate", "leads"], extra: { memberId: 3, email: "ada@example.test", isAdmin: false, isOpsAdmin: false, tier: "coop" } };
    const sb = db as never;
    const results = [
      await listMembersHandler(sb, coop, {}),
      await getMemberBillingHandler(sb, coop, { member_id: 5 }),
      await listOpenInvoicesHandler(sb, coop),
      await billingSummaryHandler(sb, coop),
      await voidStripeInvoiceHandler(sb, coop, { invoice_id: "in_1", reason: "test reason", confirm: true }),
      await cancelSubscriptionHandler(sb, coop, { member_id: 5, mode: "now", reason: "test reason", confirm: true }),
      await changeMemberPlanHandler(sb, coop, { member_id: 5, plan_key: "member_basic", confirm: true }),
      await listMigrationsHandler(coop),
      await runMigrationHandler(coop, "078_lead_outreach_and_mcp_scopes.sql"),
    ];
    for (const r of results) {
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/^Denied: .* is for RegenHub admins/);
    }

    // Over the wire: an ops admin opens the session, then a request comes with the same member's token demoted to coop.
    const ops = (await verifyAccessToken((await connect(3)).access_token))!;
    const session = await open(ops);
    const demoted: McpAuthInfo = { ...ops, extra: { ...ops.extra, tier: "coop" } };
    for (const [name, args] of Object.entries({ ...ADMIN_CALLS, ...OPS_CALLS })) {
      const r = await call(demoted, session, name, args);
      expect(r.isError, name).toBe(true);
      expect(r.text, name).toMatch(/^Denied: /);
    }
    expect(await db.sql("select count(*)::int as n from newsletter_issues")).toEqual([{ n: 0 }]);
  });

  it("a site admin without ops gets the admin tools and is refused every ops tool", async () => {
    const auth = (await verifyAccessToken((await connect(2)).access_token))!;
    expect(auth.extra.tier).toBe("admin");
    const session = await open(auth);
    const tools = await listTools(auth, session);
    for (const name of Object.keys(ADMIN_CALLS)) expect(tools).toContain(name);
    for (const name of Object.keys(OPS_CALLS)) {
      expect(tools).not.toContain(name);
      expect((await call(auth, session, name, OPS_CALLS[name])).isError, name).toBe(true);
    }
    expect((await call(auth, session, "list_members", {})).text).toMatch(/Jose Coop/);
    expect(await db.sql("select count(*)::int as n from admin_actions")).toEqual([{ n: 0 }]);
  });

  it("an ops admin sees every tool", async () => {
    const auth = (await verifyAccessToken((await connect(3)).access_token))!;
    const session = await open(auth);
    expect(await listTools(auth, session)).toEqual(Object.keys(TOOL_TIERS).sort());
  });

  // T-687: a co-op member marks recommended actions over the MCP (`write` scope), as on /admin.
  it("a co-op token marks a recommended action; not_relevant needs a reason; a read-only token is refused", async () => {
    const auth = (await verifyAccessToken((await connect(1)).access_token))!;
    const session = await open(auth);
    const mark = (args: Record<string, unknown>) =>
      call(auth, session, "mark_recommended_action", { id: "goal_pace_members", fingerprint: "3", ...args });

    for (const reason of [undefined, "", "   ", "no"]) {
      const r = await mark({ state: "not_relevant", ...(reason === undefined ? {} : { reason }) });
      expect(r.isError, String(reason)).toBe(true);
      expect(r.text).toMatch(/Say why it isn't relevant/);
    }
    expect(await db.sql("select count(*)::int as n from admin_actions")).toEqual([{ n: 0 }]);

    const ok = await mark({ state: "not_relevant", reason: "  We set this goal aside for winter  " });
    expect(ok.isError).toBe(false);
    expect(ok.text).toMatch(/Marked goal_pace_members not relevant \("We set this goal aside for winter"\)/);
    expect(await db.sql("select actor_member_id, action, target_id, payload from admin_actions")).toEqual([{
      actor_member_id: 1, action: "scoreboard_action_marked", target_id: "goal_pace_members",
      payload: { state: "not_relevant", fingerprint: "3", reason: "We set this goal aside for winter" },
    }]);

    // A token that asked for read only can't write, at any tier.
    const readOnly = (await verifyAccessToken((await connect(1, ["read"])).access_token))!;
    const s2 = await open(readOnly);
    expect(await listTools(readOnly, s2)).toContain("mark_recommended_action");
    const refused = await call(readOnly, s2, "mark_recommended_action", { id: "goal_pace_members", fingerprint: "3", state: "done" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/requires the "write" scope/);
    expect(await db.sql("select count(*)::int as n from admin_actions")).toEqual([{ n: 1 }]);
    await db.exec("delete from admin_actions");
  });
});
