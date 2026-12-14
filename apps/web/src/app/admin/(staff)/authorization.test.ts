import { beforeEach, expect, it, vi } from "vitest";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { makeSupabaseMock } from "../../../../test/mockSupabase";

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-pathname": "/admin" }) }));

// Today (/admin) and the Scoreboard sit outside (staff) since T-687: a co-op member opens them too.
const workspace = [
  { name: "dashboard", render: async () => (await import("../page")).default() },
  { name: "scoreboard", render: async () => (await import("../scoreboard/page")).default() },
];
// Staff pages: site admins only, so a co-op member who isn't one is refused as well.
const staff = [
  { name: "pipeline", render: async () => (await import("./pipeline/page")).default({ searchParams: Promise.resolve({}) }) },
  { name: "newsletter", render: async () => (await import("./newsletter/page")).default() },
  { name: "member detail", render: async () => (await import("./members/[id]/page")).default({ params: Promise.resolve({ id: "1" }) }) },
];

const ROWS: Record<string, object> = {
  "non-admin": { is_admin: false, disabled: false },
  "disabled-admin": { is_admin: true, disabled: true },
  "disabled co-op member": { is_admin: false, is_coop_member: true, disabled: true },
  "co-op member": { is_admin: false, is_coop_member: true, disabled: false },
};

beforeEach(() => vi.clearAllMocks());
const cases = [
  ...workspace.map((p) => ({ ...p, states: ["unauthenticated", "non-admin", "disabled-admin", "disabled co-op member"] })),
  ...staff.map((p) => ({ ...p, states: ["unauthenticated", "non-admin", "disabled-admin", "disabled co-op member", "co-op member"] })),
];
for (const { name, render, states } of cases) {
  it.each(states)(`${name} denies %s before service reads`, async (state) => {
    const session = makeSupabaseMock({
      auth: { user: state === "unauthenticated" ? null : { id: "caller", email: "caller@example.test" } },
      selects: { members: { data: ROWS[state] ?? null } },
    });
    const service = makeSupabaseMock();
    vi.mocked(createClient).mockResolvedValue(session as never);
    vi.mocked(createServiceClient).mockReturnValue(service as never);
    await expect(render()).rejects.toThrow("NEXT_REDIRECT");
    expect(createServiceClient).not.toHaveBeenCalled();
    expect(service.from).not.toHaveBeenCalled();
  });
}
