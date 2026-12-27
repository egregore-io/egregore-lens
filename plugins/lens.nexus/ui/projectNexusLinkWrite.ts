import type { RuntimeLinkResult } from "./plugin-api";

export const NEXUS_AGENT_LINK_KIND = "nexus-agent";
export const NEXUS_THREAD_LINK_KIND = "nexus-thread";

const SOURCE_MAX = 512;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
// Unicode category Cc: U+0000-U+001F and U+007F-U+009F.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Checks a Gateway URL as a NEW link source, on the raw string, without
 * parsing it into another string (C35 Amendments 2 and 7.6). Returns the
 * problem, or null when the exact string may be stored.
 */
export function gatewaySourceProblem(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return "the address is empty";
  if (raw === "bridge://local") return null;
  // Storage counts Unicode code points, not UTF-16 units.
  if (Array.from(raw).length > SOURCE_MAX) return `the address is longer than ${SOURCE_MAX} characters`;
  if (CONTROL.test(raw)) return "the address contains control characters";
  if (/\s/.test(raw)) return "the address contains whitespace";
  if (raw.includes("?")) return "the address carries a query";
  if (raw.includes("#")) return "the address carries a fragment";
  const scheme = /^(https?):\/\//i.exec(raw);
  if (!scheme) return "the address is not an http(s) URL";
  const rest = raw.slice(scheme[0].length);
  const slash = rest.indexOf("/");
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  if (authority.includes("@")) return "the address carries user credentials";
  const hostPort = /^(\[[^\]]+\]|[^:]+)(:\d{1,5})?$/.exec(authority);
  if (!hostPort) return "the address has no host";
  if (!LOOPBACK_HOSTS.has(hostPort[1]!.toLowerCase())) return "the address is not a local Gateway";
  return null;
}

export type Notice = { tone: "status" | "alert"; text: string };

export function refusalNotice(
  result: Exclude<RuntimeLinkResult, { status: "committed" }>,
  op: "add" | "remove",
  label: string,
  noun: "agent" | "channel" = "agent",
): Notice {
  const nothing = op === "add" ? "nothing was saved" : "nothing was removed";
  switch (result.code) {
    case "owner_conflict":
      return {
        tone: "alert",
        text: `This ${noun} is already linked to this project from somewhere else; nothing was changed.`,
      };
    case "not_found":
      return {
        tone: "alert",
        text: "This link was not created here and can't be removed from this panel.",
      };
    case "invalid":
      return { tone: "alert", text: `Projects refused the link as invalid; ${nothing}.` };
    case "unavailable":
      return { tone: "alert", text: `Projects is unavailable; ${nothing}.` };
    case "kind_not_declared":
      return { tone: "alert", text: `This panel is not allowed to link ${noun}s; ${nothing}.` };
    case "retired":
      return result.committed
        ? {
            tone: "status",
            text:
              op === "add"
                ? "The link was saved, but this view closed before the result returned."
                : `${label} was unlinked, but this view closed before the result returned.`,
          }
        : {
            tone: "alert",
            text:
              op === "add"
                ? "This view closed before the link was sent; nothing was saved."
                : "This view closed before the request was sent; nothing was removed.",
          };
    case "unknown":
      return { tone: "alert", text: "Outcome unknown, not retried." };
  }
}
