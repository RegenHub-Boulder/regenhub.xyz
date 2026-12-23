import { llmsTxt, type LlmsUpcomingEvent } from "@/lib/llmsTxt";
import { siteUrl } from "@/lib/metadata";
import { isRegenosEventsConfigured } from "@/lib/regenos/config";
import { fetchUpcomingRegenosEvents } from "@/lib/regenos/events";

export const dynamic = "force-dynamic";

const UPCOMING_DAYS = 30;
const FETCH_BUDGET_MS = 2500;

async function upcomingEventsForLlms(): Promise<LlmsUpcomingEvent[]> {
  if (!isRegenosEventsConfigured()) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const events = await Promise.race([
      fetchUpcomingRegenosEvents(UPCOMING_DAYS).catch(() => []),
      new Promise<[]>((resolve) => {
        timer = setTimeout(() => resolve([]), FETCH_BUDGET_MS);
      }),
    ]);
    return events.map((e) => ({ name: e.name, startAt: e.startAt, url: e.url }));
  } catch {
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** GET /llms.txt: the site for AI assistants, in plain Markdown (lib/llmsTxt.ts). */
export async function GET() {
  const upcoming = await upcomingEventsForLlms();
  return new Response(llmsTxt(siteUrl(), upcoming), {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=300, stale-while-revalidate=3600",
    },
  });
}
