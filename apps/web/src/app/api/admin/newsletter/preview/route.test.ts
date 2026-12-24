/** Preview to me: the real renderer and the real send path, SES faked at the network, the admin session faked. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fakeSes, rejected } from "../../../../../../test/support/cronMail";
vi.mock("@/lib/admin", () => ({ requireAdminMember: vi.fn() }));
vi.mock("@/lib/emailLog", async (o) => ({ ...await o<typeof import("@/lib/emailLog")>(), recordEmail: vi.fn() }));
import { requireAdminMember } from "@/lib/admin";
import { POST } from "./route";

let ses: ReturnType<typeof fakeSes>;
const post = async (body: unknown) => {
  const res = await POST(new Request("https://regenhub.test/x", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }));
  return { status: res.status, body: await res.json() };
};
const signedIn = (email?: string) => vi.mocked(requireAdminMember).mockResolvedValue({ user: { id: "u", email }, member: { id: 1, name: "Robin" } } as never);
beforeEach(() => { ses = fakeSes(); signedIn("robin@example.test"); vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("refuses a non-admin (403), an admin with no email (401) and an empty or unreadable body (400), sending nothing", async () => {
  expect((await post({ subject: "S" })).status).toBe(400);
  expect((await post("{nope")).status).toBe(400);
  signedIn(undefined);
  expect((await post({ markdown: "Hi" })).status).toBe(401);
  vi.mocked(requireAdminMember).mockResolvedValue(null as never);
  expect((await post({ markdown: "Hi" })).status).toBe(403);
  expect(ses.mails).toEqual([]);
});

it("a public preview goes only to the admin and links to the issue on the web; a members one has no web link", async () => {
  expect((await post({ markdown: "Hi", subject: " News ", issue_key: "2026-W50" })).body).toEqual({ ok: true, sent_to: "robin@example.test" });
  await post({ markdown: "Hi", subject: "News", issue_key: "2026-W50", audience: "members" });
  expect(ses.mails.map((m) => [m.to, m.subject])).toEqual([["robin@example.test", "[PREVIEW] News"], ["robin@example.test", "[PREVIEW] News"]]);
  expect(ses.mails[0].html).toContain('href="https://regenhub.test/news/2026-W50"');
  expect(ses.mails[1].html).not.toMatch(/\/news[/"]/);
  expect(ses.mails[1].html).toContain("For RegenHub members");
});

it("an issue key or a link in the draft can't break out of the email's HTML", async () => {
  await post({ markdown: "[x](javascript:alert`1`)", issue_key: '"><script>alert(1)</script>' });
  expect(ses.mails[0].html).not.toContain("<script");
  expect(ses.mails[0].html).not.toMatch(/href="javascript/i);
});

it("says so when the mail service refuses it", async () => {
  ses.answer = rejected;
  expect((await post({ markdown: "Hi" })).body).toMatchObject({ ok: false });
});
