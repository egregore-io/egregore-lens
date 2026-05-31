import type { ComponentType, SVGProps } from "react";
import type { SlotKind, WorkbenchPane } from "@/ui/workbench/protocol";

export type PaneContributionIcon = ComponentType<SVGProps<SVGSVGElement>>;

export type PaneContributionKind = "extension" | "native" | "scaffold";

export interface PaneContributionRenderProps {
  active?: boolean;
  pane: WorkbenchPane;
  paneId: string;
  slot: SlotKind;
  updatePaneParams?: (paneId: string, params: Record<string, unknown>) => void;
}

export type PaneContributionHeaderProps = PaneContributionRenderProps;

export interface PaneContribution {
  id: string;
  kind: PaneContributionKind;
  title: string;
  Icon?: PaneContributionIcon;
  // Dual-use scaffolds (file_manager, shell) get the oversee/detached toggle.
  dualUse?: boolean;
  HeaderControls?: ComponentType<PaneContributionHeaderProps>;
  Render: ComponentType<PaneContributionRenderProps>;
}

const registry = new Map<string, PaneContribution>();
const resolvers: Array<(pane: WorkbenchPane) => PaneContribution | null> = [];

export function registerPaneContribution(contribution: PaneContribution): void {
  registry.set(contribution.id, contribution);
}

export function registerPaneContributionResolver(
  resolver: (pane: WorkbenchPane) => PaneContribution | null,
): void {
  resolvers.push(resolver);
}

export function getPaneContribution(id: string): PaneContribution | undefined {
  return registry.get(id);
}

export function resolvePaneContribution(
  pane: WorkbenchPane,
): PaneContribution | undefined {
  const paneContributionId = pane.componentId ?? pane.surfaceId ?? pane.kind;
  const exact = getPaneContribution(paneContributionId);
  if (exact) return exact;
  for (const resolver of resolvers) {
    const contribution = resolver(pane);
    if (contribution) return contribution;
  }
  return undefined;
}

export function listPaneContributions(): PaneContribution[] {
  return Array.from(registry.values());
}
