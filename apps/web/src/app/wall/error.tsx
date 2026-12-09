"use client";

import { startTransition, useEffect } from "react";
import { useRouter } from "next/navigation";

/** The wall screen hangs on the wall: if the page fails (the access or member check), it says so quietly and tries
 *  again a minute later. A failed presence read isn't an error: the wall shows "Check-ins start soon." */
export default function WallError({ reset }: { reset: () => void }) {
  const router = useRouter();
  useEffect(() => {
    // In a transition, so reset() waits for the refreshed server payload instead of re-showing the cached error.
    const id = setTimeout(() => startTransition(() => { router.refresh(); reset(); }), 60_000);
    return () => clearTimeout(id);
  }, [router, reset]);
  return (
    <main className="min-h-screen grid place-items-center px-8">
      <p className="text-2xl text-muted">The wall couldn&apos;t load just now. Trying again in a minute.</p>
    </main>
  );
}
