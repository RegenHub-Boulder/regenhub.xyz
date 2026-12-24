/**
 * Every row a query matches, a page at a time, so PostgREST's row cap can't shorten a list or a count. Pages are
 * 500 rows, under the cap (Supabase's default is 1000), so a page shorter than asked is the end. `page(from, to)`
 * must order by a unique column. Throws on a read error rather than return a short list; the error keeps its `code`.
 */
const PAGE = 500;

export async function readAll<T>(
  label: string,
  page: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string; code?: string } | null }>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await page(from, from + PAGE - 1);
    mustRead(label, { error });
    const batch = (data ?? []) as T[];
    rows.push(...batch);
    if (batch.length < PAGE) return rows;
  }
}

/** One query's result, or a throw when it failed: a count or list that couldn't be read must never pass for zero. */
export function mustRead<R extends { error: { message: string; code?: string } | null }>(label: string, result: R): R {
  if (result.error) throw Object.assign(new Error(`${label}: ${result.error.message}`), { code: result.error.code });
  return result;
}
