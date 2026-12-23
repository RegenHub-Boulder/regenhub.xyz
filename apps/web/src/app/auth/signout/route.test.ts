import { describe, it, expect, vi, beforeEach } from "vitest";
import { makeSupabaseMock } from "../../../../test/mockSupabase";

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(),
}));

// next/navigation's real redirect() throws to halt the handler — mirror that
// here (message carries the URL) rather than letting a bare "not implemented"
// stub mask a code path that never reaches the redirect at all.
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
}));

/** Every `.delete(...)` call any test's cookie store received, across the whole run. */
const cookieDeletes: { name: string; path?: string; secure?: boolean }[] = [];
const cookiesFn = vi.fn(async () => ({
  delete: vi.fn((opts: { name: string; path?: string; secure?: boolean }) => {
    cookieDeletes.push(opts);
  }),
}));
vi.mock("next/headers", () => ({
  cookies: () => cookiesFn(),
}));

import { POST } from "./route";
import { createClient } from "@/lib/supabase/server";

/** A signed-in Supabase client whose `auth.signOut()` we can assert on. */
function makeServerMock() {
  const base = makeSupabaseMock();
  const signOut = vi.fn(async () => ({ error: null }));
  return { ...base, auth: { ...base.auth, signOut }, __signOut: signOut };
}

function req() {
  return new Request("http://localhost:3000/auth/signout", { method: "POST" });
}

beforeEach(() => {
  vi.clearAllMocks();
  cookieDeletes.length = 0;
});

describe("POST /auth/signout", () => {
  it("signs out of Supabase, ends an admin's portal preview and redirects to /auth/login", async () => {
    const server = makeServerMock();
    vi.mocked(createClient).mockResolvedValue(server as never);

    await expect(POST(req())).rejects.toThrow("REDIRECT:/auth/login");

    expect(server.__signOut).toHaveBeenCalled();
    // An admin's portal preview (lib/viewAs.ts) ends with the session.
    expect(cookieDeletes).toContainEqual({ name: "rh_view_as", path: "/" });
  });
});
