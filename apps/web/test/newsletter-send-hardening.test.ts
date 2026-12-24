/**
 * Sending an issue on a real Postgres (every migration), through the real email path, with SES faked at the network:
 * stuck rows don't hold up people still waiting, suppressed ones cost no time, and every copy can be unsubscribed from
 * by the mail app.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "./pgDb";
import { fakeSes, unclear } from "./support/cronMail";
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
import { createServiceClient } from "@/lib/supabase/admin";
import { unsubscribeUrl } from "@/lib/newsletter";
import { sendBatch, SES_RATE_DELAY_MS } from "@/lib/newsletterSend";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
let db: PgDb;
let ses: ReturnType<typeof fakeSes>;
/** PostgREST returns this function's jsonb rows bare; the harness names the column. */
const client = () => new Proxy(db, {
  get: (t, k) => k !== "rpc" ? (t as never)[k] : async (name: string, args?: Record<string, unknown>) => {
    const r = await t.rpc(name, args);
    return name === "newsletter_begin_run" && Array.isArray(r.data) ? { ...r, data: r.data.map((row: Record<string, unknown>) => row[name]) } : r;
  },
});
const newIssue = async (key: string) => (await db.sql<{ id: number }>(
  `insert into newsletter_issues (issue_key, subject, markdown_body, status, delivery_snapshot) values ($1, 'News', 'Hi', 'sending',
   jsonb_build_object('subject', 'News', 'markdown_body', 'Hi', 'site_url', 'https://regenhub.test', 'issue_key', $1::text)) returning id`, [key]))[0].id;
const batch = (id: number, limit?: number) => sendBatch(client() as never, id, { markdown: "Hi", subject: "News", siteUrl: "https://regenhub.test", limit });
const statuses = async (id: number) => Object.fromEntries((await db.sql<{ status: string; n: number }>(
  "select status, count(*)::int n from newsletter_sends where issue_id = $1 group by 1", [id])).map((r) => [r.status, r.n]));

beforeAll(async () => { db = await makePgDb(); });
afterAll(async () => { await db.close(); });
beforeEach(() => { ses = fakeSes(); vi.mocked(createServiceClient).mockReturnValue(client() as never); vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("sendBatch on SES", () => {
  it("120 rows stuck at sending, all older, don't keep the people still waiting from being mailed", async () => {
    const id = await newIssue("starve");
    // Claimed a minute ago by a run that died: not stale yet, so nothing can be done with them now.
    await db.sql(`insert into newsletter_sends (issue_id, email, status, claim_token, claimed_at, first_attempt_at, payload)
      select $1, 's' || g || '@example.test', 'sending', gen_random_uuid(), now() - interval '1 minute', now() - interval '1 minute', '{}'::jsonb from generate_series(1, 120) g`, [id]);
    await db.sql("insert into newsletter_sends (issue_id, email, status) values ($1, 'wait1@example.test', 'pending'), ($1, 'wait2@example.test', 'pending')", [id]);
    expect(await batch(id)).toMatchObject({ processed: 2, sent: 2 });
    expect(ses.mails.map((m) => m.to)).toEqual(["wait1@example.test", "wait2@example.test"]);
  });

  it("each copy carries its reader's own one-click unsubscribe headers", async () => {
    const id = await newIssue("headers");
    await db.sql("insert into newsletter_sends (issue_id, email, status) values ($1, 'sam@example.test', 'pending')", [id]);
    await batch(id);
    expect(ses.mails[0].headers).toEqual({
      "List-Unsubscribe": `<${unsubscribeUrl("sam@example.test", "https://regenhub.test")}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
  });

  it("an unclear answer goes to review at once, and no later batch sends it again", async () => {
    const id = await newIssue("unclear");
    await db.sql("insert into newsletter_sends (issue_id, email, status) values ($1, 'maybe@example.test', 'pending')", [id]);
    ses.answer = unclear;
    expect(await batch(id)).toMatchObject({ sent: 0, failed: 0 });
    expect(await statuses(id)).toEqual({ needs_review: 1 });
    ses.answer = null;
    await batch(id);
    expect(ses.mails).toHaveLength(1);
  });

  it("people suppressed since Prepare are skipped without a request, a pause or a place in the count", async () => {
    const id = await newIssue("suppressed");
    await db.sql("insert into email_suppressions (email, reason) select 'gone' || g || '@example.test', 'bounce' from generate_series(1, 8) g");
    await db.sql("insert into newsletter_sends (issue_id, email, status) select $1, 'gone' || g || '@example.test', 'pending' from generate_series(1, 8) g", [id]);
    await db.sql("insert into newsletter_sends (issue_id, email, status) values ($1, 'here@example.test', 'pending')", [id]);
    const pauses = vi.spyOn(globalThis, "setTimeout");
    expect(await batch(id)).toMatchObject({ processed: 1, sent: 1, failed: 0 });
    expect(pauses.mock.calls.filter(([, ms]) => ms === SES_RATE_DELAY_MS)).toHaveLength(1);
    expect(await statuses(id)).toEqual({ skipped: 8, sent: 1 });
    expect(ses.mails.map((m) => m.to)).toEqual(["here@example.test"]);
  });
});
