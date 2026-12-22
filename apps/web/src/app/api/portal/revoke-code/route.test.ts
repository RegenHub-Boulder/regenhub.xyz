import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "../../../../../test/pgDb";

/**
 * A member revoking their own guest code (T-1512). Members have no UPDATE policy on day_codes, so a write through
 * their session matches no rows without an error: the route used to answer success while the code stayed active.
 * The session stub here behaves like that RLS (its day_codes update touches nothing); the service client is the
 * real database with every migration applied.
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
vi.mock("@regenhub/shared", async (importOriginal) => ({
  ...await importOriginal<typeof import("@regenhub/shared")>(),
  clearUserCode: vi.fn(),
}));

import { POST } from "./route";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { clearSlotSafely, clearUserCode } from "@regenhub/shared";

const USER = "00000000-0000-4000-8000-0000000000b7";
const WRITER = "00000000-0000-4000-8000-000005eed000";
let db: PgDb;

/** What RLS does to a member's UPDATE on day_codes: no rows, no error. */
function rlsSilentUpdate() {
  const chain: Record<string, unknown> = {};
  for (const m of ["eq", "select", "in"]) chain[m] = () => chain;
  chain.then = (resolve: (r: unknown) => void) => resolve({ data: [], error: null, count: 0 });
  return chain;
}

beforeEach(async () => {
  vi.clearAllMocks();
  db = await makePgDb();
  await db.exec(`insert into auth.users (id, email) values ('${USER}', 'pat@example.test');
    insert into members (id, name, member_type, supabase_user_id) values (7, 'Pat Example', 'hub_friend', '${USER}'), (8, 'Other', 'hub_friend', null);
    select acquire_lock_writer('${WRITER}');
    select set_config('request.headers', '{"x-lock-writer-token":"${WRITER}"}', false);
    insert into day_codes (id, member_id, label, code, pin_slot, expires_at, is_active) values
      (61, 7, 'Guest by Pat', '424242', 150, now() + interval '1 day', true),
      (62, 8, 'Guest by Other', '434343', 151, now() + interval '1 day', true);
    select set_config('request.headers', '{}', false); select release_lock_writer('${WRITER}');`);
  const session = {
    from: (table: string) => table === "day_codes"
      ? { select: (cols: string) => db.from("day_codes").select(cols), update: () => rlsSilentUpdate() }
      : db.from(table),
    auth: { getUser: async () => ({ data: { user: { id: USER } } }) },
  };
  vi.mocked(createClient).mockResolvedValue(session as never);
  vi.mocked(createServiceClient).mockReturnValue(db as never);
  vi.mocked(clearUserCode).mockImplementation((slot) =>
    clearSlotSafely(slot, async () => [{ entity: "lock.front_door_lock", ok: true }], ["lock.front_door_lock"]));
});
afterEach(() => db.close());

const call = (codeId: number) => POST(new Request("http://localhost/api/portal/revoke-code", { method: "POST", body: JSON.stringify({ codeId }) }));
const code = async (id: number) => (await db.sql("select is_active, revoked_at is not null as revoked from day_codes where id = $1", [id]))[0];

describe("POST /api/portal/revoke-code", () => {
  it("marks the member's own code revoked through the service role", async () => {
    const res = await call(61);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true });
    expect(await code(61)).toEqual({ is_active: false, revoked: true });
    expect(clearUserCode).toHaveBeenCalledWith(150);
  });

  it("fails loudly, never success, when no row was marked", async () => {
    // Someone else revokes it between the ownership check and the write.
    // (Its own writer guard is skipped here: the point is only that the row is gone by the time this write lands.)
    db.beforeNextWrite("day_codes", () => db.exec(`set session_replication_role = replica;
      update day_codes set is_active = false, revoked_at = now() where id = 61; set session_replication_role = origin;`));
    const res = await call(61);
    expect(res.status).toBe(500);
    expect((await res.json()).success).toBeUndefined();
  });

  it("refuses another member's code and touches nothing", async () => {
    const res = await call(62);
    expect(res.status).toBe(403);
    expect(await code(62)).toEqual({ is_active: true, revoked: false });
    expect(clearUserCode).not.toHaveBeenCalled();
  });
});
