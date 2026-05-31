import type { ComponentType, SVGProps } from "react";
import type { SlotKind, WorkbenchPane } from "@/ui/workbench/protocol";

export type PaneContributionIcon = ComponentType<SVGProps<SVGSVGElement>>;

export type PaneContributionKind = "native" | "scaffold";

export interface PaneContributionRenderProps {
  active?: boolean;
  pane: WorkbenchPane;
  paneId: string;
  slot: SlotKind;
}

export interface PaneContribution {
  id: string;
  kind: PaneContributionKind;
  title: string;
  Icon?: PaneContributionIcon;
  // Dual-use scaffolds (file_manager, shell) get the oversee/detached toggle.
  dualUse?: boolean;
  Render: ComponentType<PaneContributionRenderProps>;
}

const registry = new Map<string, PaneContribution>();

export function registerPaneContribution(contribution: PaneContribution): void {
  registry.set(contribution.id, contribution);
}

export function getPaneContribution(id: string): PaneContribution | undefined {
  return registry.get(id);
}

export function listPaneContributions(): PaneContribution[] {
  return Array.from(registry.values());
}
