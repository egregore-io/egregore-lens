import type { ComponentType, ReactNode, SVGProps } from "react";
import type {
  RailContract,
  SurfaceContract,
} from "@/ui/workbench/contracts";
import {
  assertSurfaceHeaderControlsDrawable,
  assertSurfaceDeclaresHeaderInset,
} from "@/ui/workbench/contracts/conformanceGate";
import { mergeSurfaceAssociations } from "@/ui/workbench/contracts/scaffoldAssociations";
import type {
  OpenPaneInput,
  PaneKind,
  SurfaceAssociation,
  SlotChrome,
  WorkbenchPane,
  WorkbenchSlotId,
} from "./panes";
import type { SurfaceUpdateOptions } from "./tiling";
import type { SurfaceCardinality } from "./tiling";
import type { SurfaceInstanceStateDefinition } from "../contracts/surfaceInstanceState";

export type PaneContributionIcon = ComponentType<SVGProps<SVGSVGElement>>;

export type PaneContributionKind = "extension" | "native";

export type PaneContributionDefault = {
  slot: WorkbenchSlotId;
  active?: boolean;
  chrome?: SlotChrome;
  id?: string;
  kind?: PaneKind;
  open?: boolean;
  order?: number;
  pinned?: boolean;
  associations?: SurfaceAssociation[];
};

export interface PaneContributionRenderProps {
  active?: boolean;
  contract?: SurfaceContract;
  railContract?: RailContract;
  pane: WorkbenchPane;
  paneId: string;
  slot: WorkbenchSlotId;
  updatePaneParams?: (
    paneId: string,
    params: Record<string, unknown>,
    options?: SurfaceUpdateOptions,
  ) => void;
}

export type PaneContributionHeaderProps = PaneContributionRenderProps;

export interface PaneContribution {
  id: string;
  kind: PaneContributionKind;
  title: string;
  Icon?: PaneContributionIcon;
  /** Optional instance mark. Keep the contribution icon until identity is verified. */
  TabMark?: ComponentType<{ pane: WorkbenchPane; fallback: ReactNode }>;
  /** The mark of one open thing. It stands beside the icon, and a theme decides which of them is seen. */
  TabSign?: ComponentType<{ params: Readonly<Record<string, unknown>> }>;
  /** Optional live tab activity indicator rendered even while the tab is inactive/unmounted. */
  TabStatus?: ComponentType<{ pane: WorkbenchPane }>;
  /** Optional dynamic tab title bridge used when a surface takes the whole screen. */
  TabTitle?: ComponentType<{
    pane: WorkbenchPane;
    fallbackTitle: string;
    fallbackTooltip?: string;
    children: (resolved: { title: string; tooltip?: string }) => ReactNode;
  }>;
  associations?: SurfaceAssociation[];
  defaultPane?: PaneContributionDefault;
  /** Default slot declared by an extension surface when it has no defaultPane. */
  defaultSlot?: WorkbenchSlotId;
  /**
   * Header inset declaration for panes that land in the main slot.
   * "offset" — the frame reserves header height.
   * "under"  — full-bleed; the pane intentionally paints under the header (chat).
   * Required when defaultPane.slot is "main"; the conformance gate throws at
   * registration if omitted for a main-slot pane.
   */
  headerInset?: "offset" | "under";
  /** Whether this surface may open in a detached OS window (gate-checked). */
  detachable?: boolean;
  /** Structural limit evaluated independently in each workbench region. */
  cardinality?: SurfaceCardinality;
  /** Engine-owned while-open state initializer/lifecycle. */
  instanceState?: SurfaceInstanceStateDefinition;
  // Center title-area override in the app header.
  HeaderControls?: ComponentType<PaneContributionHeaderProps>;
  /** Those controls say nothing that the page does not say itself: the mark, the name. */
  headerOnlyNames?: boolean;
  // Right-zone items in the app header. THE header contract: the header
  // renders only what the active main surface's contribution declares —
  // nothing is hard-coded per feature in AppHeader (`active` is false while
  // a surface is maximized, so controls can mute themselves).
  HeaderRightControls?: ComponentType<PaneContributionHeaderProps>;
  Render: ComponentType<PaneContributionRenderProps>;
}

const registry = new Map<string, PaneContribution>();
const resolvers: Array<(pane: WorkbenchPane) => PaneContribution | null> = [];
const listenersById = new Map<string, Set<() => void>>();
const resolverListeners = new Set<() => void>();

function notifyId(id: string): void {
  const listeners = listenersById.get(id);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    listener();
  }
}

function notifyResolvers(): void {
  for (const listener of [...resolverListeners]) {
    listener();
  }
}

export function registerPaneContribution(contribution: PaneContribution): void {
  assertSurfaceDeclaresHeaderInset(contribution);
  assertSurfaceHeaderControlsDrawable(contribution);
  if (registry.get(contribution.id) === contribution) return;
  registry.set(contribution.id, contribution);
  notifyId(contribution.id);
}

export function unregisterPaneContribution(id: string): void {
  if (!registry.delete(id)) return;
  notifyId(id);
}

export function registerPaneContributionResolver(
  resolver: (pane: WorkbenchPane) => PaneContribution | null,
  subscribe?: (listener: () => void) => () => void,
): void {
  resolvers.push(resolver);
  if (subscribe) {
    subscribe(() => notifyResolvers());
  }
  notifyResolvers();
}

export function subscribePaneContribution(
  id: string,
  listener: () => void,
): () => void {
  let set = listenersById.get(id);
  if (!set) {
    set = new Set();
    listenersById.set(id, set);
  }
  set.add(listener);
  resolverListeners.add(listener);
  return () => {
    const current = listenersById.get(id);
    if (current) {
      current.delete(listener);
      if (current.size === 0) {
        listenersById.delete(id);
      }
    }
    resolverListeners.delete(listener);
  };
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
  const associations = mergeSurfaceAssociations(
    contribution.associations,
    defaults.associations,
  );
  return {
    active: defaults.active ?? false,
    chrome: defaults.chrome ?? defaultChromeForSlot(defaults.slot),
    componentId: contribution.id,
    id,
    kind: kindForContribution(contribution, defaults.kind),
    pinned: defaults.pinned,
    ...(associations.length > 0 ? { associations } : {}),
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
  const associations = mergeSurfaceAssociations(
    contribution.associations,
    defaults?.associations,
  );
  return {
    chrome: defaults?.chrome ?? defaultChromeForSlot(slot),
    componentId: contribution.id,
    focus: true,
    id,
    kind: kindForContribution(contribution, defaults?.kind),
    pinned: defaults?.pinned,
    ...(associations.length > 0 ? { associations } : {}),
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

function kindForContribution(
  contribution: PaneContribution,
  configuredKind?: PaneKind,
): PaneKind {
  if (configuredKind) return configuredKind;
  if (contribution.kind === "extension") return "extension";
  return "tool-detail";
}

function defaultChromeForSlot(slot: WorkbenchSlotId): SlotChrome {
  if (slot === "left") return "rail";
  if (slot === "right") return "inspector";
  if (slot === "bottom") return "dock";
  return "main";
}
