// The frozen frontend plugin contract (§2 of plugin-contracts-v1.md) as a
// local type module. SUPERSEDED BY `@lens/plugin` when dean's types land —
// the shapes here are verbatim from the settled contract, so the swap is an
// import-path change only. No implementation lives here: nexus consumes
// these types; the host implements them.
import type { ComponentType } from "react";
import type {
  PluginInteropAPI,
  RailRender,
  SurfaceHeaderDescriptor,
  SurfaceHeaderFactory,
  SurfaceHeaderHandle,
  SurfaceHeaderInstance,
} from "@lens/plugin";
import type { ChatPaneBinding, ChatPlaneContract } from "@/plugin/chat-plane";
import type { TerminalPlaneContract } from "@/plugin/terminal-plane";
import type { ContextScopeBinding } from "@/ui/workbench/protocol/contextScopeBinding";
import type { PaneContextBinding } from "@/ui/workbench/protocol/paneContextBinding";
import type { ScopedReferenceProvider } from "@/ui/features/references/references";
import type { SurfaceUpdateOptions } from "@/ui/workbench/protocol";
import type { ExtensionHeaderControlsProps } from "@/ports/extensions/ExtensionPort";
import type { NexusSubagent } from "@/runtime/nexus/contract/types";
import type { PersistedActionItem } from "@/runtime/types/projects";
import type { AgentHealthSource, WaitingAgentSource } from "@/ports/attention";
import type { PaletteItemSource } from "@/ports/palette";
import type { PanePickerSource } from "@/ui/workbench/protocol/panePickerSource";
import type { PluginLanes } from "@/plugin/runtime/pluginLanes";

export type {
  ChatControlRequestsAddOnCapability,
  ChatPlaneContract,
  ChatQueueAddOnCapability,
  ChatPaneBinding,
  ChatPaneBindingResolver,
  ChatPlaneMessage,
  ChatPlaneStreamRow,
  ResolvedChatPaneBinding,
} from "@/plugin/chat-plane";

export type Params = Record<string, unknown>;
export type Unsubscribe = (() => void) & { ready?: Promise<void> };

export type Capability =
  | "storage"
  | "events:session"
  | "events:turn"
  | "events:nav"
  | "events:fleet"
  | "events:terminal"
  | "events:pact"
  | "events:session-stream"
  | "events:runtime-snapshot"
  | "events:hook-requests"
  | "network:localhost"
  | "network:internet"
  | "sidecar"
  | "bus:transport"
  | "agent:tools"
  | "agent:scaffolds"
  | "kernel:chat-plane"
  | "kernel:sessions:read"
  | "kernel:terminal"
  | `plugin:${string}:open`;

export type SurfaceRenderProps = {
  params: Params;
  chatBinding?: ChatPaneBinding;
  /** C16 read-only pane context, forwarded one-way from the pane (see core
   * SurfaceRenderProps). Display/annotation only; never written back. */
  paneContextBinding?: PaneContextBinding;
  /** C17 read-only execution/read context, forwarded one-way from the pane. */
  contextScopeBinding?: ContextScopeBinding;
  updateParams: (params: Params, options?: SurfaceUpdateOptions) => void;
  /** Close this surface/tab through the workbench layout contract (optional in standalone harnesses). */
  close?: () => void;
  active: boolean;
  /** Whether it stands in the main area and not beside it. */
  inMain?: boolean;
};
export type SurfaceRender = ComponentType<SurfaceRenderProps>;
export type SurfaceHeaderControls = ComponentType<ExtensionHeaderControlsProps>;
export type {
  SurfaceHeaderDescriptor,
  SurfaceHeaderFactory,
  SurfaceHeaderHandle,
  SurfaceHeaderInstance,
};
export type SurfaceBindOptions = {
  HeaderRightControls?: SurfaceHeaderControls;
  /** C36 header descriptor factory; the manifest surface declares "header": "descriptor". */
  header?: SurfaceHeaderFactory;
};
export type { RailRender } from "@lens/plugin";
export type CommandRun = () => void | Promise<void>;
// --- project integration port (copy of src/ports/extensions/ProjectIntegrationPort.ts)
export type ProjectRuntimeLinkMetadataValue = string | number | boolean | null;

export type ProjectIntegrationRuntimeLink = Readonly<{
  id: string;
  project_id: string;
  kind: string;
  /** Where the target lives (e.g. a gateway URL); `null` on legacy rows. */
  source: string | null;
  target_id: string;
  role: string;
  created_at: number;
  updated_at: number;
  metadata: Record<string, unknown>;
  /** Host-stamped owner; `null` when the row is unstamped or legacy. */
  provider_id: string | null;
  integration_id: string | null;
}>;

/**
 * A runtime link write requested by a provider. There is no project, owner
 * or kind list here: the host captures the rendered project and stamps the
 * provider identity from its own registry; extra properties are ignored.
 */
export type ProjectRuntimeLinkAddInput = {
  kind: string;
  /** Opaque provider locator, stored verbatim. Never a credential. */
  source: string;
  targetId: string;
  role?: string;
  metadata?: Readonly<Record<string, ProjectRuntimeLinkMetadataValue>>;
};

export type ProjectRuntimeLinkRemoveInput = { id: string };

/** Bounded result of a committed write; never the whole project detail. */
export type RuntimeLinkReceipt = Readonly<{
  id: string;
  kind: string;
  source: string;
  targetId: string;
  role: string;
  createdAt: number;
  updatedAt: number;
}>;

export type RuntimeLinkRefusalCode =
  | "kind_not_declared"
  | "invalid"
  | "owner_conflict"
  | "not_found"
  | "retired"
  | "unavailable"
  | "unknown";

export type RuntimeLinkRefusal =
  | Readonly<{
      status: "refused";
      code: "retired";
      committed: boolean;
      message: string;
    }>
  | Readonly<{
      status: "refused";
      code: Exclude<RuntimeLinkRefusalCode, "retired">;
      message: string;
    }>;

export type RuntimeLinkResult =
  | Readonly<{ status: "committed"; receipt: RuntimeLinkReceipt }>
  | RuntimeLinkRefusal;

/** Host-provided, scoped runtime link writer for one rendered project. */
export type ProjectRuntimeLinkActions = Readonly<{
  add(input: ProjectRuntimeLinkAddInput): Promise<RuntimeLinkResult>;
  remove(input: ProjectRuntimeLinkRemoveInput): Promise<RuntimeLinkResult>;
}>;

export type ProjectIntegrationRenderProps = {
  /** Expanded project manager integration only. An instruction is always reviewed before launch. */
  agentLaunch?: Readonly<{
    projectName: string;
    folders: readonly { id: string; label: string; path: string }[];
    dialogOnly?: boolean;
    request?: { id: string; action: "launch" | "link"; initialPrompt: string };
    onConsumed?(id: string): void;
    onThreads?(name: string): void;
    recentDiscussions?: readonly { id: string; title: string; ref: string; open(): void }[] | null;
  }>;
  mode: "summary" | "expanded";
  projectId: string;
  projectName?: string;
  runtimeLinks: readonly ProjectIntegrationRuntimeLink[];
  selectedId: string | null;
  onSelect(id: string): void;
  /** Present only for an integration whose manifest declares runtime link writes. */
  runtimeLinkActions?: ProjectRuntimeLinkActions;
};

export type ProjectIntegrationOpenTarget = {
  extensionId: string;
  surfaceId: string;
  params: Record<string, string>;
  /**
   * Optional pane title (for example the opened agent's current name).
   * Display only: it is not part of the target's identity, source fences,
   * navigation dedupe or permissions. The host bounds it (plain text, no
   * control characters, length cap) and passes it to canonical navigation;
   * absent means the surface's own label, as before.
   */
  title?: string;
  /**
   * Side target: the chat binding of this plugin's OWN declared right-slot
   * surface. The host copies it as bounded plain data (at most 2 KiB UTF-8),
   * checks its resolver belongs to this activation, and opens the surface in
   * the right panel itself. Never on a main target.
   */
  chatBinding?: ChatPaneBinding;
};

export type ProjectIntegrationOpenInput = {
  projectId: string;
  /**
   * Item selection (Action Board): an item id. Runtime link selection
   * (Nexus): a link id from `runtimeLinks`; the host only calls open when the
   * id is a link of `projectId`.
   */
  selectedId: string | null;
  /** The host's current runtime links of `projectId`. */
  runtimeLinks?: readonly ProjectIntegrationRuntimeLink[];
};

/**
 * One linked target as a Fleet member. `online` means connected or present,
 * NOT working; `offline` needs provider evidence; anything else the provider
 * cannot establish is `unavailable`.
 */
export type ProjectFleetLinkState = "online" | "offline" | "unavailable" | "unresolved";

/** Copy of the host's bounded presentation mark (C36/C35 Amendment 1):
 *  id ≤ 64, label ≤ 80, tooltip ≤ 40 code points, host-validated. */
export type PresentationMark = Readonly<{
  id: string;
  label: string;
  tooltip: string;
  emphasis?: "normal" | "muted";
}>;

export type ProjectFleetLinkActivity = "working" | "waiting" | "idle";

export type ProjectFleetCompaction = Readonly<{
  trigger?: "auto" | "manual";
  waitingCount?: number;
}>;

export type ProjectFleetLinkRow = Readonly<{
  linkId: string;
  label: string;
  state: ProjectFleetLinkState;
  agentId?: string;
  sessionId?: string;
  subagents?: readonly NexusSubagent[];
  activity?: ProjectFleetLinkActivity;
  currentWork?: string;
  detail?: string;
  /** Replaces `detail` with a host-drawn mark; `detail` stays its fallback text. */
  detailMark?: PresentationMark;
  /** Live compaction state when the exact bound target is compacting. */
  compacting?: ProjectFleetCompaction;
  /** Optional Lens metadata job role id or label. */
  jobRole?: string | null;
  /** The member's avatar: identicon seed, or an image data URL. */
  avatar?: Readonly<
    | { kind: "identicon"; seed: string }
    | { kind: "image"; seed: string; dataUrl: string }
  >;
}>;

/**
 * Read-only Fleet projection over the project's runtime links. The host
 * passes the project's current links of the declared Fleet kinds on every
 * read and admits only rows for those link ids. `null` means the provider
 * cannot project right now.
 */
export type ProjectFleetSource = {
  getSnapshot(
    links: readonly ProjectIntegrationRuntimeLink[],
  ): readonly ProjectFleetLinkRow[] | null;
  subscribe(listener: () => void): () => void;
  refresh(
    links: readonly ProjectIntegrationRuntimeLink[],
  ): Promise<readonly ProjectFleetLinkRow[] | null>;
  /** Optional: each linked target's reported working directory, on demand (C35). */
  workdirs?(
    links: readonly ProjectIntegrationRuntimeLink[],
  ): Promise<readonly ProjectAgentWorkdir[] | null>;
};

/** A linked target's reported working directory (absolute path). */
export type ProjectAgentWorkdir = Readonly<{
  linkId: string;
  path: string;
}>;

export type ProjectActionItemsSource = {
  getSnapshot(): readonly PersistedActionItem[];
  subscribe(listener: () => void): () => void;
  refresh(): Promise<readonly PersistedActionItem[]>;
};

/** Copy of the host's comment delivery request (C35/C40): frozen plain data. */
export type ProjectCommentDeliveryInput = Readonly<{
  voiceContext?: import("@/ports/chat/ChatPort").ChatInput["voiceContext"];
  link: ProjectIntegrationRuntimeLink;
  message: string;
  idempotencyKey: string;
}>;

/** `accepted` carries the bus receipt; `refused` sent nothing; `unknown` may have sent. */
export type ProjectCommentDeliveryResult =
  | Readonly<{ status: "accepted"; messageId: string }>
  | Readonly<{ status: "refused" | "unknown"; reason: string }>;

/** An exact roster agent independent of a project runtime link (C40 file ownership). */
export type ProjectFileOwnerAgent = Readonly<{
  gatewayUrl: string;
  agentId: string;
  node: string | null;
  label: string;
  state: "online" | "offline" | "unavailable" | "unresolved";
  memberKind?: "agent" | "human";
}>;

export type ProjectFileOwnerDeliveryInput = Readonly<
  Pick<ProjectFileOwnerAgent, "gatewayUrl" | "agentId" | "node"> & {
    voiceContext?: import("@/ports/chat/ChatPort").ChatInput["voiceContext"];
    label?: string;
    message: string;
    idempotencyKey: string;
  }
>;

/** For standalone file owners only. Refreshes the provider's existing roster. */
export type ProjectFileOwnerDeliverySource = {
  /** Re-read after subscription updates; the array need not be referentially stable. */
  getSnapshot(): readonly ProjectFileOwnerAgent[];
  subscribe(listener: () => void): () => void;
  refresh(): Promise<unknown>;
  send(input: ProjectFileOwnerDeliveryInput): Promise<ProjectCommentDeliveryResult>;
};

export type ProjectCommentDeliverySource = {
  send(input: ProjectCommentDeliveryInput): Promise<ProjectCommentDeliveryResult>;
  fileOwners?: ProjectFileOwnerDeliverySource;
  roster?: ProjectFileOwnerDeliverySource;
};

export type ProjectOperatorIdentity = Readonly<{
  name: string;
  readonly source?: string | null;
}>;

export type ProjectOperatorSource = {
  getSnapshot(): ProjectOperatorIdentity | null;
  subscribe(listener: () => void): () => void;
};

/** What a plugin binds; identity, labels and declared capabilities come from the manifest. */
export type ProjectIntegrationBinding = {
  Render: ComponentType<ProjectIntegrationRenderProps>;
  actionItems?: ProjectActionItemsSource;
  /** Fleet projection; its kinds and label are declared in the manifest. */
  fleet?: ProjectFleetSource;
  /** Operator sends of Lens comments to the declared Fleet kinds. */
  commentDelivery?: ProjectCommentDeliverySource;
  /** Signed-in human operator identity reported by the provider. */
  readonly operator?: ProjectOperatorSource;
  open(input: ProjectIntegrationOpenInput): ProjectIntegrationOpenTarget;
  sessionProvenance?(sessionIds: readonly string[]): ReadonlySet<string>;
};

export type EventStream =
  "session" | "turn" | "nav" | "terminal" | "session-stream" | "runtime-snapshot" | "hook-requests";

export interface PluginStorage {
  has(key: string): boolean;
  get<T = unknown>(key: string): T | undefined;
  get<T>(key: string, fallback: T): T;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): readonly string[];
  clear(): Promise<void>;
}

export interface PluginContext {
  readonly nexus?: import("@lens/plugin").PluginContext["nexus"];
  plugins: PluginInteropAPI;
  manifest: Readonly<{ id: string; name: string; version: string }>;
  surfaces: {
    bind(id: string, render: SurfaceRender, options?: SurfaceBindOptions): void;
  };
  rail: { bind(id: string, render: RailRender): void };
  commands: { bind(id: string, run: CommandRun): void };
  projectIntegrations: {
    bind(id: string, contribution: ProjectIntegrationBinding): void;
  };
  /** Owners of the declared reference kinds (host-provided; absent on older hosts). */
  references?: {
    bind(id: string, owner: ScopedReferenceProvider): void;
  };
  nav: {
    openSettings?(id: string, section?: string): boolean;
    openSurface(
      id: string,
      params?: Params,
      placement?: {
        title?: string;
        chatBinding?: ChatPaneBinding;
        placement?: "tab" | "split";
        moveToRegion?: boolean;
        floating?: boolean;
        regionAffinity?: "main" | "right" | "bottom" | "left";
        /** "Open as tab in main": a deliberate tab beside main's
         * one thing instead of in its place. */
        asTab?: boolean;
      },
      paneContextBinding?: PaneContextBinding,
    ): void;
  };
  backend: {
    /** `read: true` marks a view read and `cleanup` (a coalescing key) an
     * observer park/stop or unwatch: each shares its own bounded lane of the
     * bridge and may wait. A read that waits too long is refused; a cleanup
     * is owed until one send succeeds. Unmarked calls (Stop,
     * sends, status) go out at once (r2.2). */
    invoke<T>(verb: string, args?: object, options?: { read?: boolean; cleanup?: boolean | string }): Promise<T>;
  };
  storage: PluginStorage;
  events: {
    on<E>(stream: EventStream, handler: (event: E) => void): Unsubscribe;
  };
  /** The Lens event bus: this plugin's lanes. */
  lanes?: PluginLanes;
  waitingAgentRequests?: { bind(source: WaitingAgentSource): void; bindHealth?(source: AgentHealthSource): void };
  paletteItems?: { bind(source: PaletteItemSource): void };
  panePicker?: { bind(id: string, source: PanePickerSource): void };
  fail: (action: string, error: unknown) => void;
  chatPlane?: ChatPlaneContract;
  terminal?: TerminalPlaneContract;
}

export interface LensPlugin {
  activate(ctx: PluginContext): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}
