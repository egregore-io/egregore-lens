// Typed browser addresses. A schemeless address on a local host (localhost,
// *.localhost, loopback or private IPv4, [::1]) opens over http, since the
// local boards (erp.localhost, nexus.localhost, ...) are plain http behind
// Caddy; everything else opens over https. An explicit http(s) scheme is
// kept as typed; any other scheme is refused.

const SCHEME = /^[a-z][a-z\d+.-]*:/i;
/** Addresses a page of this kind never loads, also where the rest looks like a port. */
export const OTHER_SCHEME = /^(?:(?!https?:)[a-z][a-z\d+.-]*:\/\/|(?:javascript|data|file|about|chrome|blob|mailto|vbscript|view-source):)/i;
const HTTP_SCHEME = /^https?:\/\//i;
// "localhost:3000", "erp.localhost:8080/x": a host and a port, not a scheme.
const HOST_AND_PORT = /^[^/?#:\s]+:\d+(?:[/?#]|$)/;

export function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  const octets = host.split(".");
  if (octets.length !== 4 || !octets.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return false;
  const [a, b] = octets.map(Number) as [number, number, number, number];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/** Also what only the network around this computer can reach: link-local and
 *  private addresses, and names that have no place in the public name system. */
function isOnLocalNetwork(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isLocalHost(host) || /^169\.254\.\d+\.\d+$/.test(host)) return true;
  if (host.includes(":")) return /^(?:fe[89ab][\da-f]|f[cd][\da-f]{2}):/.test(host);
  return !host.includes(".") || /\.(?:local|internal|home\.arpa)$/.test(host);
}

/** A page that anybody on its way could have read or changed. */
export function isNotSecure(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" && !isOnLocalNetwork(url.hostname);
  } catch {
    return false;
  }
}

/** The address to load for what was typed, or null when it is not a web address. */
export function normalizeBrowserUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const explicit = HTTP_SCHEME.test(trimmed);
  if (OTHER_SCHEME.test(trimmed)) return null;
  if (!explicit && SCHEME.test(trimmed) && !HOST_AND_PORT.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(explicit ? trimmed : `https://${trimmed}`);
    if (!explicit && isLocalHost(url.hostname)) url = new URL(`http://${trimmed}`);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return url.href;
}

/** For an https address on a local host that failed to load: the same address over http. */
export function httpFallbackFor(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !isLocalHost(url.hostname)) return null;
    url.protocol = "http:";
    return url.href;
  } catch {
    return null;
  }
}

/** Two addresses on the same origin (scheme, host and port). */
export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** Google's own sign-in address: it works in the person's browser, not in a pane. */
export function signsInElsewhere(url: string): boolean {
  try {
    return new URL(url).hostname === "accounts.google.com";
  } catch {
    return false;
  }
}
