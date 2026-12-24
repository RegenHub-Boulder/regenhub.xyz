import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "./pgDb";

// The public forms (audit S-03, S-04) on a real Postgres: what they refuse, before any email or chat post.
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
vi.mock("@/lib/email", async (orig) => ({ ...await orig<typeof import("@/lib/email")>(), sendEmail: vi.fn(async () => true) }));

import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { sendEmail } from "@/lib/email";
import { POST as interest } from "@/app/api/interest/route";
import { POST as freeday } from "@/app/api/freeday/route";
import { IP_LIMITS, ipBucket } from "@/lib/techne/guard";

let db: PgDb;
beforeEach(async () => {
  vi.clearAllMocks();
  db = await makePgDb();
  vi.mocked(createServiceClient).mockReturnValue({ ...db, auth: { signInWithOtp: async () => ({ error: null }) } } as never);
  vi.mocked(createClient).mockResolvedValue({ auth: { getUser: async () => ({ data: { user: null } }) } } as never);
});
afterEach(() => db.close());

const post = (body: unknown, ip = "203.0.113.5") => new Request("http://x/api", { method: "POST", body: JSON.stringify(body), headers: { "cf-connecting-ip": ip } });
const claim = { name: "Sam", email: "sam@x.test", about: "Maps", why_join: "Curious" };

it("months on the list no longer opens the door: the free day waits for a member's tap", async () => {
  expect((await interest(post({ email: "Sam@x.test", name: "Sam" }))).status).toBe(200);
  await db.sql("update interests set created_at = now() - interval '90 days'");
  expect((await freeday(post(claim))).status).toBe(200);
  expect(await db.sql("select status, approved_by from free_day_claims")).toEqual([{ status: "pending", approved_by: null }]);
});

it.each([
  ["a long name", { name: "x".repeat(121) }, /Name is too long \(120/],
  ["a long answer", { about: "x".repeat(2001) }, /too long \(2,000/],
  ["a long email", { email: `${"x".repeat(250)}@x.test` }, /Email is too long/],
  ["a name that isn't text", { name: { a: 1 } }, /Name must be text/],
])("free day: refuses %s and writes nothing", async (_l, over, words) => {
  const res = await freeday(post({ ...claim, ...over }));
  expect(res.status).toBe(400);
  expect((await res.json()).error).toMatch(words);
  expect(await db.sql("select id from free_day_claims")).toEqual([]);
});

it("the list: refuses a long name and an array for an email", async () => {
  expect((await interest(post({ email: "a@x.test", name: "x".repeat(121) }))).status).toBe(400);
  expect((await interest(post({ email: ["a@x.test"] }))).status).toBe(400);
  expect(await db.sql("select id from interests")).toEqual([]);
});

it("the list: a % or * in an email isn't a wildcard onto someone's member row", async () => {
  await db.sql("insert into members (id, name, email, member_type) values (3, 'Cy', 'cy@x.test', 'day_pass')");
  await interest(post({ email: "%@x.test" }));
  await interest(post({ email: "*@x.test" }));
  await interest(post({ email: "CY@x.test" }));
  expect(await db.sql("select email, member_id from interests order by id")).toEqual([{ email: "%@x.test", member_id: null }, { email: "*@x.test", member_id: null }, { email: "cy@x.test", member_id: 3 }]);
});

it("an IP over its hourly limit is refused with nothing written or sent; another IP still gets through", async () => {
  for (const [route, call] of [["freeday", () => freeday(post(claim))], ["interest", () => interest(post({ email: "sam@x.test" }))]] as const) {
    await db.sql("insert into techne_rate_hits (bucket) select $1 from generate_series(1, $2::int)", [ipBucket(route, "203.0.113.5"), IP_LIMITS[route]]);
    expect((await call()).status).toBe(429);
  }
  expect(await db.sql("select id from free_day_claims union all select id from interests")).toEqual([]);
  expect(sendEmail).not.toHaveBeenCalled();
  expect((await freeday(post(claim, "203.0.113.6"))).status).toBe(200);
});

it("an IPv6 /64 is one caller, however the address is written", () => {
  const b = (ip: string) => ipBucket("freeday", ip);
  expect(b("2001:db8:0:7::1")).toBe(b("2001:0db8:0000:0007:aaaa:bbbb:cccc:dddd"));
  expect(b("2001:db8::1")).toBe(b("2001:db8:0:0:9::"));
  expect(b("2001:db8:0:8::1")).not.toBe(b("2001:db8:0:7::1"));
  expect(b("::ffff:203.0.113.5")).toBe(b("203.0.113.5"));
  expect(b("203.0.113.5")).not.toBe(b("203.0.113.6"));
});
