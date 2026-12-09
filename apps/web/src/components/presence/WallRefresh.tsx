"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/** The wall screen re-reads who's in once a minute (a server refresh: the page keeps its URL and token). */
export function WallRefresh({ everyMs = 60_000 }: { everyMs?: number }) {
  const router = useRouter();
  useEffect(() => {
    const id = setInterval(() => router.refresh(), everyMs);
    return () => clearInterval(id);
  }, [router, everyMs]);
  return null;
}
