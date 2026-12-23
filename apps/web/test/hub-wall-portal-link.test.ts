import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { HubWall } from "@/components/presence/HubWall";

// /wall passes isMemberView only for a signed-in hub member (app/wall/page.tsx: access === "member"); the screen in
// the hub, opened with ?k=, has no one signed in, so no portal link.
const wall = (isMemberView?: boolean) => renderToStaticMarkup(HubWall({
  now: new Date("2036-12-17T17:00:00Z"), people: [], nights: [], freeDayUrl: "https://regenhub.xyz/freeday", isMemberView,
}));

describe("the hub wall's way back to the portal", () => {
  it("shows 'Check in / Portal' to a signed-in member", () => {
    const html = wall(true);
    expect(html).toContain('data-testid="hub-wall-portal-link"');
    expect(html).toContain('href="/portal"');
    expect(html).toContain("Check in / Portal");
  });

  it("leaves it off the kiosk screen", () => {
    expect(wall(false)).not.toContain("hub-wall-portal-link");
    expect(wall()).not.toContain("hub-wall-portal-link");
  });
});
