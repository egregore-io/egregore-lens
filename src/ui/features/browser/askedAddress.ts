// What was typed in the address field: an address to open, or words to look
// for. Nothing leaves the computer before Enter; this only reads the text.
import { isLocalHost, normalizeBrowserUrl, OTHER_SCHEME } from "./browserUrl";
import { searchUrl, type SearchEngineId } from "./searchEngine";

export type Asked =
  | Readonly<{ kind: "open"; url: string }>
  | Readonly<{ kind: "search"; url: string; words: string }>
  | Readonly<{ kind: "refused"; why: string }>;

const WEB = /^https?:\/\//i;
const FILE = /^(?:~?[\\/]|~$|\.{1,2}[\\/]|[a-z]:[\\/])/i;
/** The host of what was typed without a scheme, and what follows it. */
const HOST = /^(\[[\da-f:.]+\]|[^\s/?#:@]+)(:\d{1,5})?(?=$|[/?#])/i;

function isAddress(typed: string): boolean {
  const [, host, port] = HOST.exec(typed) ?? [];
  if (!host) return false;
  // Words after a bare host are words; after a path they belong to the path.
  if (/\s/.test(typed) && !/^\S*[/?#]/.test(typed)) return false;
  if (host.startsWith("[") || port || isLocalHost(host)) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return true;
  const labels = host.replace(/\.$/, "").split(".");
  return labels.length > 1 && labels.every(Boolean) && /^(?:\p{L}{2,}|xn--[a-z\d-]+)$/iu.test(labels.at(-1)!);
}

/** What Enter would do with this text, or null when nothing was typed. */
export function askedAddress(value: string, engine: SearchEngineId): Asked | null {
  const typed = value.trim();
  if (!typed) return null;
  if (FILE.test(typed)) return { kind: "refused", why: "That is a file. Open it in Files." };
  if (OTHER_SCHEME.test(typed)) return { kind: "refused", why: "Only http and https addresses open here." };
  if (WEB.test(typed) || isAddress(typed)) {
    const url = normalizeBrowserUrl(typed);
    return url ? { kind: "open", url } : { kind: "refused", why: "That address cannot be read." };
  }
  return { kind: "search", url: searchUrl(engine, typed), words: typed };
}
