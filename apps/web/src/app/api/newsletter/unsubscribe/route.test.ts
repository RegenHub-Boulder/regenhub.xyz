/** The unsubscribe link on a real Postgres: opening it changes nothing, posting to it (the button, or a mail app) does. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "../../../../../test/pgDb";
import { parseHtml } from "../../../../../test/support/dom";
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
import { createServiceClient } from "@/lib/supabase/admin";
import { listUnsubscribeHeaders, unsubscribeUrl } from "@/lib/newsletter";
import { GET, POST } from "./route";

const SITE = "https://regenhub.test";
let db: PgDb;
const left = async () => (await db.sql<{ email: string }>("select email from email_unsubscribes order by email")).map((r) => r.email);

beforeAll(async () => { db = await makePgDb(); }, 120_000);
afterAll(async () => { await db.close(); });
beforeEach(async () => {
  vi.stubEnv("NEWSLETTER_UNSUBSCRIBE_SECRET", "test-unsub-secret");
  vi.mocked(createServiceClient).mockReset().mockReturnValue(db as never);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await db.sql("delete from email_unsubscribes");
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("/api/newsletter/unsubscribe", () => {
  it("GET shows a button and changes nothing; pressing it unsubscribes", async () => {
    const url = unsubscribeUrl("sam@example.test", SITE);
    const res = await GET(new Request(url));
    expect(res.status).toBe(200);
    const form = parseHtml(await res.text()).querySelector("form")!;
    expect(form.method).toBe("post");
    expect(await left()).toEqual([]);

    const done = await POST(new Request(new URL(form.getAttribute("action")!, SITE), { method: "POST" }));
    expect(done.status).toBe(200);
    expect(await done.text()).toContain("unsubscribed");
    expect(await left()).toEqual(["sam@example.test"]);
  });

  it("RFC 8058: a mail app posting List-Unsubscribe=One-Click to the header's URL unsubscribes, twice is fine", async () => {
    const header = listUnsubscribeHeaders(unsubscribeUrl("sam@example.test", SITE));
    expect(header["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    const oneClick = () => POST(new Request(/^<(.+)>$/.exec(header["List-Unsubscribe"])![1], {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click",
    }));
    expect((await oneClick()).status).toBe(200);
    expect((await oneClick()).status).toBe(200);
    expect(await left()).toEqual(["sam@example.test"]);
  });

  it("a link made for a padded, mixed-case address works and records the plain one", async () => {
    expect((await POST(new Request(unsubscribeUrl("  Sam@Example.test ", SITE), { method: "POST" }))).status).toBe(200);
    expect(await left()).toEqual(["sam@example.test"]);
  });

  it.each([["GET", GET], ["POST", POST]] as const)("%s with a missing, wrong or someone else's token is a 400", async (method, handler) => {
    const token = new URL(unsubscribeUrl("sam@example.test", SITE)).searchParams.get("token");
    for (const query of ["", "?email=sam@example.test", "?email=sam@example.test&token=nope", `?email=ana@example.test&token=${token}`]) {
      const res = await handler(new Request(`${SITE}/api/newsletter/unsubscribe${query}`, { method }));
      expect(res.status, query).toBe(400);
      expect(await res.text()).not.toContain("<form");
    }
    expect(await left()).toEqual([]);
  });

  it.each([["GET", GET], ["POST", POST]] as const)("%s on a server with no signing key is a 503 page, not a crash", async (method, handler) => {
    const url = unsubscribeUrl("sam@example.test", SITE);
    vi.stubEnv("NEWSLETTER_UNSUBSCRIBE_SECRET", "");
    vi.stubEnv("CRON_SECRET", "");
    vi.stubEnv("NODE_ENV", "production");
    const res = await handler(new Request(url, { method }));
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("Something went wrong");
  });

  it("a failed write is a 500, so a mail app doesn't take it as done", async () => {
    vi.mocked(createServiceClient).mockReturnValue({ from: () => ({ upsert: async () => ({ error: { message: "down" } }) }) } as never);
    expect((await POST(new Request(unsubscribeUrl("sam@example.test", SITE), { method: "POST" }))).status).toBe(500);
  });
});
