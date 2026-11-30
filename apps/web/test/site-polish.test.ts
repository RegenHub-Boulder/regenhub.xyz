import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
const source = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
it("has one h1, what we are, and eagerly loads the mark", () => {
  const landing = source("components/landing/RegenHubLanding.tsx") + source("components/landing/HomeHero.tsx");
  expect(landing.match(/<h1\b/g)).toHaveLength(1);
  expect(landing).toMatch(/<h1[^>]*>\s*Coworking in downtown Boulder\s*<\/h1>/);
  expect(landing).toMatch(/<BrushEnso \/>/);
  expect(source("components/landing/BrushEnso.tsx")).toMatch(/<Image[^>]*\bpriority\b/);
});
it("provides keyboard outlines and disables animations under reduced motion", () => {
  const css = source("app/globals.css");
  expect(css).toMatch(/:focus-visible\s*\{[^}]*outline: 2px solid var\(--ring\)/);
  expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*animation: none !important/);
});
it("keeps wallet dependencies behind a client-only dynamic payment boundary", () => {
  const button = source("components/membership/CryptoSubscribeButton.tsx");
  expect(button).toContain('import dynamic from "next/dynamic"');
  expect(button).toContain('import("./CryptoPayment")');
  expect(button).toContain("ssr: false");
  expect(button).not.toMatch(/from ["'](?:wagmi|@rainbow-me\/rainbowkit)/);
  expect(button).toMatch(/if \(opened\) return <CryptoPayment/);
});

import { galleryPhotoAlt } from "../src/components/landing/galleryPhotos";
it("keeps supplied photo descriptions and supplies distinct neutral fallbacks", () => {
  expect(galleryPhotoAlt({ src: "/photo.webp", alt: "Provided description" }, 0, 25)).toBe("Provided description");
  const alts = Array.from({ length: 25 }, (_, i) => galleryPhotoAlt({ src: `/photo-${i}.webp` }, i, 25));
  expect(new Set(alts).size).toBe(25);
  expect(alts[2]).toBe("RegenHub community photo 3 of 25");
});

it("pairs every light fill token with a defined dark foreground", () => {
  const css = source("app/globals.css");
  for (const token of ["accent-foreground", "secondary-foreground", "card-foreground", "input"]) {
    expect(css).toMatch(new RegExp(`--color-${token}: var\\(--${token}\\)`));
    expect(css).toMatch(new RegExp(`\\n\\s*--${token}: `));
  }
  // The book's accent (walnut) is dark, so its foreground is the light paper ink.
  expect(css).toMatch(/--accent-foreground: var\(--primary-foreground\)/);
});

it("keeps ghost and outline hovers as a subtle tint so caller text colours stay readable", () => {
  const button = source("components/ui/button.tsx");
  expect(button).not.toMatch(/hover:bg-accent/);
  expect(button).toMatch(/ghost: "hover:bg-ink\/10"/);
});
