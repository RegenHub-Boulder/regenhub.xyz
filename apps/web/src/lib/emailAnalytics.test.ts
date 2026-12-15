import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));

import { byIssue, byKind, problems, resolveEmailPeople, scannerClicks, summarize, type EventRow, type PeopleLookupTables } from "./emailAnalytics";
import { EmailAnalytics } from "@/components/admin/EmailAnalytics";
import type { EmailAnalytics as AnalyticsData } from "./emailAnalyticsData";

const TABLES: PeopleLookupTables = {
  members: [
    { id: 10, name: "Maya Active", email: "Maya@Example.test", disabled: false, member_type: "hot_desk" },
    { id: 11, name: "Dan Disabled", email: "dan@example.test", disabled: true, member_type: "day_pass" },
    { id: 12, name: "Dup Disabled", email: "dup@example.test", disabled: true, member_type: "day_pass" },
    { id: 13, name: "Dup Active", email: "DUP@example.test ", disabled: false, member_type: "cold_desk" },
    { id: 14, name: "  ", email: "noname@example.test", disabled: false, member_type: "hub_friend" },
  ],
  applications: [
    { name: "Maya Applicant", email: "maya@example.test" },
    { name: "Alex Applicant", email: "ALEX@example.test" },
    { name: "Fallback Name", email: "noname@example.test" },
  ],
  freeDayClaims: [
    { name: "Alex FreeDay", email: "alex@example.test" },
    { name: "Fran Freeday", email: " fran@example.test " },
  ],
  interests: [
    { name: "Fran Interest", email: "fran@example.test" },
    { name: "Sam StayInTouch", email: "SAM@EXAMPLE.TEST" },
    { name: null, email: "emailonly@example.test" },
  ],
};

describe("resolveEmailPeople", () => {
  it("prioritizes members > applications > free_day_claims > interests > unknown with case-insensitive trimmed match", () => {
    const map = resolveEmailPeople(
      [
        " maya@example.test ",
        "DAN@example.test",
        "dup@example.test",
        "alex@example.test",
        "FRAN@example.test",
        "sam@example.test",
        "emailonly@example.test",
        "stranger@example.test",
        "noname@example.test",
      ],
      TABLES,
    );

    expect(map.get("maya@example.test")).toEqual({
      name: "Maya Active",
      source: "member",
      sourceLabel: "Member",
      memberId: 10,
      memberType: "hot_desk",
    });
    expect(map.get("dan@example.test")).toEqual({
      name: "Dan Disabled",
      source: "disabled_member",
      sourceLabel: "Disabled member",
      memberId: 11,
      memberType: "day_pass",
    });
    // Active member wins over disabled duplicate for same email.
    expect(map.get("dup@example.test")).toEqual({
      name: "Dup Active",
      source: "member",
      sourceLabel: "Member",
      memberId: 13,
      memberType: "cold_desk",
    });
    // Blank member name falls back to lower-priority table name while keeping member link & source.
    expect(map.get("noname@example.test")).toEqual({
      name: "Fallback Name",
      source: "member",
      sourceLabel: "Member",
      memberId: 14,
      memberType: "hub_friend",
    });
    expect(map.get("alex@example.test")).toEqual({
      name: "Alex Applicant",
      source: "application",
      sourceLabel: "Application",
      memberId: null,
      memberType: null,
    });
    expect(map.get("fran@example.test")).toEqual({
      name: "Fran Freeday",
      source: "free_day",
      sourceLabel: "Free day",
      memberId: null,
      memberType: null,
    });
    expect(map.get("sam@example.test")).toEqual({
      name: "Sam StayInTouch",
      source: "interest",
      sourceLabel: "Stay in touch",
      memberId: null,
      memberType: null,
    });
    expect(map.get("emailonly@example.test")).toEqual({
      name: null,
      source: "interest",
      sourceLabel: "Stay in touch",
      memberId: null,
      memberType: null,
    });
    expect(map.get("stranger@example.test")).toEqual({
      name: null,
      source: "unknown",
      sourceLabel: "Unknown",
      memberId: null,
      memberType: null,
    });
  });
});

describe("problems", () => {
  it("preserves bounceType and diagnostic detail while skipping transient bounces", () => {
    const events: EventRow[] = [
      {
        provider_id: "m1",
        event_type: "bounce",
        recipient_email: "maya@example.test",
        kind: "newsletter",
        occurred_at: "2026-12-10T10:00:00Z",
        bounce_type: "Permanent",
        raw_summary: { diagnostic: "smtp; 550 5.1.1 user unknown" },
      },
      {
        provider_id: "m2",
        event_type: "bounce",
        recipient_email: "soft@example.test",
        kind: "newsletter",
        occurred_at: "2026-12-10T11:00:00Z",
        bounce_type: "Transient",
        raw_summary: { diagnostic: "Mailbox full" },
      },
      {
        provider_id: "m3",
        event_type: "complaint",
        recipient_email: "sam@example.test",
        kind: "group_message",
        occurred_at: "2026-12-10T12:00:00Z",
        bounce_type: null,
        raw_summary: { feedback_type: "abuse" },
      },
    ];
    expect(problems(events)).toEqual([
      {
        email: "sam@example.test",
        type: "complaint",
        bounceType: null,
        when: "2026-12-10T12:00:00Z",
        detail: "abuse",
        kind: "group_message",
      },
      {
        email: "maya@example.test",
        type: "bounce",
        bounceType: "Permanent",
        when: "2026-12-10T10:00:00Z",
        detail: "smtp; 550 5.1.1 user unknown",
        kind: "newsletter",
      },
    ]);
  });
});

describe("EmailAnalytics component", () => {
  it("renders person names, member links, role/source badges, bounce type and diagnostics", () => {
    const data: AnalyticsData = {
      state: "ok",
      summary: { sent: 10, delivered: 8, opened: 4, clicked: 2, bounced: 1, complained: 1, scannerClicks: 7, openedPeople: 4, clickedPeople: 2, suppressed: 2, hasEvents: true },
      kinds: [],
      issues: [],
      problems: [
        {
          email: "maya@example.test",
          type: "bounce",
          bounceType: "Permanent",
          when: "2026-12-10T10:00:00Z",
          detail: "smtp; 550 5.1.1 user unknown",
          kind: "newsletter",
          person: { name: "Maya Active", source: "member", sourceLabel: "Member", memberId: 10, memberType: "hot_desk" },
        },
        {
          email: "fran@example.test",
          type: "complaint",
          bounceType: null,
          when: "2026-12-10T12:00:00Z",
          detail: "abuse",
          kind: "newsletter",
          person: { name: "Fran Freeday", source: "free_day", sourceLabel: "Free day", memberId: null, memberType: null },
        },
      ],
      suppressions: [
        {
          email: "dan@example.test",
          reason: "bounce",
          detail: "550 no such user",
          created_at: "2026-12-10T10:00:00Z",
          person: { name: "Dan Disabled", source: "disabled_member", sourceLabel: "Disabled member", memberId: 11, memberType: "day_pass" },
        },
        {
          email: "stranger@example.test",
          reason: "complaint",
          detail: "abuse",
          created_at: "2026-12-10T12:00:00Z",
          person: { name: null, source: "unknown", sourceLabel: "Unknown", memberId: null, memberType: null },
        },
      ],
    };

    const html = renderToStaticMarkup(createElement(EmailAnalytics, { data }));
    expect(html).toContain('href="/admin/members/10"');
    // A member's name reads as a link before the pointer is on it.
    expect(html).toMatch(/<a class="[^"]*\bunderline\b[^"]*" href="\/admin\/members\/10"/);
    expect(html).toContain("7 automated inbox scanner clicks filtered");
    expect(html).toContain("Maya Active");
    expect(html).toContain("Bounced · Permanent");
    expect(html).toContain("smtp; 550 5.1.1 user unknown");
    expect(html).toContain("Fran Freeday");
    expect(html).toContain("Free day");
    expect(html).toContain('href="/admin/members/11"');
    expect(html).toContain("Dan Disabled");
    expect(html).toContain("Disabled member");
    expect(html).toContain("stranger@example.test");
    expect(html).toContain("Unknown");
  });
});

it("a day_pass member row (what a free-day claim makes) reads as Free day or Day pass, still linked to its page", () => {
  const people = resolveEmailPeople(["fdp@example.test", "pass@example.test"], {
    members: [
      { id: 20, name: "Fee Day", email: "fdp@example.test", disabled: false, member_type: "day_pass" },
      { id: 21, name: "Pat Pass", email: "pass@example.test", disabled: false, member_type: "day_pass" },
    ],
    applications: [],
    freeDayClaims: [{ name: "Fee Day", email: "FDP@example.test" }],
    interests: [],
  });
  expect(people.get("fdp@example.test")).toMatchObject({ sourceLabel: "Free day", memberId: 20 });
  expect(people.get("pass@example.test")).toMatchObject({ sourceLabel: "Day pass", memberId: 21 });
});

describe("inbox scanner clicks (T-771)", () => {
  const T0 = Date.parse("2026-12-14T16:00:00.000Z");
  const click = (msg: string, email: string, link: string, ms: number): EventRow => ({
    provider_id: msg, event_type: "click", recipient_email: email, kind: "newsletter",
    occurred_at: new Date(T0 + ms).toISOString(), link_url: `https://regenhub.xyz/${link}`,
  });
  const delivered = (msg: string, email: string): EventRow =>
    ({ provider_id: msg, event_type: "delivery", recipient_email: email, kind: "newsletter", occurred_at: new Date(T0).toISOString() });

  it("a person clicking two links five seconds apart is not flagged", () => {
    expect(scannerClicks([click("m1", "a@x.test", "events", 0), click("m1", "a@x.test", "membership", 5000)]).size).toBe(0);
  });

  it("five links in one second is a scanner; three in two seconds too; three over five seconds is not", () => {
    const five = ["a", "b", "c", "d", "e"].map((l, i) => click("m1", "a@x.test", l, i * 200));
    expect(scannerClicks(five).size).toBe(5);
    const three = ["a", "b", "c"].map((l, i) => click("m2", "b@x.test", l, i * 900));
    expect(scannerClicks(three).size).toBe(3);
    const slow = ["a", "b", "c"].map((l, i) => click("m3", "c@x.test", l, i * 2500));
    expect(scannerClicks(slow).size).toBe(0);
  });

  it("the windows are inclusive at 10 s and 2 s and stop just past them", () => {
    const at = (ms: number[]) => scannerClicks(ms.map((t, i) => click("m", "a@x.test", `l${i}`, t))).size;
    expect(at([0, 3000, 6000, 10_000])).toBe(4);
    expect(at([0, 3000, 6000, 10_001])).toBe(0);
    expect(at([0, 1000, 2000])).toBe(3);
    expect(at([0, 1000, 2001])).toBe(0);
  });

  it("the same link many times is not a burst: it takes different links", () => {
    expect(scannerClicks([0, 100, 200, 300, 400].map((t) => click("m1", "a@x.test", "events", t))).size).toBe(0);
  });

  it("only the burst is flagged: the same person's click five minutes later counts", () => {
    const burst = ["a", "b", "c", "d"].map((l, i) => click("m1", "a@x.test", l, i * 300));
    const later = click("m1", "a@x.test", "b", 5 * 60_000);
    const flagged = scannerClicks([later, ...burst]); // order given doesn't matter
    expect(flagged.size).toBe(4);
    expect(flagged.has(later)).toBe(false);
  });

  it("clicks are grouped by message and person: four people clicking one link each at once aren't a scanner", () => {
    const events = ["a", "b", "c", "d"].map((l, i) => click(`m${i}`, `p${i}@x.test`, l, i * 100));
    expect(scannerClicks(events).size).toBe(0);
    // ...and one person's clicks on two different messages aren't added together.
    const twoMessages = [click("m1", "a@x.test", "a", 0), click("m1", "a@x.test", "b", 100), click("m2", "a@x.test", "c", 200), click("m2", "a@x.test", "d", 300)];
    expect(scannerClicks(twoMessages).size).toBe(0);
  });

  it("the counts show people's clicks and say how many scanner clicks were left out", () => {
    const sends = [{ provider_id: "m1", kind: "newsletter" }, { provider_id: "m2", kind: "newsletter" }, { provider_id: "m3", kind: "newsletter" }];
    const events: EventRow[] = [
      delivered("m1", "scan@x.test"), delivered("m2", "human@x.test"), delivered("m3", "both@x.test"),
      // m1: only a scanner. m2: a person. m3: scanned at delivery, then the person clicked later.
      ...["a", "b", "c", "d", "e"].map((l, i) => click("m1", "scan@x.test", l, i * 100)),
      click("m2", "human@x.test", "events", 60_000), click("m2", "human@x.test", "membership", 65_000),
      ...["a", "b", "c", "d"].map((l, i) => click("m3", "both@x.test", l, i * 100)),
      click("m3", "both@x.test", "events", 5 * 60_000),
    ];
    expect(summarize(sends, events, 0)).toMatchObject({ delivered: 3, clicked: 2, clickedPeople: 2, scannerClicks: 9 });
    expect(byKind(sends, events).find((k) => k.key === "newsletter")!.funnel).toMatchObject({ clicked: 2, scannerClicks: 9 });
    const [issue] = byIssue([{ id: 1, issue_key: "2026-W50", subject: "December", sent_at: null, providerIds: ["m1", "m2", "m3"] }], events);
    expect(issue.funnel).toMatchObject({ sent: 3, delivered: 3, clicked: 2, scannerClicks: 9 });
  });
});
