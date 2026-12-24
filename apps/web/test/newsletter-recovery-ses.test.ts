/**
 * Migration 082 & T-660 end-to-end on real Postgres (PGlite, every migration applied):
 *  - SES (`p_idempotent => false`) moves an already-dispatched `sending` row whose 15-minute claim expired straight to
 *    `needs_review` instead of waiting 23 hours, while keeping Resend's 23-hour replay window intact.
 *  - `GET /api/admin/newsletter/status` returns `review_rows` for `needs_review`, `unknown`, and stale `sending` (>15m)
 *    rows while excluding fresh `sending` (<=15m) and `sent` rows.
 *  - `POST /api/admin/newsletter/recover` supports `skip` (transitions issue to `sent` once drained) and `retry`
 *    (resets only targeted recoverable rows back to `pending`, clearing claim & dispatch provenance, never touching
 *    already-`sent` rows), refuses during an active run (409), and audits in `admin_actions`.
 *  - Before migration 082 runs, `/api/admin/newsletter/recover` answers 503 cleanly.
 *  - `readEmailAnalytics` enriches bounce/complaint/suppression addresses with person names, member links, and
 *    role/source badges across `members`, `applications`, `free_day_claims`, and `interests`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "./pgDb";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
const authState = vi.hoisted(() => ({
  adminMember: { user: { id: "u-admin", email: "admin@example.test" }, member: { id: 1, name: "Robin Admin", canApprove: true } } as {
    user: { id: string; email: string };
    member: { id: number; name: string; canApprove: boolean };
  } | null,
  idempotent: false,
}));
vi.mock("@/lib/admin", () => ({
  requireAdmin: vi.fn(async () => authState.adminMember?.user ?? null),
  requireAdminMember: vi.fn(async () => authState.adminMember),
}));
const mail = vi.hoisted(() => ({
  calls: [] as string[],
  next: null as null | (() => { ok: boolean; id?: string; ambiguous?: boolean; rateLimited: boolean; quotaExceeded: boolean; error?: string }),
}));
vi.mock("@/lib/email", () => ({
  sendEmailDetailed: vi.fn(async (p: { to: string }) => {
    mail.calls.push(p.to);
    return mail.next ? mail.next() : { ok: true, id: `ses-${mail.calls.length}`, rateLimited: false, quotaExceeded: false };
  }),
  providerIsIdempotent: () => authState.idempotent,
  UNCONFIRMED_NO_DEDUPE: "Not confirmed by the mail service",
}));

import { createServiceClient } from "@/lib/supabase/admin";
import { sendBatch } from "@/lib/newsletterSend";
import { GET as statusGET } from "@/app/api/admin/newsletter/status/route";
import { POST as recoverPOST } from "@/app/api/admin/newsletter/recover/route";
import { readEmailAnalytics } from "@/lib/emailAnalyticsData";

function wrapClient(db: PgDb) {
  return new Proxy(db, {
    get: (t, k) =>
      k !== "rpc"
        ? (t as never)[k]
        : async (name: string, args?: Record<string, unknown>) => {
            const r = await t.rpc(name, args);
            return name === "newsletter_begin_run" && Array.isArray(r.data)
              ? { ...r, data: r.data.map((row: Record<string, unknown>) => row[name]) }
              : r;
          },
  });
}

describe("Migration 082 & newsletter recovery (real Postgres)", () => {
  let db: PgDb;
  let client: ReturnType<typeof wrapClient>;
  let adminMemberId = 0;
  let mayaMemberId = 0;
  let danMemberId = 0;

  beforeAll(async () => {
    db = await makePgDb();
    client = wrapClient(db);
    vi.mocked(createServiceClient).mockReturnValue(client as never);
    const insertedMembers = await db.sql<{ id: number; email: string }>(`
      insert into members (name, email, member_type, is_admin, disabled) values
        ('Robin Admin', 'admin@example.test', 'cold_desk', true, false),
        ('Maya Member', 'Maya@Example.test', 'hot_desk', false, false),
        ('Dan Disabled', 'dan@example.test', 'day_pass', false, true)
      returning id, email`);
    adminMemberId = insertedMembers.find((m) => m.email === "admin@example.test")!.id;
    mayaMemberId = insertedMembers.find((m) => m.email === "Maya@Example.test")!.id;
    danMemberId = insertedMembers.find((m) => m.email === "dan@example.test")!.id;
    await db.exec(`
      insert into applications (name, email, status) values
        ('Alex Applicant', 'alex@example.test', 'pending'),
        ('Maya Duplicate', 'maya@example.test', 'approved');
      insert into free_day_claims (name, email, claimed_date, status) values
        ('Fran Freeday', 'fran@example.test', current_date, 'pending');
      insert into interests (name, email) values
        ('Sam StayInTouch', 'sam@example.test');
    `);
  });

  afterAll(async () => {
    await db?.close();
  });

  beforeEach(() => {
    vi.mocked(createServiceClient).mockReturnValue(client as never);
    authState.adminMember = { user: { id: "u-admin", email: "admin@example.test" }, member: { id: adminMemberId, name: "Robin Admin", canApprove: true } };
    authState.idempotent = false;
    mail.calls.length = 0;
    mail.next = null;
  });

  it("SES moves an expired dispatched `sending` row straight to `needs_review` after 15m in SQL, never replaying it", async () => {
    const [{ id: issueId }] = await db.sql<{ id: number }>(
      `insert into newsletter_issues (issue_key, subject, markdown_body, status, delivery_snapshot)
       values ('2026-W82-1', 'SES Test', 'Body', 'sending', '{"subject":"SES Test","markdown_body":"Body","issue_key":"2026-W82-1","site_url":"https://regenhub.xyz"}'::jsonb)
       returning id`,
    );
    const [{ id: sendId }] = await db.sql<{ id: number }>(
      `insert into newsletter_sends (issue_id, email, name, status, claim_token, claimed_at, first_attempt_at, dispatched_at, last_error, payload)
       values ($1, 'stuck@example.test', 'Stuck Person', 'sending', '00000000-0000-4000-8000-000000000001',
               now() - interval '20 minutes', now() - interval '20 minutes', now() - interval '20 minutes',
               'SES request failed: TimeoutError', '{"to":"stuck@example.test"}'::jsonb)
       returning id`,
      [issueId],
    );

    const res = await sendBatch(client as never, issueId, {
      markdown: "Body",
      subject: "SES Test",
      siteUrl: "https://regenhub.xyz",
      limit: 10,
    });
    expect(res.processed).toBe(0);
    expect(mail.calls).toEqual([]);

    const [row] = await db.sql<{ status: string; last_error: string }>(
      "select status, last_error from newsletter_sends where id = $1",
      [sendId],
    );
    expect(row.status).toBe("needs_review");
    expect(row.last_error).toBe("SES request failed: TimeoutError");
  });

  it("direct SQL update cannot tamper with first_attempt_at (dispatch provenance guard stays intact)", async () => {
    const [{ id: issueId }] = await db.sql<{ id: number }>(
      `insert into newsletter_issues (issue_key, subject, markdown_body, status, delivery_snapshot)
       values ('2026-W82-2', 'Guard', 'Body', 'sending', '{"subject":"Guard","markdown_body":"Body","issue_key":"2026-W82-2","site_url":"https://regenhub.xyz"}'::jsonb)
       returning id`,
    );
    const [{ id: sendId }] = await db.sql<{ id: number }>(
      `insert into newsletter_sends (issue_id, email, status, first_attempt_at, payload)
       values ($1, 'immutable@example.test', 'needs_review', now() - interval '1 hour', '{"to":"immutable@example.test"}'::jsonb)
       returning id`,
      [issueId],
    );
    await expect(
      db.sql("update newsletter_sends set status = 'pending', first_attempt_at = null where id = $1", [sendId]),
    ).rejects.toThrow(/Newsletter dispatch provenance is immutable/);
  });

  it("status surfaces needs_review/unknown/stale-sending rows, and recover skip drains issue to sent with audit log", async () => {
    const [{ id: issueId }] = await db.sql<{ id: number }>(
      `insert into newsletter_issues (issue_key, subject, markdown_body, status, delivery_snapshot)
       values ('2026-W82-3', 'Skip Flow', 'Body', 'sending', '{"subject":"Skip Flow","markdown_body":"Body","issue_key":"2026-W82-3","site_url":"https://regenhub.xyz"}'::jsonb)
       returning id`,
    );
    const rows = await db.sql<{ id: number; email: string }>(
      `insert into newsletter_sends (issue_id, email, name, status, claimed_at, first_attempt_at, last_error, sent_at) values
         ($1, 'already@example.test', 'Already Sent', 'sent', now() - interval '30 minutes', now() - interval '30 minutes', null, now() - interval '30 minutes'),
         ($1, 'review@example.test', 'Review Person', 'needs_review', now() - interval '25 minutes', now() - interval '25 minutes', 'TimeoutError', null),
         ($1, 'unknown@example.test', 'Unknown Person', 'unknown', now() - interval '25 minutes', now() - interval '25 minutes', 'Ambiguous', null),
         ($1, 'stale@example.test', 'Stale Person', 'sending', now() - interval '20 minutes', now() - interval '20 minutes', 'Hung worker', null),
         ($1, 'fresh@example.test', 'Fresh Person', 'sending', now() - interval '2 minutes', now() - interval '2 minutes', null, null)
       returning id, email`,
      [issueId],
    );
    const idOf = (email: string) => rows.find((r) => r.email === email)!.id;

    // GET /status lists review, unknown, and stale sending (>15m), but NOT fresh sending (<=15m) or sent.
    const stRes = await statusGET(new Request(`http://localhost/api/admin/newsletter/status?issue_id=${issueId}`));
    expect(stRes.status).toBe(200);
    const st = (await stRes.json()) as { review_rows: { id: number; email: string; stale: boolean }[] };
    expect(st.review_rows.map((r) => [r.email, r.stale])).toEqual([
      ["review@example.test", false],
      ["unknown@example.test", false],
      ["stale@example.test", true],
    ]);

    // Mark fresh row sent so only the 3 recoverable rows block completion.
    await db.sql("update newsletter_sends set status = 'sent', sent_at = now() where id = $1", [idOf("fresh@example.test")]);

    // Skip one row first: issue stays `sending` because 2 recoverable rows remain.
    const skipOneRes = await recoverPOST(new Request("http://localhost/api/admin/newsletter/recover", {
      method: "POST",
      body: JSON.stringify({ issue_id: issueId, send_ids: [idOf("review@example.test"), idOf("already@example.test")], action: "skip" }),
    }));
    expect(skipOneRes.status).toBe(200);
    const skipOne = (await skipOneRes.json()) as { recovered: number; recovered_ids: number[]; issue_status: string; review_rows: { email: string }[] };
    expect(skipOne.recovered).toBe(1);
    expect(skipOne.recovered_ids).toEqual([idOf("review@example.test")]);
    expect(skipOne.issue_status).toBe("sending");
    expect(skipOne.review_rows.map((r) => r.email)).toEqual(["unknown@example.test", "stale@example.test"]);

    // Already-sent row is untouched!
    const [alreadyRow] = await db.sql<{ status: string }>("select status from newsletter_sends where id = $1", [idOf("already@example.test")]);
    expect(alreadyRow.status).toBe("sent");

    // Skip remaining rows (omit send_ids): issue transitions to `sent`!
    const skipRestRes = await recoverPOST(new Request("http://localhost/api/admin/newsletter/recover", {
      method: "POST",
      body: JSON.stringify({ issue_id: issueId, action: "skip" }),
    }));
    expect(skipRestRes.status).toBe(200);
    const skipRest = (await skipRestRes.json()) as { recovered: number; issue_status: string; review_rows: unknown[] };
    expect(skipRest.recovered).toBe(2);
    expect(skipRest.issue_status).toBe("sent");
    expect(skipRest.review_rows).toEqual([]);

    const [issueAfter] = await db.sql<{ status: string; recipients_count: number; sent_count: number }>(
      "select status, recipients_count, sent_count from newsletter_issues where id = $1",
      [issueId],
    );
    expect(issueAfter).toEqual({ status: "sent", recipients_count: 2, sent_count: 2 });

    // Audit trail logged in admin_actions.
    const audits = await db.sql<{ actor_member_id: number; action: string; target_id: string }>(
      "select actor_member_id, action, target_id from admin_actions where target_table = 'newsletter_issues' and target_id = $1 order by id",
      [String(issueId)],
    );
    expect(audits).toEqual([
      { actor_member_id: adminMemberId, action: "newsletter_sends_skipped", target_id: String(issueId) },
      { actor_member_id: adminMemberId, action: "newsletter_sends_skipped", target_id: String(issueId) },
    ]);
  });

  it("recover retry resets only targeted needs_review/unknown rows (never touching sent rows) and next sendBatch delivers them", async () => {
    const [{ id: issueId }] = await db.sql<{ id: number }>(
      `insert into newsletter_issues (issue_key, subject, markdown_body, status, delivery_snapshot)
       values ('2026-W82-4', 'Retry Flow', 'Body', 'sending', '{"subject":"Retry Flow","markdown_body":"Body","issue_key":"2026-W82-4","site_url":"https://regenhub.xyz"}'::jsonb)
       returning id`,
    );
    const rows = await db.sql<{ id: number; email: string }>(
      `insert into newsletter_sends (issue_id, email, name, status, claim_token, claimed_at, first_attempt_at, last_error, sent_at, payload) values
         ($1, 'sent-ok@example.test', 'Sent Ok', 'sent', null, null, now() - interval '2 days', null, now() - interval '2 days', '{"to":"sent-ok@example.test"}'::jsonb),
         ($1, 'retry-me@example.test', 'Retry Me', 'needs_review', '00000000-0000-4000-8000-000000000002', now() - interval '2 days', now() - interval '2 days', 'Timeout', null, '{"from":"hello@regenhub.xyz","replyTo":"hello@regenhub.xyz","to":"retry-me@example.test","subject":"Retry Flow","html":"<p>Body</p>","text":"Body"}'::jsonb),
         ($1, 'keep-review@example.test', 'Keep Review', 'unknown', null, now() - interval '2 days', now() - interval '2 days', 'Unknown', null, '{"to":"keep-review@example.test"}'::jsonb)
       returning id, email`,
      [issueId],
    );
    const idOf = (email: string) => rows.find((r) => r.email === email)!.id;

    // Pass both sent-ok and retry-me in send_ids: ONLY retry-me is reset!
    const retryRes = await recoverPOST(new Request("http://localhost/api/admin/newsletter/recover", {
      method: "POST",
      body: JSON.stringify({ issue_id: issueId, send_ids: [idOf("sent-ok@example.test"), idOf("retry-me@example.test")], action: "retry" }),
    }));
    expect(retryRes.status).toBe(200);
    const retryJson = (await retryRes.json()) as { recovered: number; recovered_ids: number[]; issue_status: string };
    expect(retryJson.recovered).toBe(1);
    expect(retryJson.recovered_ids).toEqual([idOf("retry-me@example.test")]);
    expect(retryJson.issue_status).toBe("sending");

    const afterReset = await db.sql<{ email: string; status: string; claim_token: string | null; claimed_at: string | null; first_attempt_at: string | null }>(
      "select email, status, claim_token, claimed_at, first_attempt_at from newsletter_sends where issue_id = $1 order by id",
      [issueId],
    );
    expect(afterReset).toEqual([
      expect.objectContaining({ email: "sent-ok@example.test", status: "sent" }),
      { email: "retry-me@example.test", status: "pending", claim_token: null, claimed_at: null, first_attempt_at: null },
      expect.objectContaining({ email: "keep-review@example.test", status: "unknown" }),
    ]);

    // Next sendBatch delivers retry-me cleanly (even though its old first_attempt_at was > 23h ago!).
    const batch = await sendBatch(client as never, issueId, {
      markdown: "Body",
      subject: "Retry Flow",
      siteUrl: "https://regenhub.xyz",
      limit: 10,
    });
    expect(batch.sent).toBe(1);
    expect(mail.calls).toEqual(["retry-me@example.test"]);

    const [audit] = await db.sql<{ action: string; actor_member_id: number }>(
      "select action, actor_member_id from admin_actions where target_table = 'newsletter_issues' and target_id = $1",
      [String(issueId)],
    );
    expect(audit).toEqual({ action: "newsletter_sends_retried", actor_member_id: adminMemberId });
  });

  it("refuses recovery with 409 while an active send run holds the issue lease", async () => {
    const [{ id: issueId }] = await db.sql<{ id: number }>(
      `insert into newsletter_issues (issue_key, subject, markdown_body, status, delivery_snapshot, run_token, run_claimed_at)
       values ('2026-W82-5', 'Active Run', 'Body', 'sending', '{"subject":"Active Run","markdown_body":"Body","issue_key":"2026-W82-5","site_url":"https://regenhub.xyz"}'::jsonb,
               '00000000-0000-4000-8000-000000000099', now())
       returning id`,
    );
    await db.sql(
      `insert into newsletter_sends (issue_id, email, status) values ($1, 'wait@example.test', 'needs_review')`,
      [issueId],
    );
    const res = await recoverPOST(new Request("http://localhost/api/admin/newsletter/recover", {
      method: "POST",
      body: JSON.stringify({ issue_id: issueId, action: "skip" }),
    }));
    expect(res.status).toBe(409);
  });

  it("refuses Retry from a stale page with 409 while another admin's send holds the lease, and allows it once the lease is 15 minutes old", async () => {
    const [{ id: issueId }] = await db.sql<{ id: number }>(
      `insert into newsletter_issues (issue_key, subject, markdown_body, status, delivery_snapshot, run_token, run_claimed_at)
       values ('2026-W82-9', 'Stale Page', 'Body', 'sending', '{"subject":"Stale Page","markdown_body":"Body","issue_key":"2026-W82-9","site_url":"https://regenhub.xyz"}'::jsonb,
               '00000000-0000-4000-8000-000000000098', now() - interval '14 minutes')
       returning id`,
    );
    const [{ id: sendId }] = await db.sql<{ id: number }>(
      `insert into newsletter_sends (issue_id, email, status, first_attempt_at, dispatched_at, last_error)
       values ($1, 'stale@example.test', 'needs_review', now() - interval '20 minutes', now() - interval '20 minutes', 'unclear')
       returning id`,
      [issueId],
    );
    const retry = () => recoverPOST(new Request("http://localhost/api/admin/newsletter/recover", {
      method: "POST",
      body: JSON.stringify({ issue_id: issueId, action: "retry", send_ids: [sendId] }),
    }));
    const row = async () => (await db.sql<{ status: string; dispatched: boolean; last_error: string | null }>(
      `select status, dispatched_at is not null as dispatched, last_error from newsletter_sends where id = $1`, [sendId]))[0];

    const refused = await retry();
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toBe("This issue is currently sending — wait for the active send to finish before retrying.");
    // Nothing moved, nothing audited: the live send can't meet a row reset under it.
    expect(await row()).toEqual({ status: "needs_review", dispatched: true, last_error: "unclear" });
    expect(await db.sql(`select 1 from admin_actions where action = 'newsletter_sends_retried' and target_id = $1`, [String(issueId)])).toEqual([]);

    // The lease has run out (the send died or finished long ago): Retry goes through.
    await db.sql(`update newsletter_issues set run_claimed_at = now() - interval '16 minutes' where id = $1`, [issueId]);
    const ok = await retry();
    expect(ok.status).toBe(200);
    expect((await ok.json()).recovered).toBe(1);
    expect((await row()).status).toBe("pending");
  });

  it("refuses to recover a draft: its status and rows stay as they were", async () => {
    const [{ id: issueId }] = await db.sql<{ id: number }>(
      `insert into newsletter_issues (issue_key, subject, markdown_body, status)
       values ('2026-W82-6', 'Draft', 'Body', 'draft') returning id`,
    );
    await db.sql(`insert into newsletter_sends (issue_id, email, status) values ($1, 'draft@example.test', 'pending')`, [issueId]);
    const res = await recoverPOST(new Request("http://localhost/api/admin/newsletter/recover", {
      method: "POST",
      body: JSON.stringify({ issue_id: issueId, action: "skip" }),
    }));
    expect(res.status).toBe(409);
    const [issue] = await db.sql<{ status: string }>("select status from newsletter_issues where id = $1", [issueId]);
    expect(issue.status).toBe("draft");
    const [{ n }] = await db.sql<{ n: number }>(
      "select count(*)::int as n from admin_actions where target_table = 'newsletter_issues' and target_id = $1", [String(issueId)]);
    expect(n).toBe(0);
  });

  it("never retries a stale `sending` row that was dispatched (it may still be in flight), but can skip it", async () => {
    const [{ id: issueId }] = await db.sql<{ id: number }>(
      `insert into newsletter_issues (issue_key, subject, markdown_body, status, delivery_snapshot)
       values ('2026-W82-7', 'In flight', 'Body', 'sending', '{"subject":"In flight","markdown_body":"Body","issue_key":"2026-W82-7","site_url":"https://regenhub.xyz"}'::jsonb)
       returning id`,
    );
    const [{ id: sendId }] = await db.sql<{ id: number }>(
      `insert into newsletter_sends (issue_id, email, status, claim_token, claimed_at, first_attempt_at, dispatched_at, payload)
       values ($1, 'flight@example.test', 'sending', '00000000-0000-4000-8000-000000000007',
               now() - interval '20 minutes', now() - interval '20 minutes', now() - interval '20 minutes', '{"to":"flight@example.test"}'::jsonb)
       returning id`,
      [issueId],
    );
    const post = (action: string) => recoverPOST(new Request("http://localhost/api/admin/newsletter/recover", {
      method: "POST",
      body: JSON.stringify({ issue_id: issueId, action, send_ids: [sendId] }),
    }));
    const retry = await post("retry");
    expect(retry.status).toBe(200);
    // Said plainly: one row was asked for and left alone, so the page can explain why nothing changed.
    expect(await retry.json()).toMatchObject({ recovered: 0, not_retried: 1 });
    const [still] = await db.sql<{ status: string; first_attempt_at: string | null }>(
      "select status, first_attempt_at from newsletter_sends where id = $1", [sendId]);
    expect(still.status).toBe("sending");
    expect(still.first_attempt_at).not.toBeNull();

    const skip = await post("skip");
    expect(((await skip.json()) as { recovered: number; issue_status: string })).toMatchObject({ recovered: 1, issue_status: "sent" });
  });

  it("readEmailAnalytics enriches bounces and suppressions across members, applications, free_day_claims, and interests", async () => {
    const nowIso = "2026-12-10T15:00:00.000Z";
    await db.sql(
      `insert into email_events (sns_message_id, provider_id, event_type, recipient_email, kind, occurred_at, bounce_type, raw_summary) values
         ('m-maya', 'p1', 'bounce', 'maya@example.test', 'newsletter', $1, 'Permanent', '{"diagnostic":"550 user unknown"}'::jsonb),
         ('m-alex', 'p2', 'bounce', 'alex@example.test', 'newsletter', $1, 'Permanent', '{"diagnostic":"550 invalid"}'::jsonb),
         ('m-fran', 'p3', 'complaint', 'fran@example.test', 'newsletter', $1, null, '{"feedback_type":"abuse"}'::jsonb),
         ('m-sam', 'p4', 'bounce', 'sam@example.test', 'newsletter', $1, 'Permanent', '{"diagnostic":"550 dead"}'::jsonb),
         ('m-unk', 'p5', 'bounce', 'nobody@example.test', 'newsletter', $1, 'Permanent', '{"diagnostic":"550 nope"}'::jsonb)`,
      [nowIso],
    );
    await db.sql(
      `insert into email_suppressions (email, reason, detail, created_at) values
         ('dan@example.test', 'bounce', '550 disabled', $1),
         ('maya@example.test', 'bounce', '550 user unknown', $1)`,
      [nowIso],
    );

    const analytics = await readEmailAnalytics(client as never, new Date("2026-12-11T00:00:00Z"));
    if (analytics.state !== "ok") throw new Error(`unexpected state: ${analytics.state}`);

    const probByEmail = new Map(analytics.problems.map((p) => [p.email, p]));
    expect(probByEmail.get("maya@example.test")?.person).toMatchObject({
      name: "Maya Member",
      source: "member",
      sourceLabel: "Member",
      memberId: mayaMemberId,
    });
    expect(probByEmail.get("maya@example.test")?.bounceType).toBe("Permanent");
    expect(probByEmail.get("alex@example.test")?.person).toMatchObject({
      name: "Alex Applicant",
      source: "application",
      sourceLabel: "Application",
      memberId: null,
    });
    expect(probByEmail.get("fran@example.test")?.person).toMatchObject({
      name: "Fran Freeday",
      source: "free_day",
      sourceLabel: "Free day",
      memberId: null,
    });
    expect(probByEmail.get("sam@example.test")?.person).toMatchObject({
      name: "Sam StayInTouch",
      source: "interest",
      sourceLabel: "Stay in touch",
      memberId: null,
    });
    expect(probByEmail.get("nobody@example.test")?.person).toMatchObject({
      name: null,
      source: "unknown",
      sourceLabel: "Unknown",
      memberId: null,
    });

    const supByEmail = new Map(analytics.suppressions.map((s) => [s.email, s]));
    expect(supByEmail.get("dan@example.test")?.person).toMatchObject({
      name: "Dan Disabled",
      source: "disabled_member",
      sourceLabel: "Disabled member",
      memberId: danMemberId,
    });
    expect(supByEmail.get("maya@example.test")?.person).toMatchObject({
      name: "Maya Member",
      source: "member",
      memberId: mayaMemberId,
    });
  });

  it("before migration 082 runs, /api/admin/newsletter/recover answers 503 cleanly", async () => {
    const pre082 = await makePgDb({ before: "082" });
    try {
      const preClient = wrapClient(pre082);
      vi.mocked(createServiceClient).mockReturnValue(preClient as never);
      const [{ id: issueId }] = await pre082.sql<{ id: number }>(
        `insert into newsletter_issues (issue_key, subject, markdown_body, status) values ('2026-W81', 'Pre 082', 'Body', 'sending') returning id`,
      );
      const res = await recoverPOST(new Request("http://localhost/api/admin/newsletter/recover", {
        method: "POST",
        body: JSON.stringify({ issue_id: issueId, action: "skip" }),
      }));
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: string }).error).toMatch(/082/);
    } finally {
      await pre082.close();
    }
  });
});
