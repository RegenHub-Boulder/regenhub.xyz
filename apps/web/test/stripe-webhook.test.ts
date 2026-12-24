import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makePgDb, type PgDb } from "./pgDb";

/**
 * The Stripe webhook (audit A-35, A-44/S-16, B-05) and the card checkout's double-subscribe guard (B-04), on a real
 * Postgres with every migration. Events are signed and checked by the real Stripe SDK. Faked: Stripe's API, the locks,
 * the mail service (sendEmail) and Telegram (fetch).
 */
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createServiceClient: vi.fn() }));
vi.mock("@/lib/stripe", async (orig) => ({
  ...await orig<typeof import("@/lib/stripe")>(),
  getStripe: vi.fn(), isStripeConfigured: () => true, getOrCreateCustomer: vi.fn(async () => ({ id: "cus_7" })),
}));
vi.mock("@/lib/email", async (orig) => ({ ...await orig<typeof import("@/lib/email")>(), sendEmail: vi.fn(async () => true) }));
vi.mock("@regenhub/shared", async (orig) => ({
  ...await orig<typeof import("@regenhub/shared")>(),
  setUserCode: vi.fn(async () => [{ entity: "lock.front_door_lock", ok: true }]), clearUserCode: vi.fn(),
}));

import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/admin";
import { getStripe } from "@/lib/stripe";
import { sendEmail } from "@/lib/email";
import { POST as webhook } from "@/app/api/webhooks/stripe/route";
import { sweepPaidBesideSubsidy } from "@/lib/stripeSubscriptionSync";
import { POST as subscribe } from "@/app/api/membership/subscribe/route";

const SECRET = "whsec_test_only";
const sdk = new Stripe("sk_test_only");
let db: PgDb;
let chat: string[];
let checkout: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  vi.clearAllMocks();
  db = await makePgDb();
  await db.sql(`insert into members (id, name, email, member_type, stripe_customer_id, member_approved, desk_access)
    values (7, 'Pat_Example', 'pat@example.test', 'day_pass', 'cus_7', true, true), (1, 'Ada', 'ada@example.test', 'day_pass', null, true, true)`);
  vi.mocked(createServiceClient).mockReturnValue({ ...db, auth: { signInWithOtp: async () => ({ error: null }) } } as never);
  vi.mocked(createClient).mockResolvedValue({ auth: { getUser: async () => ({ data: { user: null } }) } } as never);
  checkout = vi.fn(async () => ({ id: "cs_1", url: "https://checkout.example/1" }));
  vi.mocked(getStripe).mockReturnValue({ webhooks: sdk.webhooks, checkout: { sessions: { create: checkout } } } as never);
  chat = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    chat.push(JSON.parse(String(init.body)).text);
    return new Response("{}");
  }));
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", SECRET);
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "t");
  vi.stubEnv("TELEGRAM_GROUP_CHAT_ID", "-1");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await db.close();
});

function deliver(id: string, type: string, object: unknown, secret = SECRET) {
  const payload = JSON.stringify({ id, object: "event", type, data: { object } });
  return webhook(new Request("http://localhost/api/webhooks/stripe", {
    method: "POST", body: payload, headers: { "stripe-signature": sdk.webhooks.generateTestHeaderString({ payload, secret }) },
  }));
}

const passSession = { id: "cs_pass", mode: "payment", payment_status: "paid", client_reference_id: "7", amount_total: 3000, payment_intent: "pi_1", metadata: { kind: "day_pass" } };
const sub = (over: Record<string, unknown> = {}) => ({
  id: "sub_1", customer: "cus_7", status: "active", cancel_at_period_end: false, canceled_at: null, schedule: null, discounts: [],
  metadata: { plan_key: "member_basic", member_id: "7" },
  items: { data: [{ id: "si_1", price: { id: "price_1", unit_amount: 3000 }, current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400 }] },
  ...over,
});
const balance = async () => (await db.sql("select day_passes_balance b from members where id = 7"))[0].b;
const eventRow = async (id: string) => (await db.sql("select status, member_id, error_message from webhook_events where stripe_event_id = $1", [id]))[0];
const subsidize = (plan = "cold_desk") => db.sql("select set_subsidized_membership(7, $1, 'Facilities', null, 1, true)", [plan]);

describe("checkout.session.completed", () => {
  it("credits a paid day pass once, whatever Stripe redelivers, and records who it was for", async () => {
    expect((await deliver("evt_1", "checkout.session.completed", passSession)).status).toBe(200);
    expect(await balance()).toBe(1);
    expect(await eventRow("evt_1")).toEqual({ status: "ok", member_id: 7, error_message: null });
    // The same event again, and the same session under another event id.
    expect(await (await deliver("evt_1", "checkout.session.completed", passSession)).json()).toMatchObject({ deduped: true, prior_status: "ok" });
    expect((await deliver("evt_2", "checkout.session.completed", passSession)).status).toBe(200);
    expect(await balance()).toBe(1);
    expect(await db.sql("select member_id, amount_cents from purchases")).toEqual([{ member_id: 7, amount_cents: 3000 }]);
  });

  it("an unpaid session credits nothing; a subscription session waits for its subscription event", async () => {
    await deliver("evt_1", "checkout.session.completed", { ...passSession, payment_status: "unpaid" });
    await deliver("evt_2", "checkout.session.completed", { id: "cs_sub", mode: "subscription", payment_status: "paid" });
    expect(await balance()).toBe(0);
    expect(await db.sql("select id from subscriptions")).toEqual([]);
  });

  it("refuses an event signed with another secret, writing nothing", async () => {
    expect((await deliver("evt_1", "checkout.session.completed", passSession, "whsec_other")).status).toBe(400);
    expect(await db.sql("select id from webhook_events")).toEqual([]);
  });
});

describe("failed payments", () => {
  it("starts the grace clock once, emails the member once, and clears it when they pay", async () => {
    await deliver("evt_new", "customer.subscription.created", sub());
    const failed = { id: "in_1", customer: "cus_7", parent: { subscription_details: { subscription: "sub_1" } } };
    await deliver("evt_f1", "invoice.payment_failed", failed);
    const since = (await db.sql("select past_due_since s from subscriptions"))[0].s;
    expect(since).toBeTruthy();
    await deliver("evt_f2", "invoice.payment_failed", failed);
    expect((await db.sql("select past_due_since s from subscriptions"))[0].s).toEqual(since);

    await deliver("evt_pd", "customer.subscription.updated", sub({ status: "past_due" }));
    await deliver("evt_pd2", "customer.subscription.updated", sub({ status: "past_due" }));
    const reminders = vi.mocked(sendEmail).mock.calls.filter(([m]) => m.kind === "payment_failed");
    expect(reminders.map(([m]) => m.to)).toEqual(["pat@example.test"]);
    expect(await db.sql("select status, past_due_since is not null due from subscriptions")).toEqual([{ status: "past_due", due: true }]);

    await deliver("evt_ok", "customer.subscription.updated", sub());
    expect(await db.sql("select status, past_due_since from subscriptions")).toEqual([{ status: "active", past_due_since: null }]);
    expect(chat.at(-1)).toMatch(/payment recovered/);
  });
});

describe("one delivery of an event at a time (A-44)", () => {
  const seedEvent = (status: string, ageMs: number) => db.sql(
    "insert into webhook_events (stripe_event_id, event_type, status, received_at) values ('evt_1', 'checkout.session.completed', $1, $2)",
    [status, new Date(Date.now() - ageMs).toISOString()]);

  it("a redelivery while the first is running does nothing and isn't acknowledged, so Stripe asks again", async () => {
    await seedEvent("processing", 60_000);
    const res = await deliver("evt_1", "checkout.session.completed", passSession);
    expect(res.status).toBe(409);
    expect(res.headers.get("Retry-After")).toBe("300");
    expect(await balance()).toBe(0);
    expect(await eventRow("evt_1")).toMatchObject({ status: "processing" });
  });

  it.each([["one whose delivery died", "processing", 6 * 60_000], ["one that errored", "error", 1000]])(
    "%s is run again, by exactly one of two redeliveries at once", async (_label, status, age) => {
      await seedEvent(status, age);
      const codes = await Promise.all([1, 2].map(async () => (await deliver("evt_1", "checkout.session.completed", passSession)).status));
      expect([[200, 200], [200, 409]]).toContainEqual(codes.sort()); // 200 twice when the second came after the first finished
      expect(await balance()).toBe(1);
      expect(vi.mocked(sendEmail)).toHaveBeenCalledTimes(1);
      expect(await eventRow("evt_1")).toMatchObject({ status: "ok", member_id: 7 });
    });

  it("two takeovers that read the same stale claim: the second finds it gone and stands down", async () => {
    await seedEvent("processing", 6 * 60_000);
    // Another redelivery takes the claim between this one's read and its write (the insert's hook runs first).
    db.beforeNextWrite("webhook_events", () => {});
    db.beforeNextWrite("webhook_events", () => db.sql("update webhook_events set received_at = now() where stripe_event_id = 'evt_1'"));
    expect((await deliver("evt_1", "checkout.session.completed", passSession)).status).toBe(409);
    expect(await balance()).toBe(0);
  });

  it("a delivery that lost its claim doesn't write over the one that took it", async () => {
    // Taken over while this one was still working: the last write is its own completion.
    db.beforeNextWrite("purchases", () => db.sql("update webhook_events set received_at = now() + interval '1 second' where stripe_event_id = 'evt_1'"));
    await deliver("evt_1", "checkout.session.completed", passSession);
    expect(await eventRow("evt_1")).toMatchObject({ status: "processing" });
  });
});

describe("a card membership landing beside a live subsidy (B-05)", () => {
  const member = async () => (await db.sql("select member_type, pin_code_slot is not null door from members where id = 7"))[0];

  it("records what they pay, leaves the subsidized desk alone, and tells an admin once", async () => {
    await subsidize();
    expect((await deliver("evt_1", "customer.subscription.created", sub())).status).toBe(200);
    expect(await db.sql("select payment_rail, plan_key, status from subscriptions order by id")).toEqual([
      { payment_rail: "subsidized", plan_key: "cold_desk", status: "active" },
      { payment_rail: "stripe", plan_key: "member_basic", status: "active" },
    ]);
    expect(await member()).toEqual({ member_type: "cold_desk", door: true }); // not moved down to day passes
    await deliver("evt_2", "customer.subscription.updated", sub());
    expect(chat.filter((t) => /already covers their Cold Desk/.test(t))).toHaveLength(1);
    expect(chat.find((t) => /already covers/.test(t))).toContain("Pat\\_Example now pays for Member + 1 day/mo ($30/mo)");
    expect(await db.sql("select target_id, payload->>'stripe_subscription_id' s, payload->>'subsidy_plan_key' p from admin_actions where action = 'paid_beside_subsidy'"))
      .toEqual([{ target_id: "7", s: "sub_1", p: "cold_desk" }]);
  });

  const alerts = () => chat.filter((t) => /already covers/.test(t)).length;
  const actions = async () => (await db.sql("select action from admin_actions where action like 'paid_beside%'")).map((r) => r.action);
  const age = () => db.sql("update admin_actions set created_at = now() - interval '6 minutes' where action like 'paid_beside%'");

  it("created and updated arriving at once: one alert", async () => {
    await subsidize();
    // The other event's whole alert lands between this one's sync and its own claim.
    db.beforeNextWrite("admin_actions", () => deliver("evt_2", "customer.subscription.updated", sub()));
    expect((await deliver("evt_1", "customer.subscription.created", sub())).status).toBe(200);
    expect(alerts()).toBe(1);
    expect(await actions()).toEqual(["paid_beside_subsidy"]);
  });

  it.each([
    ["Telegram answers 429", () => vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 429 })))],
    ["the network fails", () => vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("down"); }))],
    ["Telegram isn't set up", () => vi.stubEnv("TELEGRAM_BOT_TOKEN", "")],
  ])("%s: the alert waits, and goes out once when the chat is back", async (_l, breakChat) => {
    await subsidize();
    const works = globalThis.fetch;
    breakChat();
    expect((await deliver("evt_1", "customer.subscription.created", sub())).status).toBe(200);
    expect(await actions()).toEqual(["paid_beside_subsidy_pending"]);
    await age();
    expect(await sweepPaidBesideSubsidy(db as never)).toEqual({ sent: 0, failed: true });
    vi.stubGlobal("fetch", works);
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "t");
    expect(await sweepPaidBesideSubsidy(db as never)).toEqual({ sent: 0, failed: false }); // tried a moment ago
    await age();
    const both = await Promise.all([sweepPaidBesideSubsidy(db as never), sweepPaidBesideSubsidy(db as never)]);
    expect(both.map((r) => r.sent).sort()).toEqual([0, 1]);
    await age();
    await deliver("evt_2", "customer.subscription.updated", sub());
    expect(alerts()).toBe(1);
    expect(await actions()).toEqual(["paid_beside_subsidy"]);
  });

  it("an alert still waiting: kept while the card is past due or set to end, dropped once that membership has ended", async () => {
    await subsidize();
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
    await deliver("evt_1", "customer.subscription.created", sub());
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "t");
    for (const [status, ending, action] of [["past_due", false, "paid_beside_subsidy_pending"], ["active", true, "paid_beside_subsidy_pending"], ["canceled", true, "paid_beside_subsidy_dropped"]]) {
      await db.sql("update subscriptions set status = $1, cancel_at_period_end = $2 where payment_rail = 'stripe'", [status, ending]);
      await age();
      expect(await sweepPaidBesideSubsidy(db as never)).toEqual({ sent: 0, failed: false });
      expect(await actions()).toEqual([action]);
    }
    expect(alerts()).toBe(0);
  });

  it("a retried alert names today's plan, and keeps the day the overlap began", async () => {
    await subsidize();
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
    await deliver("evt_1", "customer.subscription.created", sub());
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "t");
    await age();
    await db.sql("update subscriptions set plan_key = 'hot_desk', monthly_cents = 25000 where payment_rail = 'stripe'");
    expect(await sweepPaidBesideSubsidy(db as never)).toEqual({ sent: 1, failed: false });
    expect(chat.at(-1)).toContain("now pays for Hot Desk ($250/mo)");
    expect(await db.sql("select created_at = (payload->>'seen_at')::timestamptz same from admin_actions where action = 'paid_beside_subsidy'")).toEqual([{ same: true }]);
  });

  it("an alert that can't be recorded: the event's own message still goes out, and Stripe's retry records it", async () => {
    await deliver("evt_1", "customer.subscription.created", sub());
    await subsidize();
    await db.sql("update subscriptions set created_at = now() + interval '1 minute' where payment_rail = 'stripe'");
    await db.exec(`create function refuse() returns trigger language plpgsql as $$ begin raise exception 'down'; end $$;
      create trigger refuse before insert on admin_actions for each row execute function refuse();`);
    const ending = sub({ cancel_at_period_end: true });
    expect((await deliver("evt_2", "customer.subscription.updated", ending)).status).toBe(500);
    await db.exec("drop trigger refuse on admin_actions");
    expect((await deliver("evt_2", "customer.subscription.updated", ending)).status).toBe(200);
    expect(chat.filter((t) => /cancellation queued/.test(t))).toHaveLength(1);
    expect(alerts()).toBe(1);
  });

  it("paying for a different desk: the subsidy's desk holds until it ends, then the one they pay for", async () => {
    await subsidize();
    await deliver("evt_1", "customer.subscription.created", sub({ metadata: { plan_key: "hot_desk", member_id: "7" } }));
    expect(await member()).toEqual({ member_type: "cold_desk", door: true });
    const { endSubsidy } = await import("@/lib/membershipAdjust");
    const end = () => endSubsidy(db as never, { memberId: 7, actorMemberId: 1, reason: null });
    // The move to the paid desk fails after the subsidy ended: trying again finishes it.
    db.beforeNextWrite("members", () => db.exec(`create function refuse() returns trigger language plpgsql as $$ begin raise exception 'down'; end $$;
      create trigger refuse before update on members for each row execute function refuse();`));
    await expect(end()).rejects.toMatchObject({ message: expect.stringContaining("down") });
    await db.exec("drop trigger refuse on members");
    expect(await end()).toMatchObject({ outcome: "already_ended", door: { keptByPaidDesk: true } });
    expect(await member()).toEqual({ member_type: "hot_desk", door: true });
  });

  it("says nothing about the card membership a subsidy is replacing, nor without a subsidy", async () => {
    await deliver("evt_1", "customer.subscription.created", sub());
    expect(await member()).toEqual({ member_type: "day_pass", door: false });
    await subsidize();
    await deliver("evt_2", "customer.subscription.updated", sub());
    expect(await db.sql("select id from admin_actions where action = 'paid_beside_subsidy'")).toEqual([]);
  });
});

describe("POST /api/membership/subscribe: one live membership (B-04)", () => {
  const ask = () => subscribe(new Request("http://localhost/api/membership/subscribe", {
    method: "POST", body: JSON.stringify({ plan_key: "member_basic", email: "pat@example.test" }),
  }));

  it("opens a checkout with none, and refuses beside a paid row, a subsidy, or both at once", async () => {
    expect((await ask()).status).toBe(200);
    expect(checkout).toHaveBeenCalledTimes(1);
    await deliver("evt_1", "customer.subscription.created", sub());
    expect((await ask()).status).toBe(409);
    await subsidize();
    const both = await ask(); // two live rows: maybeSingle's error used to read as "none"
    expect(both.status).toBe(409);
    expect((await both.json()).error).toMatch(/\/portal to manage it/);
    await db.sql("update subscriptions set status = 'canceled' where payment_rail = 'stripe'");
    // Signed out, anyone can type Pat's email: the answer is the one any live membership gets.
    expect(await (await ask()).json()).toEqual({ error: "You already have an active subscription. Visit /portal to manage it." });
    await db.sql("insert into auth.users (id, email) values ('00000000-0000-4000-8000-0000000000a7', 'pat@example.test')");
    await db.sql("update members set supabase_user_id = '00000000-0000-4000-8000-0000000000a7' where id = 7");
    vi.mocked(createClient).mockResolvedValue({ auth: { getUser: async () => ({ data: { user: { id: "00000000-0000-4000-8000-0000000000a7", email: "pat@example.test" } } }) } } as never);
    expect((await (await ask()).json()).error).toMatch(/hub covers your membership/);
    expect(checkout).toHaveBeenCalledTimes(1);
  });

  it("refuses when the check itself fails", async () => {
    const broken = { select: () => broken, eq: () => broken, in: () => broken, maybeSingle: async () => FAIL, then: (r: (v: unknown) => unknown) => Promise.resolve(FAIL).then(r) };
    vi.mocked(createServiceClient).mockReturnValue({ ...db, from: (t: string) => (t === "subscriptions" ? broken : db.from(t)) } as never);
    expect((await ask()).status).toBe(500);
    expect(checkout).not.toHaveBeenCalled();
  });
});
const FAIL = { data: null, error: { code: "57014", message: "timeout" } };
