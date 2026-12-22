import { expect, it } from "vitest";
import { plainWords } from "./badge";

it("turns enum values and lowercase labels into plain sentence-case words", () => {
  expect(plainWords("past_due")).toBe("Past due");
  expect(plainWords("trialing")).toBe("Trial");
  expect(plainWords("canceled")).toBe("Canceled");
  expect(plainWords("no code")).toBe("No code");
  expect(plainWords("thumb-turn")).toBe("Thumb-turn");
  // what a caller capitalised stays as written: proper nouns, acronyms, figures
  expect(plainWords("Card · Stripe")).toBe("Card · Stripe");
  expect(plainWords("Admin")).toBe("Admin");
  expect(plainWords("PDS error")).toBe("PDS error");
  expect(plainWords("$250/mo")).toBe("$250/mo");
});

// T-1514: a "needs you" badge carries a shape, not only ochre, so it reads apart from a calm one in greyscale.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Badge } from "./badge";
import { STATUS_SHAPE } from "./status-mark";

it("a needs-you badge has a mark (danger a diamond, warn a triangle); a calm one has none", () => {
  expect(renderToStaticMarkup(createElement(Badge, { variant: "destructive" }, "past_due"))).toContain('data-tone="danger"');
  expect(renderToStaticMarkup(createElement(Badge, { className: "text-danger" }, "Failed"))).toContain('data-tone="danger"');
  expect(renderToStaticMarkup(createElement(Badge, { className: "text-warn" }, "Late"))).toContain('data-tone="warn"');
  expect(renderToStaticMarkup(createElement(Badge, {}, "active"))).not.toContain("data-tone");
});

it("each status tone has its own shape", () => {
  const shape = (c: string) => c.split(" ").filter((k) => !/^(?:bg|border)-(?:ok|warn|danger|note)$/.test(k)).join(" ");
  const shapes = Object.values(STATUS_SHAPE).map(shape);
  expect(new Set(shapes).size).toBe(shapes.length);
});
