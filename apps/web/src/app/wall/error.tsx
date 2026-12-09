"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/** The wall screen hangs on the wall: after a failed read it says so quietly and tries again a minute later. */
export default function WallError({ reset }: { reset: () => void }) {
  const router = useRouter();
  useEffect(() => {
    const id = setTimeout(() => { router.refresh(); reset(); }, 60_000);
    return () => clearTimeout(id);
  }, [router, reset]);
  return (
    <main className="min-h-screen grid place-items-center px-8">
      <p className="text-2xl text-muted">Couldn&apos;t read who&apos;s in just now. Trying again in a minute.</p>
    </main>
  );
}
