/**
 * Manage Events rides one flag, TECHNE_SIGNIN_ENABLED: on, /portal/events sends old links to /admin/events; off,
 * there is no Manage Events at all.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

// No portal preview cookie (lib/viewAs.ts).
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));

import ManageEventsPage from "@/app/portal/events/page";

const digest = (err: unknown) => String((err as { digest?: string })?.digest ?? "");

function door(on: boolean) {
  vi.stubEnv("REGENOS_BASE_URL", "https://techne.test");
  vi.stubEnv("REGENOS_COLLECTIVE_DID", "did:plc:hubflags");
  vi.stubEnv("TECHNE_SIGNIN_ENABLED", on ? "true" : "");
  vi.stubEnv("TECHNE_OAUTH_PRIVATE_JWK", "{\"kid\":\"present\"}"); // the door needs its client key to be on
}

afterEach(() => vi.unstubAllEnvs());

describe("Techne door off", () => {
  it("there is no Manage Events: the page is a 404", async () => {
    door(false);
    await expect(ManageEventsPage()).rejects.toSatisfy((err) => digest(err).includes("404"));
  });
});

describe("Techne door on", () => {
  it("/portal/events goes to /admin/events", async () => {
    door(true);
    await expect(ManageEventsPage()).rejects.toSatisfy((err) => digest(err).includes(";/admin/events;"));
  });
});
