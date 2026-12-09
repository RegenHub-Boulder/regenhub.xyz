import type { MetadataRoute } from "next";
import { siteUrl } from "@/lib/metadata";
import { SERIES } from "@/lib/series";
import { SITEMAP_PATHS } from "@/lib/seoPaths";

/** The public pages and the series pages (T-663). The private ones stay out (app/robots.ts). */
export default function sitemap(): MetadataRoute.Sitemap {
  const base = siteUrl();
  const at = (path: string) => new URL(path, base).toString();
  return [
    ...SITEMAP_PATHS.map((path) => ({
      url: at(path),
      changeFrequency: (path === "/events" || path === "/" ? "daily" : "weekly") as "daily" | "weekly",
      priority: path === "/" ? 1 : 0.7,
    })),
    ...SERIES.map((s) => ({ url: at(`/events/${s.slug}`), changeFrequency: "weekly" as const, priority: 0.5 })),
  ];
}
