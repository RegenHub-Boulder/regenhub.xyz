/**
 * Where an MCP client may ask to be sent back to (audit S-05). Registration is open, as the MCP spec has it (any
 * client may register itself), so the redirect URI is what tells a real client from someone else's: the consent page
 * shows its host, and only these are accepted:
 *   - https, any host;
 *   - http, only to this device (a CLI's own listener);
 *   - the own scheme of a desktop app we know, which opens that app on this device.
 */

export const MAX_REDIRECT_URIS = 10;
const URI_MAX = 2000;
const CLIENT_NAME_MAX = 80;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Desktop MCP clients that come back by their own scheme. Add one here when a member's client needs it. */
const APP_SCHEMES: Record<string, string> = {
  "cursor:": "Cursor",
  "vscode:": "VS Code",
  "vscode-insiders:": "VS Code Insiders",
  "windsurf:": "Windsurf",
};

export function isAllowedRedirectUri(uri: unknown): uri is string {
  if (typeof uri !== "string" || uri.length > URI_MAX) return false;
  // Plain ASCII (it's shown on the consent page), with no wildcard, fragment or backslash (parsers disagree about it).
  if (!/^[\x21-\x7e]+$/.test(uri) || /[*#\\]/.test(uri)) return false;
  let url: URL;
  try { url = new URL(uri); } catch { return false; }
  // "https://claude.ai@evil.example" reads as claude.ai and goes to evil.example.
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
  return url.protocol in APP_SCHEMES;
}

/** Where approving sends the access, for the consent page: a name to read, and whether it stays on this device. */
export function redirectTarget(uri: string): { where: string; onThisDevice: boolean } {
  const url = new URL(uri);
  const app = APP_SCHEMES[url.protocol];
  if (app) return { where: `${app} (${url.protocol}//)`, onThisDevice: true };
  return { where: url.host, onThisDevice: LOOPBACK_HOSTS.has(url.hostname) };
}

/** The name a client gave itself, made safe to show: no control, bidi or zero-width characters, and short. */
export function cleanClientName(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined;
  return name.replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/\s+/g, " ").trim().slice(0, CLIENT_NAME_MAX) || undefined;
}
