import {
  HUB_ADDRESS,
  HUB_EMAIL,
  HUB_HOSTING_EMAIL,
  HUB_HOURS,
  HUB_IN_THE_SPACE,
  HUB_TELEGRAM,
} from "@/components/layout/publicNav";
import {
  DAY_PASS_MEMBER_CENTS,
  DAY_PASS_PUBLIC_CENTS,
  MEMBERSHIP_LADDER,
  MEMBER_DAY_PLANS,
  formatCents,
} from "@/lib/plans";
import { SERIES, rhythmOf, techneTuesdays, type Series } from "@/lib/series";
import { SITE_DESCRIPTION } from "@/lib/metadata";

export interface LlmsUpcomingEvent {
  name: string;
  startAt: string;
  url: string | null;
}

/** "18:00" → "6 PM", "16:20" → "4:20 PM". */
function clock(hhmm: string): string {
  const [h, m] = hhmm.split(":").map(Number);
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "AM" : "PM"}`;
}

/** "- Agents Building Night: first Tuesday of each month, 6 PM to 8 PM." */
function seriesLine(s: Series): string {
  const when = `${rhythmOf(s)}, ${clock(s.startTime)} to ${clock(s.endTime)}`;
  return `- ${s.name}: ${when}${s.membersOnly ? " (members only)" : ""}.`;
}

function upcomingEventLine(e: LlmsUpcomingEvent, at: (path: string) => string): string | null {
  const d = new Date(e.startAt);
  if (Number.isNaN(d.getTime())) return null;
  const when = d.toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/Denver",
  });
  const title = e.name.replace(/[\r\n]+/g, " ").trim().replace(/[\\[\]]/g, "\\$&");
  if (!title) return null;
  if (e.url) {
    try {
      const href = at(e.url);
      return `- ${when} MT: [${title}](${href})`;
    } catch {
      // fall through to plain title
    }
  }
  return `- ${when} MT: ${title}`;
}

/**
 * /llms.txt (T-663; Benjamin at the 2026-12-09 family meeting: our newest member found RegenHub by asking ChatGPT).
 * The site in plain Markdown for AI assistants (llmstxt.org): what RegenHub is, where, when, what it costs, and
 * where to go next. Every price comes from lib/plans.ts, every fact from the same constants the home page uses.
 * Public facts only: no member, no email but the hub's own.
 */
export function llmsTxt(base: URL, upcoming: readonly LlmsUpcomingEvent[] = []): string {
  const at = (path: string) => new URL(path, base).toString();
  const tuesdays = techneTuesdays();
  const others = SERIES.filter((s) => !tuesdays.some((t) => t.series.slug === s.slug));
  const dayPlanFrom = formatCents(Math.min(...MEMBER_DAY_PLANS.map((p) => p.defaultMonthlyCents)));
  const upcomingLines = upcoming.map((e) => upcomingEventLine(e, at)).filter((l): l is string => l !== null);

  return [
    "# RegenHub Boulder",
    "",
    `> ${SITE_DESCRIPTION}`,
    "",
    "Coworking in downtown Boulder, Colorado. Come work for a day or every day, among a co-op of builders. RegenHub is",
    "owned by its members: RegenHub Limited Cooperative Association, a Colorado public benefit limited cooperative",
    "association.",
    "",
    "## Visit",
    "",
    `- Address: ${HUB_ADDRESS}, up the stairs from the lobby.`,
    `- Hours: ${HUB_HOURS}`,
    `- In the space: ${HUB_IN_THE_SPACE}`,
    `- First visit: your first day is free. [Ask for a free day](${at("/freeday")})`,
    "",
    "## Prices",
    "",
    `- Free day: free, once per person.`,
    `- Day pass: ${formatCents(DAY_PASS_PUBLIC_CENTS)} a day (${formatCents(DAY_PASS_MEMBER_CENTS)} for members with a plan).`,
    ...MEMBERSHIP_LADDER.map((p) => `- ${p.label}: ${formatCents(p.defaultMonthlyCents)} a month. ${p.description}`),
    "",
    `Day plans start at ${dayPlanFrom} a month. Joining: come to a night or take a free day, apply, one member who`,
    `knows you vouches, then pick a plan. Desks are an upgrade once you're a member. [Membership](${at("/membership")})`,
    "",
    "## Events",
    "",
    "Techne Tuesdays, one series each Tuesday of the month:",
    ...tuesdays.map(({ series }) => seriesLine(series)),
    "",
    ...others.map(seriesLine),
    `- [All events](${at("/events")}), and a calendar feed: ${at("/events.ics")}`,
    `- Hosting an event: email ${HUB_HOSTING_EMAIL} to propose a community night, workshop, or salon at RegenHub.`,
    ...(upcomingLines.length > 0 ? ["", "### Upcoming (next 30 days)", "", ...upcomingLines] : []),
    "",
    "The cooperative's calendar and member sign-in run on Techne (https://techne.computer): events are posted there",
    "and shown here.",
    "",
    "## Pages",
    "",
    `- [Home](${at("/")}): coworking in downtown Boulder, the next nights, the plans.`,
    `- [Free day](${at("/freeday")}): ask for your first day free.`,
    `- [Membership](${at("/membership")}): the plans and how to join.`,
    `- [Events](${at("/events")}): the nights and the series.`,
    `- [Members](${at("/members")}): the member directory (members who chose to be listed).`,
    `- [News](${at("/news")}): the newsletter.`,
    "",
    "## Contact",
    "",
    `- Email: ${HUB_EMAIL}`,
    `- Hosting an event: ${HUB_HOSTING_EMAIL}`,
    `- Community chat (Telegram): ${HUB_TELEGRAM}`,
    `- Address: ${HUB_ADDRESS}`,
    "",
  ].join("\n");
}
