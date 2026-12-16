/**
 * Deep links into the Analytics Checker (the Analytics source of the Context
 * Explorer). A usage block elsewhere (ticket, project, team, agent card)
 * calls `openAnalytics` with what it is about; the checker takes the focus
 * when it mounts or, if already open, when the event arrives.
 */
import { requestPaneActivation } from "@/ui/workbench/routing/paneActivation";

export type AnalyticsTab = "overview" | "spend" | "budgets" | "requests" | "work";

export type AnalyticsFocus = {
  tab?: AnalyticsTab;
  agentId?: string;
  agentName?: string;
  projectId?: string;
  projectName?: string;
  ticketRef?: string;
  ticketTitle?: string;
  /** Spend/Work grouping to open on, when the link is about one. */
  group?: "Model" | "Agent" | "Project" | "Ticket" | "Role" | "Episode" | "Review rounds";
};

const FOCUS_EVENT = "lens:analytics-focus";
let pending: AnalyticsFocus | null = null;

export function openAnalytics(focus: AnalyticsFocus): void {
  pending = focus;
  window.dispatchEvent(new CustomEvent(FOCUS_EVENT, { detail: focus }));
  requestPaneActivation("context_explorer");
}

/** The focus asked for before the checker mounted, once. */
export function takePendingAnalyticsFocus(): AnalyticsFocus | null {
  const focus = pending;
  pending = null;
  return focus;
}

/** Whether a deep link is waiting for the checker (the explorer opens on Analytics then). */
export function hasPendingAnalyticsFocus(): boolean {
  return pending !== null;
}

/** `consume` marks the focus as handled (the checker); the explorer only listens. */
export function onAnalyticsFocus(
  listener: (focus: AnalyticsFocus) => void,
  { consume = false }: { consume?: boolean } = {},
): () => void {
  const handle = (event: Event) => {
    if (!(event instanceof CustomEvent)) return;
    if (consume) pending = null;
    listener(event.detail as AnalyticsFocus);
  };
  window.addEventListener(FOCUS_EVENT, handle);
  return () => window.removeEventListener(FOCUS_EVENT, handle);
}
