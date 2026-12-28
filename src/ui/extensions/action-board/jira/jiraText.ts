/**
 * the words the Jira settings show. Backend text is already
 * sanitized; anything shown here is short and never carries a token.
 */
export type JiraField = "site" | "email" | "token";

/** A short, human reason, and the fields it points at. */
export function shortJiraReason(raw: string | null | undefined): { text: string; fields: JiraField[] } {
  const text = (raw ?? "").trim();
  if (!text) return { text: "Could not connect to Jira.", fields: [] };
  if (/no longer valid/i.test(text)) return { text: "Key no longer valid. Paste a new API token to reconnect.", fields: ["token"] };
  if (/\b401\b|authentication|unauthori[sz]ed|rejected/i.test(text)) return { text: "Jira rejected the email or token.", fields: ["email", "token"] };
  if (/\b403\b|permission/i.test(text)) return { text: "This Jira account is not allowed to do that.", fields: [] };
  if (/already connected|duplicate/i.test(text)) return { text: "This account is already connected to this site.", fields: ["email"] };
  if (/site url|hostname|https:\/\/|redirect/i.test(text)) return { text, fields: ["site"] };
  if (/email is required/i.test(text)) return { text: "Enter your Atlassian email.", fields: ["email"] };
  if (/token is required/i.test(text)) return { text: "Paste an API token.", fields: ["token"] };
  if (/connection failed|timed out|refused|unreachable|name or service/i.test(text)) {
    return { text: "Could not reach that Jira site.", fields: ["site"] };
  }
  return { text: text.length > 160 ? `${text.slice(0, 157)}…` : text, fields: [] };
}

/** "just now", "12s ago", "2 min ago", "3 h ago", "2 d ago". */
export function syncedAgo(at: number | null | undefined, now: number): string {
  if (!at) return "Never";
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

export function syncResultText(result: { ok: boolean; pushed: number; pulled: number; errorCount: number }): string {
  const base = `Pushed ${result.pushed} · pulled ${result.pulled}`;
  if (result.errorCount > 0) return `${base} · ${result.errorCount} ${result.errorCount === 1 ? "error" : "errors"}`;
  if (!result.ok) return `${base} · failed`;
  return base;
}

/** "https://team.atlassian.net" -> "team.atlassian.net". */
export function siteHost(siteUrl: string | null | undefined): string {
  return (siteUrl ?? "").replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

/** Remove a secret from text that will be shown or kept. */
export function redactSecret(text: string | undefined, secret?: string): string | undefined {
  if (!text) return undefined;
  return secret && secret.length >= 4 ? text.split(secret).join("[redacted]") : text;
}

/** Disconnect confirmation, from `board.jira_disconnect_impact`. */
export function disconnectImpactText(input: {
  email: string; site: string; projectNames: readonly string[]; linkedTicketCount: number | null;
}): string {
  const who = `Disconnect ${input.email || "this account"} from ${input.site || "Jira"}?`;
  const names = input.projectNames;
  const routes = names.length
    ? ` This removes routing for ${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0]}.`
    : " No projects use it.";
  const tickets = input.linkedTicketCount
    ? ` ${input.linkedTicketCount} ${input.linkedTicketCount === 1 ? "ticket loses its" : "tickets lose their"} Jira link.`
    : "";
  return `${who}${routes}${tickets} The saved token is deleted. Existing tickets and Jira issues stay in place.`;
}
