/**
 * Length limits for the public forms anyone can post without signing in (/api/freeday, /api/interest). Their text is
 * stored, emailed and posted to the members' chat, so it has a size. Client-safe: the free-day form reads them too.
 */
export const EMAIL_MAX = 254;
export const NAME_MAX = 120;
export const ANSWER_MAX = 2000;
export const SHORT_ANSWER_MAX = 500;

/**
 * The first field that isn't text or is too long, in words; null when all are fine. Missing fields are fine here
 * (each route says what it requires). A `null` limit checks only that it's text.
 */
export function textProblem(body: unknown, fields: Record<string, [label: string, max: number | null]>): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return "Invalid request";
  for (const [key, [label, max]] of Object.entries(fields)) {
    const value = (body as Record<string, unknown>)[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") return `${label} must be text`;
    if (max !== null && value.trim().length > max) return `${label} is too long (${max.toLocaleString("en-US")} characters at most)`;
  }
  return null;
}
