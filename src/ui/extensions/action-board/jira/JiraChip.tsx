import type { MouseEvent } from "react";
import { ExternalLink } from "lucide-react";
import { useLensRuntimeOptional } from "@/runtime";
import { openLinkFromPhone } from "@/lib/phoneLinks";
import type { JiraTicketSync } from "./jiraTicketSync";
import "./jira.css";

/**
 * a ticket's Jira issue key as a chip that opens the issue in the
 * system browser (the same opener Lens uses for external web links).
 *
 * - synced: key + external-link glyph
 * - pending: dashed key + "Syncing…"
 * - error: key + amber dot; the reason is the hover title and screen-reader text
 * - syncing (no key yet): "Syncing…" only
 * - failed (no key, the create failed): amber dot + "Not synced", reason as title and accessible name
 * - not linked: renders nothing
 */
export function JiraChip({ sync, compact = false }: { sync: JiraTicketSync | null | undefined; compact?: boolean }) {
  const runtime = useLensRuntimeOptional();
  if (!sync) return null;
  if (sync.state === "syncing") {
    return <span className="lens-jira-note" role="status">
      <span className="lens-jira-spin" aria-hidden="true" />Syncing…
    </span>;
  }
  if (sync.state === "failed") {
    const reason = `Not synced to Jira: ${sync.error}`;
    return <span className="lens-jira-note" data-state="error" role="img" aria-label={reason} title={reason}>
      <span className="lens-jira-dot" data-tone="warn" aria-hidden="true" />Not synced
    </span>;
  }
  const { link } = sync;
  const error = link.syncState === "error";
  const reason = error ? `Not synced: ${link.error || "Jira did not accept the last change."}` : "";
  const title = error ? reason : `Open ${link.issueKey} in Jira`;
  function open(event: MouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    if (openLinkFromPhone(null, link.url)) return;
    const opener = runtime?.workspace?.openDefaultApplication
      ? runtime.workspace.openDefaultApplication(link.url)
      : window.lensElectron?.openExternal?.(link.url);
    void Promise.resolve(opener).catch(() => {});
  }
  return <>
    <a className="lens-jira-chip" href={link.url} data-state={link.syncState} title={title}
      aria-label={error ? `${link.issueKey}, ${reason}` : title}
      onClick={open} onDoubleClick={event => event.stopPropagation()}>
      {link.issueKey}
      {error ? <span className="lens-jira-dot" data-tone="warn" aria-hidden="true" />
        : !compact && <ExternalLink aria-hidden="true" />}
    </a>
    {link.syncState === "pending" && <span className="lens-jira-note" role="status">Syncing…</span>}
  </>;
}
