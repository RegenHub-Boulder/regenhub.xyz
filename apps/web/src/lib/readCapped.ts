/**
 * A request's or response's body as text, read no further than `max` bytes: a declared Content-Length over it, or a
 * stream that passes it, is refused at once (the rest is never read). Null = too large. No Node APIs: lib/lumaImport.ts
 * is in browser bundles too.
 */
export async function readCapped(message: Pick<Response, "headers" | "body">, max: number): Promise<string | null> {
  const declared = Number(message.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await message.body?.cancel().catch(() => {});
    return null;
  }
  if (!message.body) return "";
  const reader = message.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}
