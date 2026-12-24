/** Prepare, on a real Postgres: who ends up in the queue, and what it refuses. */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "../../../../../../test/pgDb";
vi.mock("@/lib/admin", () => ({ requireAdmin: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
import { requireAdmin } from "@/lib/admin";
import { createServiceClient } from "@/lib/supabase/admin";
import { GET as status } from "../status/route";
import { POST as send } from "../send/route";
import { POST } from "./route";

let db: PgDb;
const call = async (handler: (request: Request) => Promise<Response>, body: unknown) => {
  const res = await handler(new Request("https://regenhub.test/x", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, body: await res.json() };
};
const issue = async (key: string, state = "draft") => (await db.sql<{ id: number }>(
  "insert into newsletter_issues (issue_key, subject, markdown_body, status) values ($1, 'S', 'B', $2) returning id", [key, state]))[0].id;

beforeAll(async () => {
  db = await makePgDb();
  await db.exec(`
    insert into members (name, email) values ('Ana', ' Ana@Example.test '), ('Ben', ' Ben@example.test'), ('Bo', 'bounced@example.test');
    insert into interests (name, email) values ('Ana again', 'ana@example.test'), ('Cy', 'cy@example.test');
    insert into email_unsubscribes (email) values ('ben@example.test');
    insert into email_suppressions (email, reason) values ('bounced@example.test', 'bounce');`);
}, 120_000);
afterAll(async () => { await db.close(); });
beforeEach(() => {
  vi.mocked(createServiceClient).mockReturnValue(db as never);
  vi.mocked(requireAdmin).mockResolvedValue({ id: "u" } as never);
});

it("queues each person once by their plain address, without the unsubscribed or the bounced; twice is the same", async () => {
  const id = await issue("p1");
  expect(await call(POST, { issue_id: id })).toEqual({ status: 200, body: { audience: 2, total: 2 } });
  expect((await call(POST, { issue_id: id })).body).toEqual({ audience: 2, total: 2 });
  expect((await db.sql<{ email: string }>("select email from newsletter_sends where issue_id = $1 order by email", [id])).map((r) => r.email))
    .toEqual(["ana@example.test", "cy@example.test"]);
});

it.each([undefined, null, 0, -1, 1.5, "abc", "1; drop", {}, 1e30])("issue_id %j is a 400 on prepare, send and status, before the database", async (bad) => {
  vi.mocked(createServiceClient).mockClear();
  expect((await call(POST, { issue_id: bad })).status).toBe(400);
  expect((await call(send, { issue_id: bad })).status).toBe(400);
  expect((await status(new Request(`https://regenhub.test/x?issue_id=${encodeURIComponent(String(bad))}`))).status).toBe(400);
  expect(createServiceClient).not.toHaveBeenCalled();
});

it("a missing issue is a 404; one that has started sending or gone is a 409; a non-admin is a 403", async () => {
  expect((await call(POST, { issue_id: 999_999 })).status).toBe(404);
  expect((await call(POST, { issue_id: await issue("p2", "sent") })).status).toBe(409);
  const frozen = await issue("p3");
  await db.sql(`update newsletter_issues set delivery_snapshot = '{"subject":"S"}' where id = $1`, [frozen]);
  expect((await call(POST, { issue_id: frozen })).status).toBe(409);
  vi.mocked(requireAdmin).mockResolvedValue(null as never);
  expect((await call(POST, { issue_id: 1 })).status).toBe(403);
});

it("frozen between the check and the write (someone pressed Send) is still a 409", async () => {
  const id = await issue("p4");
  db.beforeNextWrite("rpc:newsletter_prepare", () => db.sql(`update newsletter_issues set status = 'sending', delivery_snapshot = '{"subject":"S"}' where id = $1`, [id]));
  expect((await call(POST, { issue_id: id })).status).toBe(409);
});
