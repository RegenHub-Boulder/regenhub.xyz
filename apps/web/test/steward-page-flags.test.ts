/**
 * Manage Events rides one flag, TECHNE_SIGNIN_ENABLED: on, /portal/events sends old links to /admin/events and
 * revalidate expires the cached Techne reads; off, there is no Manage Events at all.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const revalidated: string[] = [];
vi.mock("next/cache", () => ({
  revalidatePath: (p: string) => revalidated.push(`path:${p}`),
  revalidateTag: (t: string) => revalidated.push(`tag:${t}`),
}));
// No portal preview cookie (lib/viewAs.ts).
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) } }),
}));

import ManageEventsPage from "@/app/portal/events/page";
import { POST as revalidatePOST } from "@/app/api/portal/events/revalidate/route";

const digest = (err: unknown) => String((err as { digest?: string })?.digest ?? "");

function door(on: boolean) {
  vi.stubEnv("REGENOS_BASE_URL", "https://techne.test");
  vi.stubEnv("REGENOS_COLLECTIVE_DID", "did:plc:hubflags");
  vi.stubEnv("TECHNE_SIGNIN_ENABLED", on ? "true" : "");
  vi.stubEnv("TECHNE_OAUTH_PRIVATE_JWK", "{\"kid\":\"present\"}"); // the door needs its client key to be on
}

beforeEach(() => {
  revalidated.length = 0;
});
afterEach(() => vi.unstubAllEnvs());

describe("Techne door off", () => {
  it("there is no Manage Events: the page and revalidate are 404s", async () => {
    door(false);
    await expect(ManageEventsPage()).rejects.toSatisfy((err) => digest(err).includes("404"));
    expect((await revalidatePOST()).status).toBe(404);
    expect(revalidated).toEqual([]);
  });
});

describe("Techne door on", () => {
  it("/portal/events goes to /admin/events", async () => {
    door(true);
    await expect(ManageEventsPage()).rejects.toSatisfy((err) => digest(err).includes(";/admin/events;"));
  });

  it("revalidate expires the cached Techne reads and the home page", async () => {
    door(true);
    expect((await revalidatePOST()).status).toBe(200);
    expect(revalidated).toEqual([expect.stringMatching(/^tag:/), "path:/"]);
  });
});
