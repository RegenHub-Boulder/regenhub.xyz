import { llmsTxt } from "@/lib/llmsTxt";
import { siteUrl } from "@/lib/metadata";

/** GET /llms.txt: the site for AI assistants, in plain Markdown (lib/llmsTxt.ts). */
export function GET() {
  return new Response(llmsTxt(siteUrl()), {
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" },
  });
}
