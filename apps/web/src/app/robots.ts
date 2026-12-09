import type { MetadataRoute } from "next";
import { siteUrl } from "@/lib/metadata";
import { ROBOTS_DISALLOW } from "@/lib/seoPaths";

/** Crawlers and AI assistants are welcome on the public pages; never the private ones (T-663). */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: "*", allow: "/", disallow: [...ROBOTS_DISALLOW] }],
    sitemap: new URL("/sitemap.xml", siteUrl()).toString(),
  };
}
