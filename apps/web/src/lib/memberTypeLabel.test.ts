import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", async (orig) => ({
  ...(await orig<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh() {}, replace() {}, push() {} }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
}));
import { createElement } from "react";
import { renderToReadableStream } from "react-dom/server";
import { memberRoleLine, memberTypeLabel } from "./memberTypeLabel";
import { portalFixture } from "./portalFixtures";
import { PortalHome } from "@/components/portal/PortalHome";

describe("memberRoleLine (T-1514, U-32)", () => {
  it("a day plan is a day-plan member; passes alone are a guest; desks keep their type", () => {
    expect(memberRoleLine("day_pass", true)).toBe("Day plan member");
    expect(memberRoleLine("day_pass", false)).toBe("Day pass guest");
    expect(memberRoleLine("cold_desk", true)).toBe("Cold Desk member");
    expect(memberTypeLabel("day_pass")).toBe("Day Pass"); // admin pages keep the type's own name
  });
});

async function html(key: string) {
  const f = portalFixture(key)!;
  const stream = await renderToReadableStream(createElement(PortalHome, { view: f.view(Date.UTC(2026, 11, 22, 18)) }) as never);
  await stream.allReady;
  return await new Response(stream).text();
}

describe("the portal home's greeting and plan card", () => {
  it("a $50 day plan member isn't greeted as a day pass member", async () => {
    const h = await html("day-plan-50");
    expect(h).toContain("Day plan member");
    expect(h).not.toContain("Day Pass member");
  });

  it("a subsidized desk shows Subsidized and its review date, never $0/mo or Renews (A-20)", async () => {
    const h = await html("subsidized-desk");
    expect(h).toContain("Subsidized");
    expect(h).toMatch(/The hub covers this desk(<!-- -->)?; we(&#x27;|')ll look at it again on(<!-- -->)? (<!-- -->)?Feb 20, 2027/);
    expect(h).not.toContain("$0/mo");
    expect(h).not.toMatch(/Renews/);
  });
});
