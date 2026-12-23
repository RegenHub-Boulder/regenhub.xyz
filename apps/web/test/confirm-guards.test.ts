// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Accidental-action guards (T-1512), driven as an admin or member would in a DOM: a group mail needs a preview of the
 * current settings and a confirm naming the count and subject; Revoke never pre-ticks a refund and says what it does in
 * plain words; a plan change waits for a confirm showing old → new and price.
 */
const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }));

import { CommunicationsComposer } from "../src/components/admin/CommunicationsComposer";
import { SubscriptionCard } from "../src/components/admin/SubscriptionCard";
import { ChangePlanButton } from "../src/components/portal/ChangePlanButton";

let host: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn();

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const render = (el: React.ReactElement) => act(async () => root.render(el));
const buttons = () => Array.from(host.querySelectorAll("button"));
const button = (text: RegExp) => {
  const found = buttons().find((b) => text.test(b.textContent ?? ""));
  if (!found) throw new Error(`no button ${text}; have: ${buttons().map((b) => b.textContent).join(" | ")}`);
  return found;
};
const click = (el: HTMLElement) => act(async () => el.click());
async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const ok = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
const sentBodies = () => fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string));

describe("Send to a group", () => {
  async function previewed() {
    await render(React.createElement(CommunicationsComposer));
    await type(host.querySelector("#batch_id")!, "2026-12-test");
    await type(host.querySelector("#subject")!, "Hello {firstName}");
    await type(host.querySelector("#body")!, "<p>Hi</p>");
    fetchMock.mockImplementationOnce(() => ok({ preview: true, total: 3, recipients: [] }));
    await click(button(/Preview audience/));
  }

  it("asks before sending, naming the count and subject; Cancel sends nothing", async () => {
    await previewed();
    await click(button(/Send to 3 people/));
    expect(fetchMock).toHaveBeenCalledTimes(1); // only the preview
    expect(host.textContent).toContain("Send “Hello {firstName}” to 3 people now?");
    await click(button(/^Cancel$/));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await click(button(/Send to 3 people/));
    fetchMock.mockImplementationOnce(() => ok({ preview: false, total: 3, sent: 3, failed: 0, results: [] }));
    await click(button(/Yes, send to 3/));
    expect(sentBodies()[1]).toMatchObject({ preview: false, subject: "Hello {firstName}", batch_id: "2026-12-test" });
  });

  it("a change after the preview disables Send until it is previewed again", async () => {
    await previewed();
    expect(button(/Send to 3 people/).disabled).toBe(false);
    await type(host.querySelector("#subject")!, "Something else");
    expect(button(/Send to \? people/).disabled).toBe(true);
    expect(host.textContent).toContain("Preview again before sending");
    // Back to exactly what was previewed: that preview is current again.
    await type(host.querySelector("#subject")!, "Hello {firstName}");
    expect(button(/Send to 3 people/).disabled).toBe(false);
  });
});

describe("Revoke access", () => {
  const props = {
    memberId: 7, memberName: "Pat Example", activeSubscription: null, subscription: null, invoices: [],
    recentPurchases: [{ id: 1, kind: "day_pass", amount_cents: 3000, stripe_payment_intent: "pi_1", created_at: "2026-12-01T00:00:00Z" }],
  };
  const revokeBodies = () => fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith("/revoke"))
    .map(([, init]) => JSON.parse((init as RequestInit).body as string));
  beforeEach(() => {
    fetchMock.mockImplementation((url: string) =>
      String(url).endsWith("/waive-invoice") ? ok({ invoices: [] }) : Promise.reject(new Error(`unexpected fetch ${url}`)));
  });

  it("doesn't pre-tick the refund, says what happens in plain words, and sends refund: false", async () => {
    await render(React.createElement(SubscriptionCard, props as never));
    await click(button(/Revoke access/));
    const box = host.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    expect(box.checked).toBe(false);
    expect(host.textContent).not.toMatch(/disabled = true/);
    expect(host.textContent).toMatch(/door code and any guest codes stop working, their account is disabled/);
    fetchMock.mockImplementationOnce(() => ok({ revoked: true, cancel_errors: [], lock_warnings: [], warnings: [] }));
    await click(button(/Confirm revoke/));
    expect(revokeBodies()[0]).toEqual({ refund_last_purchase: false });
  });

  it("shows anything left to do by hand after a revoke", async () => {
    await render(React.createElement(SubscriptionCard, props as never));
    await click(button(/Revoke access/));
    fetchMock.mockImplementationOnce(() => ok({ revoked: true, cancel_errors: [{ error: "Stripe isn't configured here." }], lock_warnings: [], warnings: [] }));
    await click(button(/Confirm revoke/));
    expect(host.textContent).toContain("Access revoked, with one thing to finish by hand: Stripe isn't configured here.");
  });
});

describe("Change plan", () => {
  it("waits for a confirm showing old plan → new plan and price", async () => {
    await render(React.createElement(ChangePlanButton, { currentPlanKey: "member_basic", currentMonthlyCents: 3000 }));
    await click(button(/Change plan/));
    await click(button(/Member \+ 2 days\/mo/));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(host.textContent).toMatch(/Member \+ 1 day\/mo \(\$30\/mo\) → Member \+ 2 days\/mo \(\$\d+\/mo\), starting now/);

    await click(button(/^Cancel$/));
    expect(host.textContent).not.toMatch(/→/);
    expect(fetchMock).not.toHaveBeenCalled();

    await click(button(/Member \+ 2 days\/mo/));
    fetchMock.mockImplementationOnce(() => ok({ ok: true }));
    await click(button(/^Confirm$/));
    expect(sentBodies()).toEqual([{ plan_key: "member_2day" }]);
  });
});
