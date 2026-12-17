import "./analytics.css";
import type { LensAnalyticsRuntime } from "@/runtime";
import { useNavigationOptional } from "@/stores/workbench/navigation/NavigationProvider";
import { LinkButton } from "./parts";
import { useAnalyticsApi } from "./useAnalytics";
import { openProjectWork } from "./projectWorkLink";

/**
 * Ticket details link into Analytics. Per-ticket usage lives in Projects
 * analytics (the project's Statistics page, Work, by ticket; T-1776), not on
 * the ticket itself and not in Nexus Analytics, so the ticket shows only this
 * link. Hidden when Lens has no analytics runtime or the ticket no project.
 */
export function TicketAnalyticsLink({
  ticketRef,
  ticketTitle,
  projectId,
  api: apiOverride,
}: {
  ticketRef: string;
  ticketTitle?: string;
  projectId: string | null | undefined;
  api?: LensAnalyticsRuntime | null;
}) {
  const api = useAnalyticsApi(apiOverride);
  const navigation = useNavigationOptional();
  const project = projectId?.trim();
  if (!api || !project || !navigation) return null;
  return (
    <div className="ticket-analytics-link">
      <LinkButton
        onClick={() =>
          openProjectWork({ projectId: project, group: "Ticket", ticketRef, ticketTitle: ticketTitle || undefined }, navigation)
        }
      >
        View in Analytics
      </LinkButton>
    </div>
  );
}
