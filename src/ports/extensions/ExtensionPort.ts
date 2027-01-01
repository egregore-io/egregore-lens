import type { ComponentType } from "react";
import type { ChatPort } from "@/ports/chat/ChatPort";
import type { WindowPort } from "@/ports/windows/WindowPort";
import type {
  PaneParams,
  SlotChrome,
  SurfaceUpdateOptions,
  WorkbenchPane,
  WorkbenchSlotId,
  WorkbenchViewCompositionSeed,
  WorkbenchViewSlotPolicy,
} from "@/ui/workbench/protocol";
import type {
  ChatContract,
  CommandContract,
  CompositionCapabilities,
  DockContract,
  RailContract,
  SurfaceContract,
  WindowCompositionContract,
} from "@/ui/workbench/contracts";
import type { SurfaceInstanceStateDefinition } from "@/ui/workbench/contracts";
import type { SurfaceCardinality } from "@/ui/workbench/protocol";
import type {
  PersistedActionItem,
  ProjectDetail,
  ProjectMeta,
} from "@/runtime/types/projects";
import type { PanePickerContribution } from "@/ui/workbench/protocol/panePickerContribution";
import type { PanePickerSource } from "@/ui/workbench/protocol/panePickerSource";
import type { SettingsContribution } from "@/ui/features/app-pages/settings/settingsContribution";
import type { PluginSurfaceWholeScreenDeclaration } from "@/plugin/manifest";
import type {
  PresentationMark,
  ProjectIntegrationContribution,
  ProjectIntegrationRegistry,
} from "./ProjectIntegrationPort";

export type ExtensionStatus = "installed" | "planned";

export type RestoredMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  timestamp: number;
};

export type ExtensionAssistantMessage = RestoredMessage;

export type ExtensionSource = {
  id: string;
  label: string;
  status: "manual-link" | "planned-sync";
};

export type ExtensionMeta = {
  id: string;
  name: string;
  description: string;
  status: ExtensionStatus;
  Icon: ComponentType<{ className?: string }>;
  sources?: ExtensionSource[];
};

export type ExtensionHeaderControlsProps = {
  active?: boolean;
  contract?: SurfaceContract;
  pane: WorkbenchPane;
  paneId?: string;
  slot?: WorkbenchSlotId;
  updateParams: (params: PaneParams, options?: SurfaceUpdateOptions) => void;
};

// --- surface header descriptor (C36, docs/contracts/surface-header-descriptor.md)

/** Closed host allowlist of leading glyphs a descriptor may name. */
export type SurfaceHeaderGlyphId =
  | "agent"
  | "chat"
  | "thread"
  | "terminal"
  | "file"
  | "folder"
  | "web";

export type SurfaceHeaderStatusTone = "neutral" | "positive" | "warning" | "danger";

/**
 * Declarative header presentation for ONE surface instance. All fields
 * optional; the host enforces the bounds (title 120, subtitle 80, status label
 * 40 code points after removing control characters and trimming; seed 256
 * code points with no control characters; 1 KiB aggregate) and treats an
 * over-bound or malformed descriptor as absent. No markup, images, handlers or
 * sources. `status.tone` is presentation only.
 */
export type SurfaceHeaderDescriptor = Readonly<{
  title?: string;
  subtitle?: string;
  /**
   * Amendment 1: a host-drawn mark that replaces the `subtitle` text, which
   * stays the fallback when the mark id is not in the host registry. A
   * malformed mark is dropped on its own (the descriptor is kept).
   */
  subtitleMark?: PresentationMark;
  leading?:
    | Readonly<{ kind: "glyph"; id: SurfaceHeaderGlyphId }>
    | Readonly<{ kind: "avatar"; seed: string }>;
  status?: Readonly<{ tone: SurfaceHeaderStatusTone; label: string }>;
  /** Optional tab-strip activity indicator kept live even while the tab is inactive/unmounted. */
  tabStatus?: Readonly<{ tone: SurfaceHeaderStatusTone; label: string }>;
}>;

/** The pane instance a header handle is created for (one params generation). */
export type SurfaceHeaderInstance = Readonly<{
  surfaceInstanceId: string;
  /** Read-only snapshot of the instance's string params for THIS generation. */
  params: Readonly<Record<string, string>>;
}>;

export type SurfaceHeaderHandle = {
  /** Stable reference until the descriptor changes; `null` means absent. */
  getSnapshot(): SurfaceHeaderDescriptor | null;
  subscribe(listener: () => void): () => void;
  dispose?(): void;
};

/** Invoked by the host from a committed effect, once per instance generation. */
export type SurfaceHeaderFactory = (instance: SurfaceHeaderInstance) => SurfaceHeaderHandle;

export type ExtensionSurfaceRenderProps = {
  chat: ChatContract | null;
  contract: SurfaceContract;
  extension: RegisteredExtension;
  pane: WorkbenchPane;
  surface: ExtensionSurfaceContribution;
  updateParams: (params: PaneParams, options?: SurfaceUpdateOptions) => void;
};

export type ExtensionRailProject = {
  id: string;
  name: string;
  color?: string | null;
  icon?: string | null;
};

export type ExtensionRailRenderProps = {
  activePane: WorkbenchPane;
  contribution: ExtensionRailContribution;
  contract: RailContract;
  extension: RegisteredExtension;
};

export type ExtensionSurfaceContribution = {
  id: string;
  label: string;
  description: string;
  HeaderControls?: ComponentType<ExtensionHeaderControlsProps>;
  /** The page itself shows all that its HeaderControls say, so alone in the middle it needs no bar. */
  headerInPage?: boolean;
  /** The mark of one open thing on its tab, such as the stage of a ticket. A theme shows it instead of the page's icon. */
  TabSign?: ComponentType<{ params: Readonly<Record<string, unknown>> }>;
  HeaderRightControls?: ComponentType<ExtensionHeaderControlsProps>;
  /**
   * Declares that this surface supplies a header descriptor for the H0 title
   * seat (the same field and value as the manifest's `"header": "descriptor"`).
   * Registration requires `headerFactory` exactly when declared and rejects it
   * together with an explicit `HeaderControls` title seat.
   */
  header?: "descriptor";
  /** The instance-bound descriptor factory for a `header: "descriptor"` surface. */
  headerFactory?: SurfaceHeaderFactory;
  /** Companion surfaces (opened programmatically with params, e.g. the
   * project wiki) set this false to stay out of user-facing launchers. */
  listed?: boolean;
  preferredChrome: SlotChrome;
  preferredSlot: WorkbenchSlotId;
  /** Rail intent when this surface is active in Main. Dedicated layouts still
   * need their own composition. Does not change where the surface opens. */
  railBehavior?: "available" | "follow" | "dedicated";
  /** "exclusive" surfaces own their whole region instead of joining its tab
   * stack (the tiling layer's SurfaceRegionClaim contract). */
  regionClaim?: "shared" | "exclusive";
  /** Companion contract: the sibling surface id (same extension) this
   * surface belongs to. A companion only exists while its owner is open in
   * the main region — opening it elsewhere is a no-op, and it closes the
   * moment the owner leaves main. */
  companionOf?: string;
  /**
   * Param keys that are durable identity for this surface's nav history entry.
   * Only declared keys survive into `ViewRef.params`; everything else is
   * stripped (fail-closed). Omit entirely for surfaces with no restorable
   * params (the default is the safe choice).
   */
  restorableParams?: readonly string[];
  /**
   * Header inset declaration for surfaces that land in the main region.
   * "offset" — the frame reserves header height (padding-top = --lens-header-height).
   * "under"  — full-bleed; the surface intentionally paints under the header (chat).
   * Required when preferredSlot is "main"; the conformance gate throws at registration
   * if omitted for a main-slot surface.
   */
  headerInset?: "offset" | "under";
  /**
   * How the workbench chrome should treat this surface. "view" (default) is a
   * distinct destination: the rail offers a "Back to chat" exit while it's
   * active. "chat" declares the surface IS a primary chat projection (e.g. a
   * nexus session lane rendering the house ChatPanel) — the workbench treats
   * it like a native chat: NO back-to-chat rail exit, since you're already in
   * a conversation. The plugin owns this declaration; the host reads it.
   */
  presentation?: "chat" | "view" | "inspector";
  wholeScreen?: PluginSurfaceWholeScreenDeclaration;
  cardinality?: SurfaceCardinality;
  instanceState?: SurfaceInstanceStateDefinition;
  Render: ComponentType<ExtensionSurfaceRenderProps>;
};

export type RailPageFacts = Readonly<{
  /** How much stands there; null: not known. */
  count: number | null;
  /** Something there waits for the person. */
  waiting: boolean;
}>;
export type RailPageSource = Readonly<{
  /** The same object until something changed. */
  read(): RailPageFacts;
  subscribe(listener: () => void): () => void;
}>;

export type ExtensionRailContribution = {
  id: string;
  label: string;
  surfaceId: string;
  /** "section": renders INLINE in the regular rail among its sections (the
   * manifest-fed shape — nexus). "takeover": replaces the contextual middle
   * band while the owning surface is active (action board, CLI Manager).
   * "footer": fills a plugin seat in the rail footer (usage strip).
   * "workspace": a block of its own in the Workspace, offered under Add section. */
  placement?: "section" | "takeover" | "footer" | "workspace";
  Render: ComponentType<ExtensionRailRenderProps>;
};

export type ProjectDashboardScope =
  | { kind: "home" }
  | { kind: "project"; projectId: string };

export type ProjectDashboardWidgetRenderProps = {
  actions: PersistedActionItem[];
  detail: ProjectDetail | null;
  extension: RegisteredExtension;
  onOpenProject: (projectId: string) => void;
  onOpenSession: (sessionId: string, title?: string) => void;
  projects: ProjectMeta[];
  scope: ProjectDashboardScope;
  session: SurfaceContract["capabilities"]["session"];
  widget: ProjectDashboardWidgetContribution;
};

export type ProjectDashboardWidgetContribution = {
  id: string;
  title: string;
  defaultSpan: "half" | "full";
  minHeight?: number;
  Icon?: ComponentType<{ className?: string }>;
  Render: ComponentType<ProjectDashboardWidgetRenderProps>;
  DisabledRender?: ComponentType<ProjectDashboardWidgetRenderProps>;
};

export type ExtensionViewContribution = {
  closeContributionIds?: readonly string[];
  composition: WorkbenchViewCompositionSeed;
  id: string;
  slots?: Partial<Record<WorkbenchSlotId, WorkbenchViewSlotPolicy>>;
  /**
   * Param keys that are durable identity for this view's takeover nav history
   * entry. Only declared keys survive into `ViewRef.params` when this view is
   * the active takeover; everything else is stripped (fail-closed).
   */
  restorableParams?: readonly string[];
  title: string;
};

export type ExtensionCommandContext = {
  capabilities?: CompositionCapabilities;
  chat?: ChatPort;
  composition?: WindowCompositionContract;
  contract?: CommandContract;
  windows?: WindowPort;
};

export type ExtensionCommandContribution = {
  id: string;
  label: string;
  description?: string;
  run(context: ExtensionCommandContext): void | Promise<void>;
};

export type ExtensionModalRenderProps = {
  extension: RegisteredExtension;
  modal: ExtensionModalContribution;
  onClose: () => void;
  params?: PaneParams;
};

export type ExtensionModalContribution = {
  id: string;
  label: string;
  Render: ComponentType<ExtensionModalRenderProps>;
};

export type ExtensionToastContribution = {
  id: string;
  label: string;
  description?: string;
  tone?: "default" | "info" | "success" | "warning" | "danger";
};

export type ExtensionChipRenderProps = {
  chip: ExtensionChipContribution;
  extension: RegisteredExtension;
  pane?: WorkbenchPane;
};

/** Where the message composer draws a chip. In a menu, a chip draws a menu row. */
export type ComposerPlace =
  | "bar-left" | "bar-right"
  | "under-left" | "under-right"
  | "plus" | "model-menu";

export type ExtensionChipContribution = {
  id: string;
  label: string;
  /** The seat that draws it. Without one, nothing does. */
  place?: ComposerPlace;
  /** Its position in that place, smallest first. Without one it comes last. */
  order?: number;
  Render?: ComponentType<ExtensionChipRenderProps>;
};

export type ExtensionDockItemRenderProps = {
  contract?: DockContract;
  dockItem: ExtensionDockItemContribution;
  extension: RegisteredExtension;
};

export type ExtensionDockItemContribution = {
  id: string;
  label: string;
  order?: number;
  Render: ComponentType<ExtensionDockItemRenderProps>;
};

export type RegisteredExtension = ExtensionMeta & {
  chips: ExtensionChipContribution[];
  commands: ExtensionCommandContribution[];
  dashboardWidgets: ProjectDashboardWidgetContribution[];
  dockItems: ExtensionDockItemContribution[];
  modals: ExtensionModalContribution[];
  projectIntegrations: ProjectIntegrationContribution[];
  rail: ExtensionRailContribution[];
  surfaces: ExtensionSurfaceContribution[];
  toasts: ExtensionToastContribution[];
  views: ExtensionViewContribution[];
  dispose(): Promise<void>;
};

export type ExtensionCapabilityRegistry<TContribution> = {
  get(contributionId: string): TContribution | null;
  list(): TContribution[];
  register(contribution: TContribution): void;
};

export type ExtensionRailRegistry =
  ExtensionCapabilityRegistry<ExtensionRailContribution>;

export type ExtensionSurfaceRegistry =
  ExtensionCapabilityRegistry<ExtensionSurfaceContribution>;

export type ExtensionCommandRegistry =
  ExtensionCapabilityRegistry<ExtensionCommandContribution>;

export type ExtensionModalRegistry =
  ExtensionCapabilityRegistry<ExtensionModalContribution>;

export type ExtensionToastRegistry =
  ExtensionCapabilityRegistry<ExtensionToastContribution>;

export type ExtensionChipRegistry =
  ExtensionCapabilityRegistry<ExtensionChipContribution>;

export type ExtensionDockItemRegistry =
  ExtensionCapabilityRegistry<ExtensionDockItemContribution>;

export type ExtensionViewRegistry =
  ExtensionCapabilityRegistry<ExtensionViewContribution>;

export type ProjectDashboardWidgetRegistry =
  ExtensionCapabilityRegistry<ProjectDashboardWidgetContribution>;

export type ExtensionPorts = {
  chat?: ChatPort;
  windows?: WindowPort;
};

export type ExtensionHost = {
  chips: ExtensionChipRegistry;
  commands: ExtensionCommandRegistry;
  dashboardWidgets: ProjectDashboardWidgetRegistry;
  dockItems: ExtensionDockItemRegistry;
  meta: ExtensionMeta;
  modals: ExtensionModalRegistry;
  ports: ExtensionPorts;
  projectIntegrations: ProjectIntegrationRegistry;
  rail: ExtensionRailRegistry;
  registerSettings: (contribution: SettingsContribution) => SettingsContribution;
  registerWorkspaceTicketsView?: (Component: ComponentType) => () => void;
  /** What a page of this extension says about itself at the foot of the left rail. Asked only while the rail shows it. */
  registerRailPageFacts?: (surfaceId: string, source: RailPageSource) => () => void;
  /** Offers a window of this extension on the page "New pane", with what it says there. */
  registerPanePicker?: (entry: Omit<PanePickerContribution, "owner">, source?: PanePickerSource) => void;
  surfaces: ExtensionSurfaceRegistry;
  toasts: ExtensionToastRegistry;
  views: ExtensionViewRegistry;
  dispose(): Promise<void>;
};

export type ExtensionInstaller = (host: ExtensionHost) => void;
