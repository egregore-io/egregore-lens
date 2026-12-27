import "./analytics.css";
import type { LensAnalyticsRuntime } from "@/runtime";
import { useNavigationOptional } from "@/stores/workbench/navigation/NavigationProvider";
import { LinkButton } from "./parts";
import { useAnalyticsApi } from "./useAnalytics";
import { openProjectWork } from "./projectWorkLink";

/**
 * Ticket details link into Analytics. Per-ticket usage lives in Projects
 * analytics (the project's Statistics page, Work, by ticket), not on
 * the ticket itself and not in Nexus Analytics, so the ticket shows only this
 * link. Hidden when Lens has no analytics runtime or the ticket no project.
 */
type Ticket = {
  ticketRef: string;
  ticketTitle?: string;
  projectId: string | null | undefined;
  api?: LensAnalyticsRuntime | null;
};

/** Opens the ticket's usage in Analytics, or null where there is none. */
export function useTicketAnalytics({ ticketRef, ticketTitle, projectId, api: apiOverride }: Ticket): (() => void) | null {
  const api = useAnalyticsApi(apiOverride);
  const navigation = useNavigationOptional();
  const project = projectId?.trim();
  if (!api || !project || !navigation || !ticketRef) return null;
  return () => openProjectWork({ projectId: project, group: "Ticket", ticketRef, ticketTitle: ticketTitle || undefined }, navigation);
}

export function TicketAnalyticsLink(ticket: Ticket) {
  const open = useTicketAnalytics(ticket);
  if (!open) return null;
  return (
    <div className="ticket-analytics-link">
      <LinkButton
        onClick={open}
      >
        View in Analytics
      </LinkButton>
    </div>
  );
}
