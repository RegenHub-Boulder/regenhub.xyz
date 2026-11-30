/**
 * The DID resolver the OAuth library uses (sign-in, and every session restore that refreshes a token). The library's
 * own, with one change: before its schema check, a DID document's `alsoKnownAs` keeps only what that check can read.
 *
 * Why (T-482, 11-30): Techne's PDS began adding a second entry that links two accounts, `at://did:plc:…`. It is a
 * valid AT URI, but the library validates every `alsoKnownAs` entry as a WHATWG URL, and `at://did:plc:x` isn't one
 * (the host would be "did" and the port "plc:x"), so the whole document was refused and the person's session could
 * no longer be restored ("Failed to resolve identity … alsoKnownAs 1 RFC3968 compliant URI").
 *
 * Kept: an `at://` entry whose rest is a handle, and any other string that parses as a URL. Dropped: everything
 * else (`at://did:…` links, junk), and on purpose any other `at://` entry (`at://host/path` parses, but the library
 * would take it as the handle and find none). The handle is still the first `at://` entry left, i.e. the first real handle, and
 * the library still checks it both ways (it must resolve back to this DID) before it counts.
 */

import { DidResolverCommon } from "@atproto/oauth-client-node";
import { HANDLE_SYNTAX } from "../did";

/** Is this `alsoKnownAs` entry one the library can read? */
export function readableAlias(entry: unknown): entry is string {
  if (typeof entry !== "string") return false;
  if (entry.startsWith("at://")) return HANDLE_SYNTAX.test(entry.slice(5).toLowerCase());
  try {
    new URL(entry);
    return true;
  } catch {
    return false;
  }
}

/** The document with `alsoKnownAs` cut to readable entries; anything else (a non-array, other fields) unchanged. */
export function tidyDidDoc<T>(doc: T): T {
  if (!doc || typeof doc !== "object") return doc;
  const aka = (doc as { alsoKnownAs?: unknown }).alsoKnownAs;
  if (!Array.isArray(aka) || aka.every(readableAlias)) return doc;
  return { ...doc, alsoKnownAs: aka.filter(readableAlias) };
}

/** A fetch for DID documents only: a JSON answer comes back with its `alsoKnownAs` tidied; anything else as is. */
export function didDocFetch(fetchImpl: typeof fetch): typeof fetch {
  return async (...args: Parameters<typeof fetch>) => {
    const res = await fetchImpl(...args);
    if (!res.ok || !/json/i.test(res.headers.get("content-type") ?? "")) return res;
    const body = await res.clone().json().catch(() => undefined);
    if (body === undefined) return res;
    const tidy = tidyDidDoc(body);
    if (tidy === body) return res;
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(JSON.stringify(tidy), { status: res.status, statusText: res.statusText, headers });
  };
}

/** The library's did:plc + did:web resolver, reading documents through `didDocFetch`. did:web over https only: the
 *  OAuth client passes its `allowHttp` (false here) to the resolver it builds, while `DidResolverCommon` on its own
 *  would default to allowing http. */
export function techneDidResolver(o: { plcDirectoryUrl?: string; fetch: typeof fetch }): DidResolverCommon {
  return new DidResolverCommon({ plcDirectoryUrl: o.plcDirectoryUrl, fetch: didDocFetch(o.fetch), allowHttp: false });
}
