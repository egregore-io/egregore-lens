/**
 * Deep links into the Analytics Checker (the Analytics source of the Context
 * Explorer). A usage block elsewhere (ticket, project, team, agent card)
 * calls `openAnalytics` with what it is about; the checker takes the focus
 * when it mounts or, if already open, when the event arrives.
 */
import { requestPaneActivation } from "@/ui/workbench/routing/paneActivation";

/**
 * Nexus Analytics shows model and agent usage only (T-1776). Usage by ticket,
 * role, episode and review round is Projects analytics: see `projectWorkLink`.
 */
export type AnalyticsTab = "overview" | "spend" | "budgets" | "requests";

export const ANALYTICS_TABS: readonly AnalyticsTab[] = ["overview", "spend", "budgets", "requests"];

export type AnalyticsFocus = {
  tab?: AnalyticsTab;
  agentId?: string;
  agentName?: string;
  /** A project filter on the totals; Nexus never groups by project. */
  projectId?: string;
  projectName?: string;
  /** Spend grouping to open on, when the link is about one. */
  group?: "Model" | "Agent";
};

/**
 * A focus as it may arrive: an older caller or a held deep link can still name
 * the removed Work tab, a work grouping or a ticket. Those land on Overview and
 * the ticket is dropped: Nexus Analytics is ticket-agnostic.
 */
export function normalizeAnalyticsFocus(raw: unknown): AnalyticsFocus {
  if (!raw || typeof raw !== "object") return {};
  const f = raw as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const focus: AnalyticsFocus = {};
  const tab = text(f.tab);
  if (tab) focus.tab = (ANALYTICS_TABS as readonly string[]).includes(tab) ? (tab as AnalyticsTab) : "overview";
  if (text(f.agentId)) focus.agentId = text(f.agentId);
  if (text(f.agentName)) focus.agentName = text(f.agentName);
  if (text(f.projectId)) focus.projectId = text(f.projectId);
  if (text(f.projectName)) focus.projectName = text(f.projectName);
  if (f.group === "Model" || f.group === "Agent") focus.group = f.group;
  return focus;
}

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
  return focus ? normalizeAnalyticsFocus(focus) : null;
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
    listener(normalizeAnalyticsFocus(event.detail));
  };
  window.addEventListener(FOCUS_EVENT, handle);
  return () => window.removeEventListener(FOCUS_EVENT, handle);
}
