import { NextResponse } from "next/server";
import { LockWriterBusyError, recordLockWriterFailure, withLockWriter } from "@regenhub/shared";
import { createServiceClient } from "@/lib/supabase/admin";

/** What an admin or member reads when a door-code change didn't go through for a reason other than "busy". */
export const LOCK_WRITE_FAILED_MESSAGE = "The door-code change didn't go through; try again in a minute. If it keeps failing, tell an admin.";

/** The plain answer for a failed writer scope: busy (nothing ran) or a failure part-way. */
export function lockWriterErrorMessage(error: unknown): string {
  return error instanceof LockWriterBusyError ? error.message : LOCK_WRITE_FAILED_MESSAGE;
}

/**
 * withLockWriter for work whose own outcome must not be lost: if giving the writer back fails (its lease lapses on its
 * own), what the work returned or threw stands, instead of an error that reads as "nothing happened".
 */
export async function withLockWriterOutcome<T>(db: Parameters<typeof withLockWriter>[0], work: () => Promise<T>, holderLabel: string): Promise<T> {
  let done: { outcome: T } | { thrown: unknown } | undefined;
  try {
    return await withLockWriter(db, async () => {
      try {
        const outcome = await work();
        done = { outcome };
        return outcome;
      } catch (thrown) {
        done = { thrown };
        throw thrown;
      }
    }, holderLabel);
  } catch (error) {
    if (!done) throw error;
    if ("thrown" in done && done.thrown === error) throw error;
    console.error(`[LockWriter] ${holderLabel}: finished, but couldn't release the writer:`, error);
    if ("thrown" in done) throw done.thrown;
    return done.outcome;
  }
}

export async function withWebLockWriter(work: () => Promise<Response>): Promise<Response> {
  const db = createServiceClient();
  try {
    return await withLockWriter(db, work, "Web PIN writer");
  } catch (error) {
    console.error("[LockWriter] PIN operation failed:", error);
    // A busy acquire is recorded by withLockWriter itself; anything else is recorded here.
    if (!(error instanceof LockWriterBusyError)) await recordLockWriterFailure(db, "Web PIN writer", error);
    return NextResponse.json({ error: lockWriterErrorMessage(error) }, { status: 503 });
  }
}
