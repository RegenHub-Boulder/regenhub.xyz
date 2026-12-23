import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeSupabaseMock } from "../../../../test/mockSupabase";

/**
 * Every admin API route goes through `requireAdmin()` / `requireAdminMember()`
 * in lib/admin.ts — so a signed-out caller, a non-admin and a *disabled*
 * admin are all refused before any service-role client, Stripe call or
 * email. The route list is read from disk, so a new route is covered the
 * day it lands.
 *
 * The Supabase session client is faked (no database in tests); the guard
 * itself is the real code.
 */

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));

import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";

type Handler = (req: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
const METHODS = ["GET", "POST", "PATCH", "PUT", "DELETE"] as const;

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return routeFiles(path);
    return name === "route.ts" ? [path] : [];
  });
}

const API = join(__dirname, "..");
// Admin-only routes: everything under /api/admin, plus the one that lives
// outside it.
const ADMIN_ROUTES = [...routeFiles(__dirname), join(API, "lock/revoke/route.ts")]
  .map((f) => relative(API, f))
  .sort();

/**
 * The routes a co-op member who isn't a site admin may reach (requireApprovalsViewer, lib/admin.ts): People →
 * Applications / Free days (074), Outreach (T-661), and the co-op workspace's scoreboard (T-687: marking actions and the
 * two CSVs). Every other admin route is site admins only (requireAdmin / requireAdminMember), checked below.
 */
const COOP_ROUTES = [
  "admin/applications/[id]/approve/route.ts",
  "admin/applications/route.ts",
  "admin/claims/route.ts",
  "admin/leads/export/route.ts",
  "admin/leads/route.ts",
  "admin/scoreboard/actions/route.ts",
  "admin/scoreboard/leaks/route.ts",
  "admin/scoreboard/months/route.ts",
];
const STAFF_ROUTES = ADMIN_ROUTES.filter((f) => !COOP_ROUTES.includes(f));

const USER = { id: "auth-user-1", email: "admin@example.test" };
const SESSIONS = {
  "signed out": { user: null, member: null },
  "non-admin": { user: USER, member: { id: 7, name: "Pat", is_admin: false, disabled: false } },
  "disabled admin": { user: USER, member: { id: 7, name: "Pat", is_admin: true, disabled: true } },
  // T-661: a co-op member reaches the People routes (requireApprovalsViewer); disabled, they reach nothing.
  "disabled co-op member": { user: USER, member: { id: 7, name: "Pat", is_admin: false, is_coop_member: true, disabled: true } },
  "admin with no member row": { user: USER, member: null },
};

function signInAs(s: { user: typeof USER | null; member: object | null }) {
  const session = makeSupabaseMock({ auth: { user: s.user }, selects: { members: { data: s.member } } });
  vi.mocked(createClient).mockResolvedValue(session as never);
  return session;
}

function request(method: string): Request {
  return new Request("http://localhost/api/admin/x", {
    method,
    ...(method === "GET" ? {} : { body: "{}", headers: { "content-type": "application/json" } }),
  });
}

const savedEnv = { ...process.env };
beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  vi.mocked(createServiceClient).mockReturnValue(makeSupabaseMock() as never);
  // Stripe "configured" so routes that check it don't short-circuit before
  // the guard would run; any real Stripe call goes through the stubbed fetch.
  process.env.STRIPE_SECRET_KEY = "sk_test_guard";
  delete process.env.CRON_SECRET;
  // regenOS on, so the membership-sync routes reach their guard instead of
  // 404ing on the feature flag.
  process.env.REGENOS_LOGIN_ENABLED = "true";
  process.env.REGENOS_BASE_URL = "https://appview.test";
  process.env.REGENOS_COLLECTIVE_DID = "did:plc:collective";
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  process.env = { ...savedEnv };
});

it("finds the admin routes, and every co-op route among them", () => {
  expect(ADMIN_ROUTES.length).toBeGreaterThan(30);
  for (const f of COOP_ROUTES) expect(ADMIN_ROUTES).toContain(f);
  expect(STAFF_ROUTES).toContain("admin/newsletter/recover/route.ts");
  expect(COOP_ROUTES).not.toContain("admin/newsletter/recover/route.ts");
});

// A co-op member who isn't a site admin, not disabled (T-687): refused by every staff route.
const COOP = { id: 7, name: "Pat", is_admin: false, is_coop_member: true, disabled: false };

describe.each(STAFF_ROUTES)("%s (staff only)", (file) => {
  it("refuses a co-op member who isn't a site admin before any privileged work", async () => {
    const mod = (await import(/* @vite-ignore */ join(API, file))) as Record<string, unknown>;
    for (const method of METHODS.filter((m) => typeof mod[m] === "function")) {
      vi.clearAllMocks();
      signInAs({ user: USER, member: COOP });
      const res = await (mod[method] as Handler)(request(method), { params: Promise.resolve({ id: "1" }) });
      expect([401, 403], `${method} ${file}`).toContain(res.status);
      expect(createServiceClient, `${method} ${file}`).not.toHaveBeenCalled();
      expect(fetch, `${method} ${file}`).not.toHaveBeenCalled();
    }
  }, 120_000);
});

describe.each(COOP_ROUTES)("%s (co-op workspace)", (file) => {
  it("lets a co-op member past the guard", async () => {
    const mod = (await import(/* @vite-ignore */ join(API, file))) as Record<string, unknown>;
    for (const method of METHODS.filter((m) => typeof mod[m] === "function")) {
      vi.clearAllMocks();
      signInAs({ user: USER, member: COOP });
      const res = await (mod[method] as Handler)(request(method), { params: Promise.resolve({ id: "1" }) }).catch(() => null);
      if (res) expect(await res.clone().json().catch(() => ({})), `${method} ${file}`).not.toEqual({ error: "Forbidden" });
    }
  }, 120_000);
});

describe.each(ADMIN_ROUTES)("%s", (file) => {
  let handlers: [string, Handler][] = [];
  beforeAll(async () => {
    const mod = (await import(/* @vite-ignore */ join(API, file))) as Record<string, unknown>;
    handlers = METHODS.filter((m) => typeof mod[m] === "function").map((m) => [m, mod[m] as Handler]);
  }, 120_000); // a cold import of a heavy route is slow on a loaded machine

  it("exports at least one handler", () => {
    expect(handlers.length).toBeGreaterThan(0);
  });

  it.each(Object.entries(SESSIONS))("refuses a %s caller before any privileged work", async (_label, s) => {
    for (const [method, handler] of handlers) {
      vi.clearAllMocks();
      signInAs(s);
      const res = await handler(request(method), { params: Promise.resolve({ id: "1" }) });
      expect([401, 403], `${method} ${file}`).toContain(res.status);
      expect(createServiceClient, `${method} ${file}`).not.toHaveBeenCalled();
      expect(fetch, `${method} ${file}`).not.toHaveBeenCalled();
    }
  });

  it("lets an active admin past the guard", async () => {
    for (const [method, handler] of handlers) {
      vi.clearAllMocks();
      signInAs({ user: USER, member: { id: 7, name: "Pat", is_admin: true, disabled: false } });
      // Past the guard the route may still fail on the empty test body or
      // the faked backends; what it must not do is answer like the guard.
      const res = await handler(request(method), { params: Promise.resolve({ id: "1" }) }).catch(() => null);
      if (res) expect(await res.clone().json().catch(() => ({})), `${method} ${file}`).not.toEqual({ error: "Forbidden" });
    }
  });
});

it("no API route checks members.is_admin by hand", () => {
  // Any `x.is_admin` / `x?.is_admin` property read is a hand-rolled guard in
  // waiting (`!m?.is_admin`, `m?.is_admin !== true`, `!(m && m.is_admin)` …).
  // Naming the column as data — selects, filters, the members editor's
  // field list — is fine.
  const offenders = routeFiles(API)
    .filter((f) => /\??\.is_admin\b/.test(readFileSync(f, "utf8")))
    .map((f) => relative(API, f));
  expect(offenders).toEqual([]);
});

it("every admin route imports its guard from lib/admin: requireApprovalsViewer only on the co-op routes", () => {
  const src = (f: string) => readFileSync(join(API, f), "utf8");
  const imports = (f: string, guard: string) => new RegExp(`import \\{[^}]*\\b${guard}\\b[^}]*\\} from "@\\/lib\\/admin"`).test(src(f));
  // Staff routes: requireAdmin / requireAdminMember, and never the co-op gate.
  expect(STAFF_ROUTES.filter((f) => !imports(f, "requireAdmin(Member)?") || /requireApprovalsViewer/.test(src(f)))).toEqual([]);
  // The co-op routes: requireApprovalsViewer (a site admin or a co-op member, not disabled).
  expect(COOP_ROUTES.filter((f) => !imports(f, "requireApprovalsViewer"))).toEqual([]);
});

describe("active admin: the guard hands the route the right identity", () => {
  const ADMIN = { id: 42, name: "Robin", is_admin: true, disabled: false };

  it("newsletter/preview sends the preview to the admin's own address", async () => {
    signInAs({ user: USER, member: ADMIN });
    const { POST } = await import("./newsletter/preview/route");
    const res = await POST(new Request("http://localhost/x", {
      method: "POST",
      body: JSON.stringify({ markdown: "# Hello", subject: "Dispatch" }),
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sent_to: USER.email });
  }, 30_000);

  it("applications PATCH stamps rejected_by with the co-op member's id; a site admin who isn't one can't reject", async () => {
    // The conditional update answers the row it moved (an approved application isn't moved: 409).
    signInAs({ user: USER, member: ADMIN });
    const { PATCH } = await import("./applications/route");
    const reject = () => PATCH(new Request("http://localhost/x", { method: "PATCH", body: JSON.stringify({ id: 5, status: "rejected" }) }));
    expect((await reject()).status).toBe(403);
    signInAs({ user: USER, member: { ...ADMIN, is_coop_member: true } });
    const service = makeSupabaseMock({ selects: { applications: { data: [{ id: 5 }] } } });
    vi.mocked(createServiceClient).mockReturnValue(service as never);
    const res = await reject();
    expect(res.status).toBe(200);
    const updates = service.from.mock.results
      .map((r) => (r.value as { update: ReturnType<typeof vi.fn> }).update.mock.calls)
      .flat();
    expect(updates).toContainEqual([expect.objectContaining({ status: "rejected", rejected_by: 42 })]);
  }, 30_000);
});

/**
 * The staff pages that read with the service role check the caller themselves (A-01): Next can render a page without
 * its layout, so (staff)/layout.tsx alone isn't a guard. The list is read from disk, so a new page is covered too.
 */
describe("staff pages guard themselves before a service-role read", () => {
  const STAFF = join(__dirname, "../../admin/(staff)");
  const pages = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return pages(path);
    return name === "page.tsx" ? [path] : [];
  });
  const privileged = pages(STAFF).filter((f) => /createServiceClient\(/.test(readFileSync(f, "utf8"))).map((f) => relative(STAFF, f)).sort();

  it("finds them", () => {
    expect(privileged).toEqual(expect.arrayContaining(["referrals/page.tsx", "steward-shifts/page.tsx", "mail/page.tsx"]));
  });

  it.each(privileged)("%s sends away everyone but a site admin", async (file) => {
    const { default: Page } = (await import(/* @vite-ignore */ join(STAFF, file))) as { default: (p: object) => Promise<unknown> };
    for (const [who, s] of Object.entries({ ...SESSIONS, "co-op member": { user: USER, member: COOP } })) {
      vi.clearAllMocks();
      signInAs(s);
      const outcome = await Page({ params: Promise.resolve({ id: "1" }), searchParams: Promise.resolve({}) }).then(() => "rendered", (e: { digest?: string }) => e.digest ?? String(e));
      expect(outcome, `${file}: ${who}`).toMatch(/^NEXT_REDIRECT;/);
      expect(createServiceClient, `${file}: ${who}`).not.toHaveBeenCalled();
    }
  }, 120_000);
});
