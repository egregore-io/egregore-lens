import type { ComponentType, SVGProps } from "react";
import type { SurfaceContract } from "@/ui/workbench/contracts";
import type {
  OpenPaneInput,
  PaneKind,
  SurfaceBindingDescriptor,
  SurfaceDirection,
  SlotChrome,
  WorkbenchPane,
  WorkbenchSlotId,
} from "./panes";

export type PaneContributionIcon = ComponentType<SVGProps<SVGSVGElement>>;

export type PaneContributionKind = "extension" | "native" | "scaffold";

export type PaneContributionDefault = {
  slot: WorkbenchSlotId;
  active?: boolean;
  chrome?: SlotChrome;
  id?: string;
  kind?: PaneKind;
  open?: boolean;
  order?: number;
  pinned?: boolean;
};

export interface PaneContributionRenderProps {
  active?: boolean;
  contract?: SurfaceContract;
  pane: WorkbenchPane;
  paneId: string;
  slot: WorkbenchSlotId;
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
  scaffoldBinding?: {
    scaffoldKey: string;
    direction?: SurfaceDirection;
    appspace?: string;
  };
  defaultPane?: PaneContributionDefault;
  // Center title-area override in the app header.
  HeaderControls?: ComponentType<PaneContributionHeaderProps>;
  // Right-zone items in the app header. THE header contract: the header
  // renders only what the active main surface's contribution declares —
  // nothing is hard-coded per feature in AppHeader (`active` is false while
  // a surface is maximized, so controls can mute themselves).
  HeaderRightControls?: ComponentType<PaneContributionHeaderProps>;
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
  const paneContributionId = paneContributionIdForPane(pane);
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

export function paneContributionIdForPane(pane: WorkbenchPane): string {
  return pane.componentId ?? pane.surfaceId ?? pane.kind;
}

export function createPaneFromContribution(
  contribution: PaneContribution,
): WorkbenchPane | null {
  const defaults = contribution.defaultPane;
  if (!defaults) return null;
  const id = defaults.id ?? paneIdForContribution(contribution.id);
  const surfaceBinding = surfaceBindingForContribution(contribution, id);
  return {
    active: defaults.active ?? false,
    chrome: defaults.chrome ?? defaultChromeForSlot(defaults.slot),
    componentId: contribution.id,
    id,
    kind: kindForContribution(contribution, defaults.kind),
    pinned: defaults.pinned,
    ...(surfaceBinding !== undefined ? { surfaceBinding } : {}),
    slot: defaults.slot,
    title: contribution.title,
  };
}

export function createPaneInputFromContribution(
  contribution: PaneContribution,
): OpenPaneInput {
  const defaults = contribution.defaultPane;
  const slot = defaults?.slot ?? "right";
  const id = defaults?.id ?? paneIdForContribution(contribution.id);
  const surfaceBinding = surfaceBindingForContribution(contribution, id);
  return {
    chrome: defaults?.chrome ?? defaultChromeForSlot(slot),
    componentId: contribution.id,
    focus: true,
    id,
    kind: kindForContribution(contribution, defaults?.kind),
    pinned: defaults?.pinned,
    ...(surfaceBinding !== undefined ? { surfaceBinding } : {}),
    slot,
    title: contribution.title,
  };
}

export function createPaneInputForContribution(
  contributionId: string,
): OpenPaneInput | null {
  const contribution = getPaneContribution(contributionId);
  return contribution ? createPaneInputFromContribution(contribution) : null;
}

export function defaultPaneIdForContribution(contributionId: string): string {
  return paneIdForContribution(contributionId);
}

export function extensionPaneContributionId(
  extensionId: string,
  extensionSurfaceId: string,
): string {
  return `extension:${extensionId}:${extensionSurfaceId}`;
}

export function sortPaneContributionsByDefaultOrder(
  left: PaneContribution,
  right: PaneContribution,
): number {
  return (left.defaultPane?.order ?? 0) - (right.defaultPane?.order ?? 0);
}

function paneIdForContribution(contributionId: string): string {
  return `pane-${contributionId.replace(/_/g, "-")}`;
}

function surfaceBindingForContribution(
  contribution: PaneContribution,
  surfaceId: string,
): SurfaceBindingDescriptor | undefined {
  const scaffold = contribution.scaffoldBinding;
  if (!scaffold) return undefined;
  return {
    direction: scaffold.direction ?? "bidirectional",
    mode: "follow-active-session",
    scaffoldKey: scaffold.scaffoldKey,
    surfaceId,
    ...(scaffold.appspace !== undefined ? { appspace: scaffold.appspace } : {}),
  };
}

function kindForContribution(
  contribution: PaneContribution,
  configuredKind?: PaneKind,
): PaneKind {
  if (configuredKind) return configuredKind;
  if (contribution.kind === "scaffold") return "scaffolds";
  if (contribution.kind === "extension") return "extension";
  return "tool-detail";
}

function defaultChromeForSlot(slot: WorkbenchSlotId): SlotChrome {
  if (slot === "left") return "rail";
  if (slot === "right") return "inspector";
  if (slot === "bottom") return "dock";
  return "main";
}
