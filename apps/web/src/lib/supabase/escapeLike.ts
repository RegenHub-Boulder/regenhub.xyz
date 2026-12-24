/** Escape `\`, `%` and `_` so a value matches itself in a LIKE / ilike pattern (PostgREST `.ilike`). Not `*`: for an email use whereEmail. */
export const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Filter a query to the rows holding exactly this email, in any case. The exception: PostgREST turns `*` into `%` in an ilike pattern and
 * nothing escapes it, so an address with a `*` is matched as written or lowercased instead.
 */
export function whereEmail<Q>(query: Q, email: string): Q {
  const q = query as { ilike(column: string, pattern: string): Q; in(column: string, values: string[]): Q };
  const e = email.trim();
  return e.includes("*") ? q.in("email", [...new Set([e, e.toLowerCase()])]) : q.ilike("email", escapeLike(e));
}
