/** "Mail again", on a real Postgres. */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "../../../../../../test/pgDb";
vi.mock("@/lib/admin", () => ({ requireAdminMember: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
import { requireAdminMember } from "@/lib/admin";
import { createServiceClient } from "@/lib/supabase/admin";
import { DELETE } from "./route";

let db: PgDb;
let adminId: number;
const del = async (body: unknown) => (await DELETE(new Request("https://regenhub.test/x", { method: "DELETE", body: typeof body === "string" ? body : JSON.stringify(body) }))).status;
const held = async () => (await db.sql<{ email: string }>("select email from email_suppressions order by email")).map((r) => r.email);

beforeAll(async () => {
  db = await makePgDb();
  [{ id: adminId }] = await db.sql<{ id: number }>("insert into members (name, email, is_admin) values ('Robin', 'robin@example.test', true) returning id");
}, 120_000);
afterAll(async () => { await db.close(); });
beforeEach(async () => {
  vi.mocked(createServiceClient).mockReturnValue(db as never);
  vi.mocked(requireAdminMember).mockResolvedValue({ user: { id: "u" }, member: { id: adminId } } as never);
  await db.exec(`delete from email_suppressions; delete from admin_actions;
    insert into email_suppressions (email, reason, detail) values ('sam@example.test', 'bounce', 'mailbox full'), ('ana@example.test', 'complaint', null)`);
});

it("removes that one address, however it's typed, and records who did it and why it was held", async () => {
  expect(await del({ email: " Sam@Example.test " })).toBe(200);
  expect(await held()).toEqual(["ana@example.test"]);
  expect(await db.sql("select actor_member_id, action, target_id, payload from admin_actions")).toEqual([
    { actor_member_id: adminId, action: "email_suppression_removed", target_id: "sam@example.test", payload: { reason: "bounce", detail: "mailbox full" } }]);
  expect(await del({ email: "sam@example.test" })).toBe(404);
  expect(await db.sql("select 1 from admin_actions")).toHaveLength(1);
});

it("no address, a non-text one, one over 320 characters or a broken body is a 400; a non-admin is a 403; nothing changes", async () => {
  for (const body of [{}, { email: "  " }, { email: 7 }, { email: `${"a".repeat(320)}@example.test` }, "{nope"]) expect(await del(body)).toBe(400);
  vi.mocked(requireAdminMember).mockResolvedValue(null as never);
  expect(await del({ email: "sam@example.test" })).toBe(403);
  expect(await held()).toEqual(["ana@example.test", "sam@example.test"]);
});
