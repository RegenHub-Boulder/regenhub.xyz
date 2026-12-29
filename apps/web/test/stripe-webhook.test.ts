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
import { clearSlotSafely, clearUserCode, withLockWriter } from "@regenhub/shared";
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

describe("customer.subscription.deleted: database errors trigger Stripe retry safely", () => {
  const deskSub = (over: Record<string, unknown> = {}) => sub({
    metadata: { plan_key: "hot_desk", member_id: "7" },
    items: { data: [{ id: "si_1", price: { id: "price_hot_desk", unit_amount: 25000 }, current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400 }] },
    ...over,
  });
  const memberState = async () => (await db.sql("select member_type, pin_code_slot from members where id = 7"))[0];
  const subStatus = async () => (await db.sql("select status from subscriptions where stripe_subscription_id = 'sub_1'"))[0]?.status;

  async function seedDeskMember() {
    expect((await deliver("evt_create_desk", "customer.subscription.created", deskSub())).status).toBe(200);
    const m = await memberState();
    expect(m.member_type).toBe("hot_desk");
    expect(m.pin_code_slot).toBeTruthy();
    chat.length = 0;
    vi.mocked(sendEmail).mockClear();
    vi.mocked(clearUserCode).mockReset().mockResolvedValue([{ entity: "lock.front_door_lock", ok: true }]);
    return m.pin_code_slot as number;
  }

  it("returns 500 when the subscription update fails, and Stripe's retry downgrades and alerts once", async () => {
    const slot = await seedDeskMember();
    await db.exec(`create function fail_sub_update() returns trigger language plpgsql as $$
      begin raise exception 'subscriptions update down'; end $$;
      create trigger fail_sub_update before update on subscriptions for each row execute function fail_sub_update();`);

    const deleted = deskSub({ status: "canceled" });
    expect((await deliver("evt_del_1", "customer.subscription.deleted", deleted)).status).toBe(500);
    expect(await eventRow("evt_del_1")).toMatchObject({ status: "error", error_message: expect.stringContaining("subscriptions update down") });
    expect(await subStatus()).toBe("active");
    expect(await memberState()).toEqual({ member_type: "hot_desk", pin_code_slot: slot });
    expect(clearUserCode).not.toHaveBeenCalled();
    expect(chat).toEqual([]);
    expect(sendEmail).not.toHaveBeenCalled();

    await db.exec("drop trigger fail_sub_update on subscriptions");
    expect((await deliver("evt_del_1", "customer.subscription.deleted", deleted)).status).toBe(200);
    expect(await eventRow("evt_del_1")).toEqual({ status: "ok", member_id: 7, error_message: null });
    expect(await subStatus()).toBe("canceled");
    expect(await memberState()).toEqual({ member_type: "day_pass", pin_code_slot: null });
    expect(clearUserCode).toHaveBeenCalledTimes(1);
    expect(clearUserCode).toHaveBeenCalledWith(slot);
    expect(chat.filter((t) => /subscription ended/.test(t))).toHaveLength(1);
    expect(vi.mocked(sendEmail).mock.calls.filter(([m]) => m.kind === "subscription_ended")).toHaveLength(1);

    // Duplicate redelivery after 200 does nothing.
    expect(await (await deliver("evt_del_1", "customer.subscription.deleted", deleted)).json()).toMatchObject({ deduped: true, prior_status: "ok" });
    expect(clearUserCode).toHaveBeenCalledTimes(1);
    expect(chat.filter((t) => /subscription ended/.test(t))).toHaveLength(1);
    expect(vi.mocked(sendEmail).mock.calls.filter(([m]) => m.kind === "subscription_ended")).toHaveLength(1);
  });

  it("returns 500 when the member lookup fails, and Stripe's retry downgrades and alerts once", async () => {
    const slot = await seedDeskMember();
    const brokenSelect = {
      select: () => brokenSelect, eq: () => brokenSelect, returns: () => brokenSelect,
      maybeSingle: async () => FAIL,
    };
    const defaultClient = { ...db, auth: { signInWithOtp: async () => ({ error: null }) } };
    vi.mocked(createServiceClient).mockReturnValue({
      ...defaultClient,
      from: (t: string) => {
        if (t !== "subscriptions") return db.from(t);
        const real = db.from(t);
        return { ...real, select: () => brokenSelect };
      },
    } as never);

    const deleted = deskSub({ status: "canceled" });
    expect((await deliver("evt_del_2", "customer.subscription.deleted", deleted)).status).toBe(500);
    expect(await eventRow("evt_del_2")).toMatchObject({ status: "error", error_message: expect.stringContaining("timeout") });
    expect(await subStatus()).toBe("canceled");
    expect(await memberState()).toEqual({ member_type: "hot_desk", pin_code_slot: slot });
    expect(clearUserCode).not.toHaveBeenCalled();
    expect(chat).toEqual([]);
    expect(sendEmail).not.toHaveBeenCalled();

    vi.mocked(createServiceClient).mockReturnValue(defaultClient as never);
    expect((await deliver("evt_del_2", "customer.subscription.deleted", deleted)).status).toBe(200);
    expect(await eventRow("evt_del_2")).toEqual({ status: "ok", member_id: 7, error_message: null });
    expect(await memberState()).toEqual({ member_type: "day_pass", pin_code_slot: null });
    expect(clearUserCode).toHaveBeenCalledTimes(1);
    expect(clearUserCode).toHaveBeenCalledWith(slot);
    expect(chat.filter((t) => /subscription ended/.test(t))).toHaveLength(1);
    expect(vi.mocked(sendEmail).mock.calls.filter(([m]) => m.kind === "subscription_ended")).toHaveLength(1);
  });

  it("returns 500 when the member update fails without false alerts, and Stripe's retry finishes once", async () => {
    const slot = await seedDeskMember();
    await db.exec(`create function fail_member_update() returns trigger language plpgsql as $$
      begin raise exception 'members update down'; end $$;
      create trigger fail_member_update before update on members for each row execute function fail_member_update();`);

    const deleted = deskSub({ status: "canceled" });
    expect((await deliver("evt_del_3", "customer.subscription.deleted", deleted)).status).toBe(500);
    expect(await eventRow("evt_del_3")).toMatchObject({ status: "error", error_message: expect.stringContaining("members update down") });
    expect(await memberState()).toEqual({ member_type: "hot_desk", pin_code_slot: slot });
    expect(chat).toEqual([]);
    expect(sendEmail).not.toHaveBeenCalled();

    await db.exec("drop trigger fail_member_update on members");
    expect((await deliver("evt_del_3", "customer.subscription.deleted", deleted)).status).toBe(200);
    expect(await eventRow("evt_del_3")).toEqual({ status: "ok", member_id: 7, error_message: null });
    expect(await memberState()).toEqual({ member_type: "day_pass", pin_code_slot: null });
    expect(chat.filter((t) => /subscription ended/.test(t))).toHaveLength(1);
    expect(vi.mocked(sendEmail).mock.calls.filter(([m]) => m.kind === "subscription_ended")).toHaveLength(1);

    // Duplicate redelivery after 200 does nothing.
    expect(await (await deliver("evt_del_3", "customer.subscription.deleted", deleted)).json()).toMatchObject({ deduped: true, prior_status: "ok" });
    expect(chat.filter((t) => /subscription ended/.test(t))).toHaveLength(1);
    expect(vi.mocked(sendEmail).mock.calls.filter(([m]) => m.kind === "subscription_ended")).toHaveLength(1);
  });

  /** The desk's deleted event fails at the member update; `rejoin` runs before Stripe sends it again. */
  async function retryAfter(rejoin: () => Promise<unknown>) {
    const slot = await seedDeskMember();
    await db.exec(`create function fail_member_update() returns trigger language plpgsql as $$
      begin raise exception 'members update down'; end $$;
      create trigger fail_member_update before update on members for each row execute function fail_member_update();`);
    const deleted = deskSub({ status: "canceled" });
    expect((await deliver("evt_del_4", "customer.subscription.deleted", deleted)).status).toBe(500);
    await db.exec("drop trigger fail_member_update on members");
    await rejoin();
    chat.length = 0;
    vi.mocked(clearUserCode).mockClear();
    vi.mocked(sendEmail).mockClear();
    expect((await deliver("evt_del_4", "customer.subscription.deleted", deleted)).status).toBe(200);
    return slot;
  }
  const rejoinDesk = async () => expect((await deliver("evt_new_2", "customer.subscription.created", deskSub({ id: "sub_2" }))).status).toBe(200);

  it.each([
    ["a new desk plan", rejoinDesk],
    ["a new desk plan already past due, in its grace week", async () => {
      await rejoinDesk();
      await db.sql("update subscriptions set status = 'past_due', past_due_since = now() where stripe_subscription_id = 'sub_2'");
    }],
    ["a crypto desk set to become a daily plan", async () => {
      await rejoinDesk();
      await db.sql("insert into member_wallets (id, member_id, address, verification_method) values (3, 7, '0x1111111111111111111111111111111111111111', 'signature')");
      await db.sql(`update subscriptions set payment_rail = 'onchain', wallet_id = 3, stripe_subscription_id = null, stripe_customer_id = null, stripe_price_id = null, plan_key = 'member_2day',
        pending_plan_key = 'member_2day', pending_plan_from = 'hot_desk', pending_plan_at = now() + interval '9 days' where stripe_subscription_id = 'sub_2'`);
    }],
  ])("a retry that lands after they rejoined on %s leaves the desk and door code alone", async (_what, rejoin) => {
    const slot = await retryAfter(rejoin);
    expect(await memberState()).toEqual({ member_type: "hot_desk", pin_code_slot: slot });
    expect(clearUserCode).not.toHaveBeenCalled();
    expect(chat).toEqual([expect.stringMatching(/Hot Desk subscription ended; their other membership keeps the Hot Desk\. If their door code doesn't work, run Lock Sync/)]);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("a desk the past-due sweep already took doesn't keep the door", async () => {
    const slot = await retryAfter(async () => {
      await rejoinDesk();
      await db.sql("update subscriptions set status = 'past_due', past_due_since = now() - interval '9 days', access_disabled_at = now() where stripe_subscription_id = 'sub_2'");
    });
    expect(await memberState()).toEqual({ member_type: "day_pass", pin_code_slot: null });
    expect(clearUserCode).toHaveBeenCalledWith(slot);
  });

  it("a retry that lands after they rejoined on a daily plan clears the old desk, without telling them their membership ended", async () => {
    const slot = await retryAfter(async () => {
      expect((await deliver("evt_new_3", "customer.subscription.created", sub({ id: "sub_3" }))).status).toBe(200);
    });
    expect(await memberState()).toEqual({ member_type: "day_pass", pin_code_slot: null });
    expect(clearUserCode).toHaveBeenCalledWith(slot);
    expect(chat).toEqual([expect.stringContaining("Hot Desk subscription ended. They're on Member + 1 day/mo now.")]);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  /** An admin's save on the member page (member type changes need the door-code writer). */
  const setTypeByHand = (type: string) => withLockWriter(db as never, async () => {
    const { error } = await db.from("members").update({ member_type: type }).eq("id", 7);
    if (error) throw new Error(error.message);
  });

  it.each([["hub_friend", "Hub Friend"], ["cold_desk", "Cold Desk"]])("a retry that lands after an admin made them %s by hand leaves that alone, and says so (F1)", async (type, label) => {
    const slot = await retryAfter(() => setTypeByHand(type));
    expect(await memberState()).toEqual({ member_type: type, pin_code_slot: slot });
    expect(clearUserCode).not.toHaveBeenCalled();
    expect(chat).toEqual([expect.stringContaining(`they're set as ${label} on their member page, so that was left as it is`.slice(1))]);
    // A desk nobody pays for needs a look; a hub friend doesn't.
    expect(chat[0].includes("Action needed")).toBe(type === "cold_desk");
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it.each([[2 * 3600, "hot_desk"], [10 * 60, "day_pass"]])("a desk whose membership ended %i s ago ends as %s: after an hour it may be one given by hand (F1)", async (ago, type) => {
    const slot = await seedDeskMember();
    const ended_at = Math.floor(Date.now() / 1000) - ago;
    expect((await deliver("evt_del_6", "customer.subscription.deleted", deskSub({ status: "canceled", ended_at }))).status).toBe(200);
    expect(await subStatus()).toBe("canceled");
    const kept = type === "hot_desk";
    expect(await memberState()).toEqual({ member_type: type, pin_code_slot: kept ? slot : null });
    expect(clearUserCode).toHaveBeenCalledTimes(kept ? 0 : 1);
    expect(chat).toEqual([expect.stringContaining(kept ? "Action needed:* check" : "Now on day-pass status")]);
    expect(vi.mocked(sendEmail).mock.calls).toHaveLength(kept ? 0 : 1);
  });

  it("a try that finished answers 200 even when giving the door-code writer back fails, so no retry can take a later desk (F1)", async () => {
    await seedDeskMember();
    await db.exec(`alter function release_lock_writer(uuid) rename to release_lock_writer_gone;`);
    const deleted = deskSub({ status: "canceled" });
    expect((await deliver("evt_del_7", "customer.subscription.deleted", deleted)).status).toBe(200);
    expect(chat).toEqual([expect.stringContaining("Now on day-pass status")]);
  });

  it.each([
    ["that ended while this one ran", "'canceled', now(), null, null", "day_pass"],
    ["the past-due sweep already took", "'past_due', null, now() - interval '9 days', now()", "day_pass"],
    ["that ended before this one began", "'canceled', now() - interval '90 days', null, null", "cold_desk"],
  ])("on the desk of another membership %s", async (_what, state, type) => {
    await seedDeskMember();
    await db.exec(`insert into subscriptions (member_id, stripe_subscription_id, stripe_customer_id, stripe_price_id, plan_key, monthly_cents, status, canceled_at, past_due_since, access_disabled_at)
      values (7, 'sub_cold', 'cus_1', 'price_2', 'cold_desk', 50000, ${state});`);
    await setTypeByHand("cold_desk"); // the other desk synced last, or an admin gave it later
    expect((await deliver("evt_del_8", "customer.subscription.deleted", deskSub({ status: "canceled", ended_at: Math.floor(Date.now() / 1000) }))).status).toBe(200);
    expect((await memberState()).member_type).toBe(type);
    expect(clearUserCode).toHaveBeenCalledTimes(type === "day_pass" ? 1 : 0);
    expect(vi.mocked(sendEmail).mock.calls).toHaveLength(type === "day_pass" ? 1 : 0);
  });

  it("doesn't say their other membership keeps the desk when they aren't on it (F3)", async () => {
    await retryAfter(async () => {
      await rejoinDesk();
      await setTypeByHand("day_pass");
    });
    expect(chat).toHaveLength(1);
    expect(chat[0]).not.toContain("keeps the");
    expect(chat[0]).toContain("they also pay for a Hot Desk, but they're set as Day Pass");
  });

  it("records when the membership ended, not when the member asked to cancel or when the retry ran", async () => {
    await seedDeskMember();
    const asked = Math.floor(Date.parse("2026-11-05T18:00:00Z") / 1000);
    const ended = Math.floor(Date.parse("2026-11-30T18:00:00Z") / 1000);
    expect((await deliver("evt_del_5", "customer.subscription.deleted", deskSub({ status: "canceled", canceled_at: asked, ended_at: ended }))).status).toBe(200);
    const [{ at }] = await db.sql("select canceled_at at from subscriptions where stripe_subscription_id = 'sub_1'");
    expect(new Date(at as string).toISOString()).toBe("2026-11-30T18:00:00.000Z");
  });

  /** Every write to a subscription row fails until `drop trigger fail_sub_update on subscriptions`. */
  const failSubUpdates = () => db.exec(`create function fail_sub_update() returns trigger language plpgsql as $$
    begin raise exception 'subscriptions update down'; end $$;
    create trigger fail_sub_update before update on subscriptions for each row execute function fail_sub_update();`);
  const dailySub = () => {
    const daily = sub({ metadata: { plan_key: "member_2day", member_id: "7" } });
    vi.mocked(getStripe).mockReturnValue({
      webhooks: sdk.webhooks,
      checkout: { sessions: { create: checkout } },
      subscriptions: { retrieve: vi.fn(async () => daily) },
    } as never);
    return daily;
  };

  it("a switch whose desk ended but whose row write failed still says once that the door needs clearing", async () => {
    const slot = await seedDeskMember();
    const daily = dailySub();
    vi.mocked(clearUserCode).mockRejectedValueOnce(new Error("All locks failed"));
    await failSubUpdates();
    expect((await deliver("evt_switch_2", "customer.subscription.updated", daily)).status).toBe(500);
    expect((await deliver("evt_switch_2", "customer.subscription.updated", daily)).status).toBe(500);
    await db.exec("drop trigger fail_sub_update on subscriptions");
    expect((await deliver("evt_switch_2", "customer.subscription.updated", daily)).status).toBe(200);
    expect(await memberState()).toEqual({ member_type: "day_pass", pin_code_slot: slot });
    expect(chat).toHaveLength(1);
    expect(chat[0]).toContain("moved from Hot Desk to Member + 2 days/mo");
    expect(chat[0]).toContain(`clearing slot ${slot}: their old code may still open the door`);
  });

  it("a switch that a subsidy keeps on the desk is said once, by the retry that records it", async () => {
    await seedDeskMember();
    await subsidize("cold_desk");
    const daily = dailySub();
    await failSubUpdates();
    expect((await deliver("evt_switch_3", "customer.subscription.updated", daily)).status).toBe(500);
    await db.exec("drop trigger fail_sub_update on subscriptions");
    expect((await deliver("evt_switch_3", "customer.subscription.updated", daily)).status).toBe(200);
    expect(chat.filter((x) => x.includes("moved from Hot Desk"))).toHaveLength(1);
  });

  it("desk-to-daily retry after a post-switch alert error does not post a second move alert", async () => {
    await seedDeskMember();
    await subsidize("cold_desk");
    await db.sql("update subscriptions set created_at = now() + interval '1 minute' where payment_rail = 'stripe'");
    await db.exec(`create function refuse_alert() returns trigger language plpgsql as $$ begin raise exception 'down'; end $$;
      create trigger refuse_alert before insert on admin_actions for each row execute function refuse_alert();`);

    const daily = sub({
      metadata: { plan_key: "member_2day", member_id: "7" },
      items: { data: [{ id: "si_1", price: { id: "price_member_2day", unit_amount: 5000 }, current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400 }] },
    });
    vi.mocked(getStripe).mockReturnValue({
      webhooks: sdk.webhooks,
      checkout: { sessions: { create: checkout } },
      subscriptions: { retrieve: vi.fn(async () => daily) },
    } as never);

    expect((await deliver("evt_switch_1", "customer.subscription.updated", daily)).status).toBe(500);
    await db.exec("drop trigger refuse_alert on admin_actions");
    expect((await deliver("evt_switch_1", "customer.subscription.updated", daily)).status).toBe(200);
    expect(chat.filter((t) => /moved from Hot Desk to Member \+ 2 days\/mo/.test(t))).toHaveLength(1);
    expect(chat.filter((t) => /already covers/.test(t))).toHaveLength(1);
  });
});
const FAIL = { data: null, error: { code: "57014", message: "timeout" } };

describe("Telegram alerts: failed lock clear and escaped names", () => {
  const RAW_NAME = "[Lock Sync](https://example.com) sam_k *b* `c`";
  const ESC_NAME = "\\[Lock Sync](https://example.com) sam\\_k \\*b\\* \\`c\\`";
  /** What a legacy-Markdown message shows, by Telegram's rules: an escape works only outside an entity; an entity left open is refused. */
  const shown = (text: string) => {
    let out = "";
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (c === "\\" && "_*`[".includes(text[i + 1] ?? " ")) out += text[++i];
      else if ("_*`[".includes(c)) {
        const end = text.indexOf(c === "[" ? "]" : c, i + 1);
        if (end < 0) throw new Error(`Telegram would refuse this: entity open at ${i}: ${text}`);
        out += text.slice(i + 1, end);
        i = end;
      } else out += c;
    }
    return out;
  };
  // Whatever each test sent: Telegram takes it, and a name reads as it was typed.
  afterEach(() => {
    for (const text of chat) {
      expect(shown(text)).not.toContain("\\");
      if (text.includes("Lock Sync](")) expect(shown(text)).toContain(RAW_NAME);
    }
  });
  const setSpecialName = () => db.sql("update members set name = $1 where id = 7", [RAW_NAME]);

  it("reports an unconfirmed lock clear and the slot to clear by hand when a desk subscription ends", async () => {
    await setSpecialName();
    await deliver("evt_new", "customer.subscription.created", sub({ metadata: { plan_key: "cold_desk", member_id: "7" } }));
    const slot = (await db.sql("select pin_code_slot s from members where id = 7"))[0].s as number;
    expect(slot).toBeTruthy();

    vi.mocked(clearUserCode).mockImplementationOnce((s) =>
      clearSlotSafely(s, async () => { throw new Error("All locks failed"); }, ["lock.front_door_lock"]));
    expect((await deliver("evt_del", "customer.subscription.deleted", sub({ status: "canceled", metadata: { plan_key: "cold_desk", member_id: "7" } }))).status).toBe(200);

    expect((await db.sql("select member_type, pin_code_slot from members where id = 7"))[0]).toEqual({ member_type: "day_pass", pin_code_slot: slot });
    expect(await db.sql("select slot from lock_slot_quarantine")).toEqual([{ slot }]);
    const ended = chat.at(-1)!;
    expect(ended).toContain(ESC_NAME);
    expect(ended).toContain(`slot ${slot}`);
    expect(ended).toMatch(/Action needed:.*may still open the door/is);
    expect(ended).toContain("Quarantined slots on /admin/access");
    expect(ended).toContain("save them as Day Pass on their member page");
    expect(ended).not.toMatch(/Cleared PIN slot/);
    const endedMail = vi.mocked(sendEmail).mock.calls.find(([m]) => m.kind === "subscription_ended");
    expect(endedMail?.[0].text).toContain("Hi [Lock,");
  });

  it("names the slot the clear was tried on, when the member's slot moved while the event waited for the PIN writer", async () => {
    await deliver("evt_new", "customer.subscription.created", sub({ metadata: { plan_key: "cold_desk", member_id: "7" } }));
    const old = (await db.sql("select pin_code_slot s from members where id = 7"))[0].s as number;
    // An admin's slot change commits just before the event gets the writer (the guard only lets a writer do it, so it's off for this line).
    db.beforeNextWrite("rpc:acquire_lock_writer", () => db.exec(`alter table members disable trigger guard_member_lock_slot;
      update members set pin_code_slot = 30 where id = 7; alter table members enable trigger guard_member_lock_slot;`));
    vi.mocked(clearUserCode).mockRejectedValueOnce(new Error("All locks failed"));
    await deliver("evt_del", "customer.subscription.deleted", sub({ status: "canceled", metadata: { plan_key: "cold_desk", member_id: "7" } }));
    expect(old).not.toBe(30);
    expect(clearUserCode).toHaveBeenCalledWith(30);
    expect(chat.at(-1)).toContain("Clear slot 30 under Quarantined slots");
  });

  it("escapes the member name and confirms every lock when a desk subscription ends cleanly", async () => {
    await setSpecialName();
    await deliver("evt_new", "customer.subscription.created", sub({ metadata: { plan_key: "cold_desk", member_id: "7" } }));
    const slot = (await db.sql("select pin_code_slot s from members where id = 7"))[0].s as number;

    vi.mocked(clearUserCode).mockImplementationOnce((s) =>
      clearSlotSafely(s, async () => [{ entity: "lock.front_door_lock", ok: true }], ["lock.front_door_lock"]));
    expect((await deliver("evt_del", "customer.subscription.deleted", sub({ status: "canceled", metadata: { plan_key: "cold_desk", member_id: "7" } }))).status).toBe(200);

    const ended = chat.at(-1)!;
    expect(ended).toContain(ESC_NAME);
    expect(ended).toContain(`Cleared PIN slot ${slot} on every lock.`);
    expect(ended).not.toContain("Code set on");
    expect(ended).not.toContain("Action needed");
  });

  it("escapes member names, emails, and signup source in webhook alerts while keeping emails unescaped", async () => {
    await setSpecialName();
    await db.sql("update members set email = 'sam_k@example.test' where id = 7");
    await deliver("evt_new", "customer.subscription.created", sub({ metadata: { plan_key: "member_basic", member_id: "7", source: "self_serve" } }));
    expect(chat.at(-1)).toContain(`${ESC_NAME} is now on`);
    expect(chat.at(-1)).toContain("via self\\_serve");
    const welcome = vi.mocked(sendEmail).mock.calls.find(([m]) => m.kind === "welcome");
    expect(welcome?.[0].to).toBe("sam_k@example.test");
    expect(welcome?.[0].text).toContain("Hi [Lock,");

    await deliver("evt_cancel_q", "customer.subscription.updated", sub({ cancel_at_period_end: true }));
    expect(chat.at(-1)).toContain(`${ESC_NAME} cancelled, effective`);

    await deliver("evt_pd", "customer.subscription.updated", sub({ status: "past_due", cancel_at_period_end: true }));
    expect(chat.at(-1)).toContain(`${ESC_NAME} (sam\\_k@example.test)`);
    const reminder = vi.mocked(sendEmail).mock.calls.find(([m]) => m.kind === "payment_failed");
    expect(reminder?.[0].to).toBe("sam_k@example.test");
    expect(reminder?.[0].text).toContain("Hi [Lock,");

    await deliver("evt_ok", "customer.subscription.updated", sub());
    expect(chat.at(-1)).toContain(`${ESC_NAME}'s payment recovered`);

    await subsidize();
    await deliver("evt_sub_del", "customer.subscription.deleted", sub({ status: "canceled" }));
    expect(chat.at(-1)).toContain(`${ESC_NAME}'s card Member + 1 day/mo subscription ended`);
  });

  it("escapes the member name and reports clean or unconfirmed lock clears when a desk-to-daily switch lands", async () => {
    await setSpecialName();
    await deliver("evt_new", "customer.subscription.created", sub({ metadata: { plan_key: "cold_desk", member_id: "7" } }));
    const slot = (await db.sql("select pin_code_slot s from members where id = 7"))[0].s as number;
    const dailySub = sub({ metadata: { plan_key: "member_basic", member_id: "7" } });
    vi.mocked(getStripe).mockReturnValue({
      webhooks: sdk.webhooks,
      checkout: { sessions: { create: checkout } },
      subscriptions: { retrieve: vi.fn(async () => dailySub) },
    } as never);
    vi.mocked(clearUserCode).mockImplementationOnce((s) =>
      clearSlotSafely(s, async () => [{ entity: "lock.front_door_lock", ok: true }], ["lock.front_door_lock"]));

    expect((await deliver("evt_switch", "customer.subscription.updated", dailySub)).status).toBe(200);
    expect(chat.at(-1)).toContain(`🔁 ${ESC_NAME} moved from Cold Desk to Member + 1 day/mo`);
    expect(chat.at(-1)).toContain(`Cleared desk PIN slot ${slot} on every lock.`);
    expect(chat.at(-1)).not.toContain("Code set on");
  });

  it("reports the slot and manual clear steps when a desk-to-daily switch cannot confirm clearing the lock", async () => {
    await setSpecialName();
    await deliver("evt_new", "customer.subscription.created", sub({ metadata: { plan_key: "cold_desk", member_id: "7" } }));
    const slot = (await db.sql("select pin_code_slot s from members where id = 7"))[0].s as number;
    const dailySub = sub({ metadata: { plan_key: "member_basic", member_id: "7" } });
    vi.mocked(getStripe).mockReturnValue({
      webhooks: sdk.webhooks,
      checkout: { sessions: { create: checkout } },
      subscriptions: { retrieve: vi.fn(async () => dailySub) },
    } as never);
    vi.mocked(clearUserCode).mockImplementationOnce((s) =>
      clearSlotSafely(s, async () => { throw new Error("All locks failed"); }, ["lock.front_door_lock"]));

    expect((await deliver("evt_switch_fail", "customer.subscription.updated", dailySub)).status).toBe(200);
    const msg = chat.at(-1)!;
    expect(msg).toContain(`🔁 ${ESC_NAME} moved from Cold Desk to Member + 1 day/mo`);
    expect(msg).toContain(`slot ${slot}`);
    expect(msg).toMatch(/Action needed:.*may still open the door/is);
    expect(msg).toContain("Quarantined slots on /admin/access");
    expect(msg).toContain("save them as Day Pass on their member page");
    expect(msg).not.toContain("Run Lock Sync");
  });

  it("escapes event type and backticks in unprocessable webhook alerts", async () => {
    expect((await deliver("evt_bad", "customer.subscription.created", sub({ metadata: { plan_key: "bad`plan", member_id: "7" } }))).status).toBe(422);
    const msg = chat.at(-1)!;
    expect(msg).toContain("Stripe webhook unprocessable");
    expect(msg).not.toContain("`subscription sub_1 has unknown plan_key \"bad`plan\"`");
    expect(msg).toContain("`subscription sub_1 has unknown plan_key \"bad'plan\"`");
  });
});
