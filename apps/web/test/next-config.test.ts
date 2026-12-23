import { describe, expect, it } from "vitest";
import nextConfig from "../next.config";

describe("standalone runtime cache", () => {
  it("keeps ISR writes out of the executable server build", () => {
    expect(nextConfig.output).toBe("standalone");
    expect(nextConfig.experimental?.isrFlushToDisk).toBe(false);
    // The default memory cache must remain enabled to retain regenerated data.
    expect(nextConfig.cacheMaxMemorySize).not.toBe(0);
    expect(nextConfig.cacheHandler).toBeUndefined();
  });
});

describe("route redirects", () => {
  it("permanently redirects /free-day and /portal/shifts to their canonical routes", async () => {
    const redirects = await nextConfig.redirects?.();
    expect(redirects).toEqual(
      expect.arrayContaining([
        { source: "/free-day", destination: "/freeday", permanent: true },
        { source: "/portal/shifts", destination: "/portal/steward-shifts", permanent: true },
      ]),
    );
  });

  it("sends /login (typed, or from an old regenOS sign-up email) to the sign-in page", async () => {
    expect(await nextConfig.redirects?.()).toContainEqual({ source: "/login", destination: "/auth/login", permanent: false });
  });
});
