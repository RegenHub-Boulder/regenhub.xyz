import { publicPlans } from "@/lib/publicPlans";

/**
 * GET /api/plans: what RegenHub sells and what it costs, for other sites (techne.community) to show without copying
 * numbers. Public list prices only, from lib/plans.ts; it reads no database. Shape: docs/PLANS-API.md.
 */
export function GET() {
  return Response.json(publicPlans(), {
    headers: {
      // Public data, read without credentials, so any site's page may fetch it.
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400",
    },
  });
}
