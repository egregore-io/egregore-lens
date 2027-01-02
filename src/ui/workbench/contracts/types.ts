import type { LensRuntimeContract } from "@/runtime/LensRuntimeContract";
import type {
  ChatMessage,
  ChatStreamRow,
  ContextSnapshot,
  ProviderGroup,
  ScaffoldPanelData,
  ToolCallChip,
} from "@/lib/types";
import type { SessionMeta } from "@/runtime/types/sessions";
import type {
  ChatActiveProfile,
  ChatHydrationStatus,
  ChatInput,
  ChatProjectionMode,
  ChatRewindSnapshotMeta,
  ChatSessionMeta,
  ChatSessionStatus,
  ModelSelection,
  OverseerRuntimeStatus,
  PendingMessage,
  ReasoningEffort,
  RewindSessionOptions,
  SendMode,
} from "@/ports/chat/ChatPort";
import type { ScaffoldInvocation } from "@/ports/scaffolds/ScaffoldPort";
import type { RunningSubagentItem } from "@/ui/features/subagents";
import type {
  FloatingWindowState,
  PaneParams,
  PaneKind,
  SurfaceAssociation,
  SlotChrome,
  WindowBounds,
} from "../protocol/panes";
import type { ChatPaneBinding } from "../protocol/chatPaneBinding";
import type {
  RegionId,
  RegionLayout,
  SurfaceClosePolicy,
  SurfaceCompanionOwner,
  SurfaceKind,
  SurfaceOpenInput,
  SurfaceUpdateOptions,
  SurfaceRegionClaim,
  TileNode,
  TileDirection,
  WorkbenchLayoutState,
} from "../protocol/tiling";

export type {
  RegionExit,
  WorkbenchViewId,
  RegionExitPorts,
  RegionClaimContext,
} from "./regionExit";
import type { RegionExit } from "./regionExit";
import type { SurfaceInstanceStateContract } from "./surfaceInstanceState";

export type CapabilityUnavailable = {
  available: false;
  reason?: string;
};

export type Capability<TCapability extends object = object> =
  CapabilityUnavailable | ({ available: true } & TCapability);

export type CapabilityGroupId =
  | "layout"
  | "rail"
  | "workspace"
  | "project"
  | "session"
  | "scaffold"
  | "git"
  | "actions"
  | "commands"
  | "runtime"
  | "extension"
  | "nativeWindow"
  | "profile"
  | "provider"
  | "agent"
  | "auxiliary"
  | "context"
  | "permissions"
  | "artifacts"
  | "workflow";

export type LayoutCapability = {
  openSurface(input: SurfaceOpenInput): string;
  updateSurfaceParams(
    surfaceId: string,
    params: PaneParams,
    options?: SurfaceUpdateOptions,
  ): void;
  focusSurface(surfaceId: string): void;
};

export type RailCapability = {
  railId: RegionId;
  setActivePane?(paneId: string): void;
};

export type WorkspaceCapability = {
  rootPath?: string | null;
  readFile?(path: string, cwd?: string | null): Promise<unknown>;
  writeFile?(path: string, contents: string): Promise<unknown>;
  readTree?(
    rootPath?: string | null,
    options?: {
      cwd?: string | null;
      maxDepth?: number | null;
      maxItems?: number | null;
    },
  ): Promise<unknown>;
};

export type ProjectCapability = {
  projectId?: string | null;
  projects?: ProjectCapabilityProject[];
  addProjectFolder?(project: ProjectCapabilityProject): void;
  createProject?(): void;
  newChatInProject?(project: ProjectCapabilityProject | null): void;
  listProjects?(): Promise<unknown[]>;
  openProject?(projectId: string): void;
};

export type ProjectCapabilityProject = {
  id: string;
  name: string;
  color?: string | null;
  icon?: string | null;
};

export type SessionCapability = {
  sessionId?: string | null;
  activeSessionMeta?: SessionMeta | null;
  inFlight?: boolean;
  focusSession?(sessionId: string): Promise<void> | void;
  newChat?(options?: { projectId?: string | null }): Promise<void> | void;
  newProjectSession?(projectId: string): Promise<string | null>;
  continueSession?(): Promise<void>;
  stopSession?(): Promise<void>;
};

export type ScaffoldCapability = {
  associations: Extract<SurfaceAssociation, { type: "scaffold" }>[];
  scaffolds?: ScaffoldPanelData[];
  getScaffold?(name: string): ScaffoldPanelData | null;
  read?(scaffoldKey: string): unknown;
  invoke?(
    scaffoldKey: string,
    operation: string,
    payload: unknown,
  ): Promise<unknown>;
  invokeScaffold?(input: ScaffoldInvocation): Promise<unknown>;
};

export type GitCapability = {
  repositoryRoot?: string | null;
  refresh?(): Promise<void> | void;
};

export type ActionsCapability = {
  list?(): Promise<unknown[]>;
  open?(actionId: string): void;
};

export type CommandsCapability = {
  listCommands?(): CommandContract[];
  runCommand?(commandId: string): Promise<void> | void;
};

export type RuntimeCapability = {
  runtime: LensRuntimeContract;
};

export type ExtensionCapability = {
  extensionId?: string | null;
  surfaceId?: string | null;
};

export type NativeWindowCapability = {
  runCommand?(command: "minimize" | "maximize" | "close"): Promise<void>;
};

export type ProfileCapability = {
  activeProfileId?: string | null;
  switchProfile?(profileId: string): Promise<void>;
};

export type ProviderCapability = {
  providerId?: string | null;
  listProviders?(): Promise<unknown>;
};

export type AgentCapability = {
  agentId?: string | null;
  listAgents?(): Promise<unknown>;
};

export type AuxiliaryCapability = {
  auxiliaryId?: string | null;
  wake?(): Promise<void> | void;
};

export type ContextCapability = {
  sessionId?: string | null;
  getSnapshot?(): Promise<unknown>;
  subscribe?(handler: (event: unknown) => void): Promise<() => void>;
};

export type PermissionCapability = {
  trustLevel?: "trusted" | "ask" | "readonly" | string;
  canRead: boolean;
  canWrite: boolean;
  rootPath?: string | null;
};

export type ArtifactCapability = {
  openArtifact?(artifactId: string): Promise<void> | void;
  previewArtifact?(artifactId: string): Promise<unknown>;
};

export type WorkflowCapability = {
  workflowId?: string | null;
  listRuns?(): Promise<unknown[]>;
};

export type WorkbenchCapabilityMap = {
  layout: Capability<LayoutCapability>;
  rail: Capability<RailCapability>;
  workspace: Capability<WorkspaceCapability>;
  project: Capability<ProjectCapability>;
  session: Capability<SessionCapability>;
  scaffold: Capability<ScaffoldCapability>;
  git: Capability<GitCapability>;
  actions: Capability<ActionsCapability>;
  commands: Capability<CommandsCapability>;
  runtime: Capability<RuntimeCapability>;
  extension: Capability<ExtensionCapability>;
  nativeWindow: Capability<NativeWindowCapability>;
  profile: Capability<ProfileCapability>;
  provider: Capability<ProviderCapability>;
  agent: Capability<AgentCapability>;
  auxiliary: Capability<AuxiliaryCapability>;
  context: Capability<ContextCapability>;
  permissions: Capability<PermissionCapability>;
  artifacts: Capability<ArtifactCapability>;
  workflow: Capability<WorkflowCapability>;
};

export type CompositionCapabilities = WorkbenchCapabilityMap;
export type SurfaceCapabilities = WorkbenchCapabilityMap;
export type RailCapabilities = WorkbenchCapabilityMap;

export function unavailableCapability<TCapability extends object = object>(
  reason?: string,
): Capability<TCapability> {
  return reason ? { available: false, reason } : { available: false };
}

export function createUnavailableCapabilities(
  reason = "capability not provided",
): WorkbenchCapabilityMap {
  return {
    actions: unavailableCapability(reason),
    agent: unavailableCapability(reason),
    artifacts: unavailableCapability(reason),
    auxiliary: unavailableCapability(reason),
    commands: unavailableCapability(reason),
    context: unavailableCapability(reason),
    extension: unavailableCapability(reason),
    git: unavailableCapability(reason),
    layout: unavailableCapability(reason),
    nativeWindow: unavailableCapability(reason),
    permissions: unavailableCapability(reason),
    profile: unavailableCapability(reason),
    project: unavailableCapability(reason),
    provider: unavailableCapability(reason),
    rail: unavailableCapability(reason),
    runtime: unavailableCapability(reason),
    scaffold: unavailableCapability(reason),
    session: unavailableCapability(reason),
    workflow: unavailableCapability(reason),
    workspace: unavailableCapability(reason),
  };
}

export type WorkbenchHeaderMode = "overlay" | "reserved" | "hidden";

export type WorkbenchHeaderChrome = {
  mode: WorkbenchHeaderMode;
  insetBlockStart: string;
  safeAreaClassName: string;
};

export type WorkbenchRegionChrome = {
  inlineSize?: string;
  safeAreaClassName: string;
  styleVars: Record<string, string>;
};

export type WorkbenchChromeContract = {
  header: WorkbenchHeaderChrome;
  regions: Partial<Record<RegionId, WorkbenchRegionChrome>>;
};

export type RegionChromeContract = WorkbenchRegionChrome & {
  controls: "none" | "tabs" | "tile-frame" | "custom";
};

export type RegionContract = {
  id: RegionId;
  layout: RegionLayout;
  chrome: RegionChromeContract;
  tenancy: RegionTenancyContract;
  actions: RegionActions;
  capabilities: {
    close: Capability;
    collapse: Capability;
    resize: Capability;
    tile: Capability;
  };
};

export type RegionDefaultTenantContract =
  | {
      kind: "surface";
      policy: "materialize-when-empty" | "opened-without-tree";
      surface: SurfaceOpenInput;
      closePolicy?: SurfaceClosePolicy;
      reason?: string;
    }
  | {
      kind: "none";
      reason?: string;
    };

export type RegionTenantContract = {
  surfaceId: string;
  kind: SurfaceKind;
  title: string;
  active: boolean;
  closePolicy: SurfaceClosePolicy;
  regionClaim: SurfaceRegionClaim;
  companionOf?: SurfaceCompanionOwner;
  extensionId?: string;
  extensionSurfaceId?: string;
  sessionId?: string;
};

export type RegionClaimContract = {
  regionClaim: Extract<SurfaceRegionClaim, "exclusive">;
  surfaceId: string;
  kind: SurfaceKind;
  title: string;
  companionOf?: SurfaceCompanionOwner;
  extensionId?: string;
  extensionSurfaceId?: string;
  sessionId?: string;
};

export type RegionTenancyContract = {
  activeSurfaceId: string | null;
  tenants: RegionTenantContract[];
  claimedBy: RegionClaimContract | null;
  defaultTenant: RegionDefaultTenantContract;
};

export type RegionActions = {
  open(): void;
  close(): void;
  collapse(): void;
  restore(): void;
  resize(size: number): void;
};

export type RailPaneSeed = {
  surfaceId: string;
  paneId?: string;
  contributionId?: string;
  kind?: PaneKind;
  title?: string;
  params?: PaneParams;
  closable?: boolean;
  regionClaim?: SurfaceRegionClaim;
  companionOf?: SurfaceCompanionOwner;
  pinned?: boolean;
  extensionId?: string;
  extensionSurfaceId?: string;
  sessionId?: string;
  associations?: SurfaceAssociation[];
};

export type TileNodeSeed = TileNode;

export type RailCompositionMode =
  | {
      kind: "single";
      pane: RailPaneSeed;
      paneChrome: "none";
      backdrop: "full-rail";
    }
  | {
      kind: "tabs";
      panes: RailPaneSeed[];
      activePaneId?: string;
      paneChrome: "tabs";
      backdrop: "framed" | "full-rail";
    }
  | {
      kind: "tiles";
      panes: RailPaneSeed[];
      initialTree: TileNodeSeed;
      paneChrome: "tile-frame";
      backdrop: "framed";
    };

export type RailActions = {
  focusPane?(paneId: string): void;
  openPane?(pane: RailPaneSeed): string;
  closePane?(paneId: string): void;
  resizeSplit?(splitId: string, sizes: [number, number]): void;
  splitPane?(paneId: string, direction: TileDirection): string | void;
  resize?(size: number): void;
};

export type RailContract = {
  id: RegionId;
  label: string;
  composition: RailCompositionMode;
  chrome: {
    header: WorkbenchHeaderChrome;
    region: WorkbenchRegionChrome;
    controls: "none" | "tabs" | "tile-frame" | "custom";
    safeAreaClassName: string;
  };
  actions: RailActions;
  capabilities: RailCapabilities;
  /** How the user leaves this rail region. Present when the rail is owned by
   * an exclusive/takeover view. Rendered by RailFrame as an exit control
   * outside the RegionErrorBoundary. */
  exit?: RegionExit;
};

export type { SurfaceAssociation } from "../protocol/panes";

export type SurfaceContract = {
  identity: {
    surfaceId: string;
    kind: SurfaceKind;
    extensionId?: string;
    extensionSurfaceId?: string;
    sessionId?: string;
  };
  instanceState: SurfaceInstanceStateContract;
  title: string;
  active: boolean;
  params: PaneParams;
  chrome: {
    regionId: RegionId;
    header: WorkbenchHeaderChrome;
    frame: "none" | "tile" | "floating" | "native";
    safeAreaClassName: string;
  };
  associations: SurfaceAssociation[];
  tenancy: SurfaceTenancyContract;
  chat?: ChatContract;
  capabilities: SurfaceCapabilities;
  actions: SurfaceActions;
  bus: CompositionBusContract;
  storage: CompositionStorageContract;
};

/** How a surface occupies and depends on its region. These fields mirror the
 * live `SurfaceInstance` fields in the layout layer so the contract reflects
 * the composition primitives that already ship in `protocol/tiling.ts`. */
export type SurfaceTenancyContract = {
  regionAffinity: RegionId;
  closePolicy: SurfaceClosePolicy;
  /** "shared" joins the region's tab stack; "exclusive" owns the whole
   * region. Mirrors `SurfaceInstance.regionClaim`. */
  regionClaim: SurfaceRegionClaim;
  /** When set, the surface only exists while its owner surface is shown in
   * main, and closes when the owner leaves. Mirrors
   * `SurfaceInstance.companionOf`. */
  companionOf?: SurfaceCompanionOwner;
};

export type ChatScope =
  | "primary"
  | "floating"
  | "extension-assistant"
  | "auxiliary"
  | "readonly-branch"
  | string;

/**
 * Surface presentation mode — a BOUNDED, gate-checkable declaration of how the
 * whole chat renders. `"conversation"` (default): user/assistant bubbles.
 * `"thread"`: flat multi-author flow. Plugins may combine this generic
 * presentation metadata with their own registered row kind. Fork-inexpressible:
 * the gate bounds the value to this set, so a custom chat "type" can't smuggle
 * an incoherent mix of bubble rows into a thread.
 */
export type ChatPresentation = "conversation" | "thread";

/** Exact runtime session identity for an operator-owned local Shell. Not a
 * terminal endpoint, a layout ID, or authority to execute a command. */
export type OperatorSessionIdentity = Readonly<
  (
    { kind: "native"; sessionId: string; projectIsCurrent?(): boolean } |
    { kind: "linked"; gatewayUrl: string; agentId: string; sessionId: string; node?: string }
  ) & {
    /** Origin-owned folder for this exact local session, not a peer path
     * or the currently selected pane's cwd. The native host validates it. */
    localSessionFolder?: string;
    /** Repeat the local details lookup for this exact native visit. */
    retryLocalSessionFolder?(): void;
  }
>;

export type ChatIdentityContract = {
  chatId: string;
  scope: ChatScope;
  chatBinding?: ChatPaneBinding;
  sessionId?: string | null;
  agentId?: string | null;
  surfaceId?: string;
  projectId?: string | null;
  operatorSession?: OperatorSessionIdentity;
  branchId?: string | null;
  /** Surface presentation mode; absent ⇒ `"conversation"`. */
  presentation?: ChatPresentation;
  /** Whole-message interaction: Quote by default, or Reply for channels.
   * Independent of presentation: direct chats may use flat rows. */
  messageAction?: "quote" | "reply";
  /** The source visit the shown transcript was read in (its Gateway, and
   * which visit to it), when the owner can prove one. Answers to list items
   * are bound to it: absent, none are offered. */
  sourceKey?: string;
  /** The bound source visit as its owner holds it NOW (before any repaint);
   * anything other than `sourceKey` means that visit is over. */
  sourceKeyNow?(): string | undefined;
};

export type ChatTranscriptContract = {
  hydrationStatus: ChatHydrationStatus;
  projectionMode: ChatProjectionMode;
  viewport: Record<string, unknown> | null;
  messages: ChatMessage[];
  rows: ChatStreamRow[];
  toolCalls: ToolCallChip[];
  snapshot: ContextSnapshot | null;
  /** Optional durable-history cursor owned by the runtime projection. */
  pagination?: {
    hasBefore: boolean;
    hasAfter?: boolean;
    canAutoFillBefore?: boolean;
    /** Goes to the newest messages, however often the way is cut off. The result gives that up. */
    returnToLatest?(byHand?: boolean): (() => void) | void;
    /** This view's reader is further up, until the result is called. All views of a chat share its rows. */
    readFurtherUp?(): () => void;
    /** Another view's reader is further up: the newest messages come only when this one's reader asks. */
    heldByReader?: boolean;
    /** So many new messages wait for the way back to the end, and are not among the rows. */
    waitingMessages?: number;
    loadingBefore: boolean;
    loadBefore(): Promise<void> | void;
    loadBeforeError?: string | null;
    retryLoadBefore?(): Promise<void> | void;
  };
  /** Load the full body of a truncated bridge history block on demand. */
  loadFullBlock?(blockId: string): Promise<boolean>;
  /** Report turn IDs currently visible in the viewport so eviction protects them. */
  onVisibleTurnIdsChange?(turnIds: ReadonlySet<string>, ownerId?: string): void;
  rememberViewport?(
    surface: string,
    viewport: Record<string, unknown>,
    state?: Record<string, unknown>,
  ): void;
};

/** A Lens project as the composer's project picker offers it. */
export type ChatProjectChoice = { id: string; name: string };

export type ChatProjectScopeAction = {
  /** The session's current project. `id` is null when the owner records the
   * project by name only (Nexus agent metadata). Null means no project. */
  current: { id: string | null; name: string | null } | null;
  /** Honest reason the project cannot change from this pane. */
  disabledReason?: string | null;
  /** The owner cannot confirm the session's project right now: not read yet
   *  for this visit, or a write's read-back failed. `current` is then only
   *  the last value known to have been written (or null), the picker says
   *  so, and no choice is ever treated as already current. */
  unconfirmed?: boolean;
  /** Record the choice for this pane's session; null clears it. */
  select(project: ChatProjectChoice | null): Promise<void> | void;
};

export type ChatComposerContract = {
  mode: SendMode;
  draft?: string;
  placeholder?: string;
  readonly: boolean;
  disabledReason?: string | null;
  /** Read-only, adapter-reported session folder. Omitted means no folder seat.
   * Unavailable must not expose a retained path as current. This is display
   * evidence only, never execution scope or permission to change directory. */
  workingDirectory?: {
    path: string | null;
    status: "reported" | "unavailable";
    /** Optional project display name bound to this lane/session (A-051). */
    project?: string | null;
    /** Optional git branch/worktree label bound to this cwd (A-053). */
    branch?: string | null;
  };
  /** Read-only, adapter-reported session runtime presentation ("headed" or
   * "headless"). Omitted when unknown, disconnected, retired, or not a
   * runtime-backed session. Display evidence only. */
  runtimeMode?: "headed" | "headless";
  /** A-056: interactive Monitor door into a headed agent's live terminal.
   * Present ONLY for headed agents that support attach; omitted for headless. */
  terminalDoor?: {
    label: string;
    disabledReason?: string | null;
    /** "agent" (default): the headed agent's live terminal. "shell" (story 3):
     * the session's own Shell tab, opened or jumped to. Only the mark differs. */
    kind?: "agent" | "shell";
    /** `trusted`: the operator's own click or key (isTrusted), for doors that start a
     * session Shell only on operator input. */
    onOpen(input?: { trusted: boolean }): void;
  };
  /** A-049: direct Compact action inside the Context ring popover that
   * preserves the composer draft and attachments. */
  compactAction?: {
    label?: string;
    disabledReason?: string | null;
    run(): Promise<void> | void;
  };
  /** A-050: direct Open Brief action inside the Context ring popover.
   * also the pane's own Brief control beside the ring. The session
   * owner opens THIS session's Brief in the window's rail (beside the pane
   * when the pane is itself in the rail), whatever the pane's placement. */
  inspectBrief?: () => void;
  /** why this session's Brief cannot open from its pane (for example
   * a peer lane whose Brief lives on its own machine). Drawn as a disabled
   * Brief control; ignored when inspectBrief is supplied. */
  inspectBriefUnavailableReason?: string;
  /** this pane's own project scope. The picker lists Lens projects and
   * the session owner records the choice for ITS session only. */
  projectScope?: ChatProjectScopeAction;
  /** A-171: quiet channel scope description rendered under a channel composer. */
  channelFooter?: {
    name: string;
    description?: string | null;
  };
  submit(input: ChatInput): Promise<void> | void;
  /** Ordinary Send while active. Omission retains legacy steer-if-available;
   * "submit" delegates to submit regardless of the displayed activity bit.
   * This is a UI action policy, not proof of native delivery capability. */
  defaultSubmitMode?: "submit" | "steer";
  /** the rule (Lens never holds a send): while the phone link reconnects,
   * an ordinary submit still goes out at once and the transport queues it in
   * order behind any pending prompt (session prompts carry a clientMessageId
   * end to end). Absent: a send made while reconnecting is held as a draft. */
  queuesWhileReconnecting?: boolean;
  /** Mid-turn injection: redirect the backend WHILE a turn runs, without
   * waiting for the boundary (submit while inFlight = queue). Optional and
   * per-backend — absent means the backend can't steer and the UI must not
   * offer it. (hooks/steer are Lens-core generics.) */
  steer?(input: ChatInput): Promise<void> | void;
  /** Retry a proved failed outgoing row in place; the source owns its exact identity and admission. */
  retryOutgoing?(rowId: string): Promise<void> | void;
  /** Dismiss a failed or unconfirmed local outgoing row from the transcript. */
  dismissOutgoing?(rowId: string): Promise<void> | void;
  /** Honest adapter semantics for the immediate active-turn action. */
  redirectMode?: "native_steer" | "interrupt_and_send" | "none";
  sendQueued?(ids?: string[]): Promise<void> | void;
  /** `stopped`: confirmed. What the agent does after it is new work. */
  stop?(): Promise<void | { alreadyIdle?: boolean; stopped?: boolean }> | void;
  focus?(): void;
  setDraft?(text: string): void;
  clearDraft?(): void;
  /** Whether this composer's owner holds something it sends with an empty
   * draft (answers to list items waiting in the chat bar). Asked when Send is
   * drawn and again when it is pressed; never counted for a custom submit. */
  hasPendingContent?(): boolean;
};

export type ChatLifecycleContract = {
  status: ChatSessionStatus;
  ready: boolean;
  inFlight: boolean;
  /** True when the agent still has live background work/subagents even if the
   * foreground turn has stopped. */
  backgroundWorkActive?: boolean;
  bootError: string | null;
  activeSessionMeta: ChatSessionMeta | null;
  continue?(): Promise<void> | void;
  newChat?(options?: { projectId?: string | null }): Promise<void> | void;
  refresh?(): Promise<ContextSnapshot | null> | ContextSnapshot | null;
  selectSession?(sessionId: string): Promise<void> | void;
};

export type ChatCoreContract = {
  identity: ChatIdentityContract;
  transcript: ChatTranscriptContract;
  composer: ChatComposerContract;
  lifecycle: ChatLifecycleContract;
};

export type ChatModelOptionChoice = {
  id: string;
  label: string;
  description?: string;
  /** Shown in place of selecting; the choice stays visible. */
  disabledReason?: string;
};

export type ChatModelOptionControl = {
  id: string;
  label: string;
  /** "reasoning" is the effort control; the chip names its current level. */
  role?: "reasoning";
  /** Opaque monotonic offer identity from the catalog read; when present,
   * the picker fences gestures against this exact offer across replacements. */
  offerKey?: string;
  /** Stable binding identity of the underlying model runtime/owner (without
   * read/revision stamps). Prior-mode return only applies across matching keys. */
  bindingKey?: string;
  current: string | null;
  choices: readonly ChatModelOptionChoice[];
  /** The whole control is locked, for example while a switch settles. */
  disabledReason?: string;
  select(choiceId: string): Promise<void> | void;
};

export type ChatModelOptions = {
  /** Display name of the model these options belong to. */
  modelLabel?: string;
  controls: readonly ChatModelOptionControl[];
  /** Why there is no reasoning control, shown in its place. */
  reasoningUnavailableReason?: string;
};

export type ChatProfileAddOnCapability = {
  /** Runtime/native-reported model truth. Never infer from a desired choice. */
  activeModel: ModelSelection | null;
  /** Human-readable evidence qualifier, such as configured or response-reported.
   * Display only; never grants model-selection authority. */
  activeModelDescription?: string;
  /** Existing provider/harness artwork key. Display only: model ids and
   * selection authority remain unchanged. Omitted preserves qualified-id logos. */
  activeModelBrand?: string;
  /** Catalog choice id corresponding to the active model when the reported id is
   * an effort-suffixed or versioned form of a listed choice (presentation only). */
  activeChoiceId?: string;
  /** Closed model chip for this chat. Labels and titles are display text.
   * A warning must be safe to show to the user. */
  presentation?: {
    label?: string;
    /** Override the chip's display only, without claiming active effort or
     * changing the actual model-option selection. Null suppresses the label. */
    effortLabel?: string | null;
    title: string;
    readOnly: boolean;
    catalogWarning?: string;
    /** Safe inline feedback for a failed or uncertain pick in this lane. */
    selectionError?: string;
    /** Stable across refreshed reports for one notice, distinct for a new attempt. */
    selectionErrorId?: number;
    selectionErrorStatus?: string;
    dismissSelectionError?: () => void;
    retrySelection?: () => Promise<void>;
    /** Why the model list is read-only. Model writability is separate from
     * option writability: a read-only model can still carry writable
     * `modelOptions`, which the picker then offers on their own. */
    readOnlyReason?: string;
    /** Keep the picker as it always looks, and have it open to say `readOnlyReason`. */
    explains?: boolean;
    /** The model is still being asked for: its place is kept, and who listens is told so. */
    pending?: boolean;
  };
  /** Options of the current model shown beside the model list: reasoning
   * levels first, then other agent options such as a mode. */
  modelOptions?: ChatModelOptions;
  /** Optional future-submit choice. Undefined preserves legacy/global
   * behavior; null means this chat has no desired next-turn choice. */
  desiredModel?: ModelSelection | null;
  activeProfile: ChatActiveProfile | null;
  apiMode: SendMode;
  /** Optional chat-scoped live catalog. When present, the shared picker uses
   * this catalog instead of the workspace-global provider port. */
  listModelGroups?(): Promise<ProviderGroup[]>;
  /** Optional current snapshot of `listModelGroups`, updated synchronously when
   * an in-menu option change republishes the catalog. */
  modelGroups?: readonly ProviderGroup[];
  /** Provider groups to seat first in the shared model picker. Groups and
   * models still come from the selected live catalog source. */
  preferredProviders?: readonly string[];
  refreshProfiles(): Promise<void> | void;
  setApiMode(mode: SendMode): Promise<void> | void;
  setModel(model: ModelSelection): Promise<void> | void;
  switchProfile(profileId: string): Promise<void> | void;
};

export type ChatContextAddOnCapability = {
  snapshot: ContextSnapshot | null;
  refreshContext(): Promise<ContextSnapshot | null>;
};

export type ChatScaffoldAddOnCapability = {
  invokeScaffold(input: ScaffoldInvocation): Promise<unknown>;
};

export type ChatHistoryAddOnCapability = {
  /** Optional per-action overrides so harnesses like agy can disable branch while enabling rewind. */
  canBranch?: boolean;
  branchDisabledReason?: string;
  canRewind?: boolean;
  rewindDisabledReason?: string;
  branchFromMessage(
    messageOrdinal: number,
    options?: {
      messageId?: string;
      mode?: "before" | "at";
      branchKind?: "manual_fork" | "edit_rerun" | "undo" | string;
      composerInstanceId?: string;
    },
  ): Promise<void> | void;
  editMessage(
    messageOrdinal: number,
    messageId: string,
    content: string,
    options?: {
      composerInstanceId?: string;
    },
  ): Promise<void> | void;
  listRewindSnapshots(): Promise<ChatRewindSnapshotMeta[]>;
  rewindTo(
    target: number | string,
    options?: Omit<RewindSessionOptions, "session_id">,
  ): Promise<void> | void;
};

export type ChatQueueAddOnCapability = {
  /** Runtime means these rows are a projection of daemon/session-runner truth.
   * Client is the legacy local Lens queue and must never be used by plugins. */
  authority?: "runtime" | "client";
  redirectMode?: "native_steer" | "interrupt_and_send" | "none";
  revision?: number;
  sequence?: number;
  pendingMessages: PendingMessage[];
  removeQueuedMessage?(id: string): Promise<void> | void;
  /** Client queue: explicit recovery of a held (failed) row. */
  retryQueuedMessage?(id: string): Promise<void> | void;
  /** Runtime queue: discard a `discardable` failed row at its source. */
  discardQueuedMessage?(id: string): Promise<void> | void;
  sendQueuedMessages?(ids?: string[]): Promise<void> | void;
  cancelQueuedMessage?(
    id: string,
    expectedRevision?: number,
  ): Promise<void> | void;
  editQueuedMessage?(
    id: string,
    content: string,
    expectedRevision?: number,
  ): Promise<void> | void;
  reorderQueuedMessages?(
    ids: string[],
    expectedRevision?: number,
  ): Promise<void> | void;
  redirectQueuedMessage?(
    id: string,
    expectedRevision?: number,
  ): Promise<void> | void;
  /** Send every message waiting in this lane's native queue. Each row stays
   * Queued until the agent reports its matching input. */
  sendQueuedNow?(): Promise<void> | void;
  /** Why Send queued now is unavailable on this lane. */
  sendNowDisabledReason?: string;
  /** Live TUI tray + Nexus overflow summary synced from Nexus. */
  nativeQueueSummary?: {
    trayCount: number;
    trayMessageCount: number;
    trayCapacity: number;
    overflowCount: number;
    sending: boolean;
    sendNowAvailable: boolean;
    lastSendNowTrigger?: "manual" | "auto_threshold";
  };
};

export type ChatControlRequestsAddOnCapability = {
  requests: ControlRequestContract[];
  settledNotice?: ControlRequestSettledNotice | null;
};

export type ChatAuxiliariesAddOnCapability = {
  overseerStatus: OverseerRuntimeStatus | null;
};

export type ChatToolsAddOnCapability = {
  toolCalls: ToolCallChip[];
  setToolGroupOpen?(id: string, open: boolean): void;
  setToolCallOpen?(id: string, open: boolean): void;
  setToolCallRaw?(id: string, raw: boolean): void;
};

export type ChatAttachmentKind = "image" | "file";

export type ChatAttachmentsAddOnCapability = {
  kinds: readonly ChatAttachmentKind[];
  accept?: string;
};

export type ChatVoiceAddOnCapability = {
  startVoiceInput?(): Promise<void> | void;
  stopVoiceInput?(): Promise<void> | void;
};

export type ChatReasoningAddOnCapability = {
  reasoningEffort: ReasoningEffort;
  setReasoningEffort?(effort: ReasoningEffort): Promise<void> | void;
};

export type ChatComposerCommandSource = "builtin" | "project" | "user" | "plugin";
export type ChatComposerCommandPrefix = "/" | "$";

export type ChatComposerCommand = {
  name: string;
  description: string;
  icon?: "compact" | "model" | "clear";
  source?: ChatComposerCommandSource;
  sourceLabel?: string;
  /** Leading invocation sigil displayed in the menu (defaults to "/"). */
  displayPrefix?: ChatComposerCommandPrefix;
  /** Exact text inserted into the composer on selection (defaults to `/${name} `). */
  insertText?: string;
  recent?: boolean;
  argument?: string;
  inputHint?: string;
  disabledReason?: string;
  /** The owning conversation rejects attached drafts with a command-specific reason. */
  acceptsAttachments?: false;
};

/** Read-only, exact-chat display data. Canonical context and quota stay exact-runtime;
 * optional `usageVendor` lets the composer popover surface Lens's signed-in account-wide
 * allowance (explicitly labelled account-wide, never per-agent) when canonical quota has
 * no observed windows. Percentages are source-supplied display values, not inferred token budgets. */
/** Which account a session runs on, in words. */
export type ChatUsageAccount = Readonly<{
  label: string;
  /** The runtime does not say which login it uses. */
  unreported?: boolean;
  note?: string;
  warning?: string;
}>;
export type ChatTelemetryAddOnCapability = {
  context: {
    state: string;
    remainingPercent?: number;
    summary?: string;
    note?: string;
  };
  usage: {
    state: string;
    exhausted?: boolean;
    resetHint?: string;
    activeModel?: string;
    scopeLabel?: string;
    scope?: string;
    note?: string;
    observedAtMs?: number;
    windows: readonly {
      id: string;
      label: string;
      remainingPercent?: number;
      usedPercent?: number;
      resetsAt?: string;
      summary?: string;
    }[];
  };
  /** Display-only account context, subscribed only while the usage popover is open. */
  subscribeAccountLabel?: (publish: (account: ChatUsageAccount) => void) => () => void;
  /** Known vendor/harness of an exact live session for account-wide quota fallback only. */
  usageVendor?: "claude" | "codex" | "agy" | "opencode-go" | "glm";
};

export type ChatSubagentsAddOnCapability = {
  items: readonly RunningSubagentItem[];
  onOpenBriefTasks?: () => void;
};

export type ChatAddOnsContract = {
  /** Lane-owned catalog for inserting text into the shared composer. */
  commands?: {
    label?: string;
    subtitle?: string;
    emptyMessage?: string;
    items: readonly ChatComposerCommand[];
    onSelect?(command: ChatComposerCommand): void;
  };
  telemetry?: ChatTelemetryAddOnCapability;
  subagents?: ChatSubagentsAddOnCapability;
  profile: Capability<ChatProfileAddOnCapability>;
  context: Capability<ChatContextAddOnCapability>;
  scaffolds: Capability<ChatScaffoldAddOnCapability>;
  history: Capability<ChatHistoryAddOnCapability>;
  queue: Capability<ChatQueueAddOnCapability>;
  controlRequests: Capability<ChatControlRequestsAddOnCapability>;
  auxiliaries: Capability<ChatAuxiliariesAddOnCapability>;
  tools: Capability<ChatToolsAddOnCapability>;
  attachments: Capability<ChatAttachmentsAddOnCapability>;
  voice: Capability<ChatVoiceAddOnCapability>;
  reasoning: Capability<ChatReasoningAddOnCapability>;
  custom: ChatCustomAddOnContract[];
};

export type ChatCustomAddOnContract<TCapability extends object = object> = {
  id: string;
  label: string;
  capability: Capability<TCapability>;
};

export type ChatContract = {
  core: ChatCoreContract;
  addOns: ChatAddOnsContract;
};

export type SurfaceActions = {
  updateParams(params: PaneParams, options?: SurfaceUpdateOptions): void;
  focus(): void;
  close(): void;
  /** True only when the host owns an executable close delegate for this surface. */
  canClose?: boolean;
  split?(input: SurfaceOpenInput): string;
  float?(): void;
};

export type SurfaceContractRegistry = {
  get(surfaceId: string): SurfaceContract | null;
  list(): SurfaceContract[];
};

export type CompositionBusUnsubscribe = () => void;

export type CompositionBusContract = {
  publish<TPayload = unknown>(event: CompositionBusEvent<TPayload>): void;
  subscribe<TPayload = unknown>(
    type: string,
    handler: (event: CompositionBusEvent<TPayload>) => void,
  ): CompositionBusUnsubscribe;
};

export type CompositionBusEvent<TPayload = unknown> = {
  type: string;
  compositionId: string;
  sourceSurfaceId?: string;
  sessionId?: string | null;
  projectId?: string | null;
  resourceId?: string | null;
  payload: TPayload;
};

export type CompositionStorageContract = {
  get<TValue = unknown>(key: string): TValue | null;
  set<TValue = unknown>(key: string, value: TValue): void;
  delete(key: string): void;
};

export type WindowCompositionContract = {
  id: string;
  title: string;
  viewId?: string;
  layout: WorkbenchLayoutState;
  chrome: WorkbenchChromeContract;
  regions: Record<RegionId, RegionContract>;
  rails: Partial<Record<RegionId, RailContract>>;
  surfaces: SurfaceContractRegistry;
  bus: CompositionBusContract;
  storage: CompositionStorageContract;
  capabilities: CompositionCapabilities;
};

export type WindowCompositionSeed = {
  id: string;
  title: string;
  viewId?: string;
};

export type WorkbenchHostKind = "main" | "native-pane" | "smoke";

export type WorkbenchHostContract = {
  kind: WorkbenchHostKind;
  runtime: LensRuntimeContract;
  diagnostics: DiagnosticContract;
  createComposition(input: WindowCompositionSeed): WindowCompositionContract;
};

export type DiagnosticContract = {
  enabled: boolean;
  inspect?(): Record<string, unknown>;
};

export type ContainerContract = {
  kind: "tiled" | "floating" | "native";
  title: string;
  bounds?: WindowBounds;
  state?: FloatingWindowState;
  zIndex?: number;
  chrome: {
    titlebar: "none" | "tile" | "floating" | "native";
    dragRegion: boolean;
  };
  actions: ContainerActions;
};

export type ContainerActions = {
  focus(): void;
  close(): void;
  dock?(): void;
  minimize?(): void;
  maximize?(): void;
  move?(bounds: WindowBounds): void;
};

export type CommandScope =
  "app" | "window" | "composition" | "surface" | "session";

export type CommandContextContract = {
  host?: WorkbenchHostContract;
  composition?: WindowCompositionContract;
  surface?: SurfaceContract;
  capabilities: CompositionCapabilities;
};

export type CommandContract = {
  id: string;
  label: string;
  hint?: string;
  scope: CommandScope;
  shortcut?: string;
  available: Capability;
  run(context: CommandContextContract): void | Promise<void>;
};

export type NavigationEntry =
  | { kind: "session"; sessionId: string }
  | { kind: "app"; page: string }
  | { kind: "marketplace"; page: string; view: unknown }
  | {
      kind: "extension-surface";
      extensionId: string;
      extensionSurfaceId: string;
      params: PaneParams;
      title: string;
    };

export type NavigationContract = {
  entries: NavigationEntry[];
  index: number;
  canGoBack: boolean;
  canGoForward: boolean;
  record(entry: NavigationEntry): void;
  navigate(delta: -1 | 1): void;
};

export type ControlRequestResolution = {
  action: string | null;
  source: string | null;
  success: boolean;
  note: string | null;
  resolvedAt: number;
};

export type ControlRequestDiffLine = {
  kind: "add" | "del" | "ctx";
  text: string;
};

export type ControlRequestDetails = {
  previewLine?: string;
  path?: string;
  command?: string;
  diffLines?: readonly ControlRequestDiffLine[];
  formattedArgs?: string;
};

export type ControlRequestKind = "permission" | "form" | "sign-in";

export type ControlRequestFormFieldOption = {
  value: string;
  label: string;
  description?: string;
};

export type ControlRequestFormOtherField = {
  id: string;
  label: string;
  description?: string;
  /** Secret input (`_meta.isSecret`, or its base question is secret): masked and sent exactly. */
  secret?: boolean;
};

export type ControlRequestFormField = {
  id: string;
  label: string;
  type: "single" | "multi" | "bool" | "text" | "number";
  required?: boolean;
  description?: string;
  options?: readonly ControlRequestFormFieldOption[];
  otherField?: ControlRequestFormOtherField;
  /** Secret input (`_meta.isSecret`): masked, and its text is sent exactly as typed (untrimmed). */
  secret?: boolean;
  /** A `<question>_other` write-in shown on its own (its question has no choices). */
  writeIn?: boolean;
};

export type ControlRequestFormPrompt = {
  fields: readonly ControlRequestFormField[];
  initialValues?: Readonly<Record<string, unknown>>;
  /** Explicit prompt layout: question set ("questions", paged one per page) vs ordinary multi-field form ("form"). */
  layout?: "questions" | "form";
};

export type ControlRequestSettledNotice = {
  key: string;
  state: "lens" | "tui" | "expired" | "unknown" | "neutral";
  summary: string;
  detail?: string;
  settledAtMs: number;
};

export type ControlRequestContract = {
  id: string;
  key: string;
  purpose: string;
  targetId: string | null;
  sessionId: string | null;
  audience: "user" | "model" | string;
  instructions: string;
  allowedActions: string[];
  metadata: Record<string, unknown>;
  placement: "dock" | "overlay" | "modal";
  resolution: ControlRequestResolution | null;
  answering?: boolean;
  presentation?: {
    kind?: ControlRequestKind;
    kicker: string;
    title: string;
    detail?: string;
    actionLabels: Record<string, string>;
    actionTones?: Record<string, "primary" | "default" | "danger">;
    actionShortcuts?: Record<string, string>;
    deadlineAtMs?: number;
    deadlineMs?: number;
    details?: ControlRequestDetails;
    formPrompt?: ControlRequestFormPrompt;
    signInUrl?: string;
  };
  respond(action: string, payload?: Record<string, unknown>): Promise<unknown>;
};

export type DockEntryContract = {
  id: string;
  priority: number;
  label?: string;
  dismissed: boolean;
  open?(): void;
  dismiss(): void;
};

export type DockContract = {
  id: string;
  scope: "composer" | "window" | "region" | "surface";
  entries: DockEntryContract[];
};

export type WorkbenchCompositionMode = "takeover" | "augment";

export type WorkbenchViewComposition = {
  id: string;
  title: string;
  /** Whether this view composition takes over the entire workbench ("takeover",
   * the default) or augments it by overlaying only the regions it declares
   * ("augment"). */
  mode: WorkbenchCompositionMode;
  regions: Partial<Record<RegionId, RegionCompositionSeed>>;
  rails: Partial<Record<RegionId, RailCompositionSeed>>;
  surfaces: SurfaceSeed[];
  focusSurfaceId?: string | null;
  header?: HeaderPolicySeed;
  /** How the user exits this view composition. Required on every composition:
   * takeover views read it on exit; augment views return early and never read it,
   * but it stays required so no composition can be declared without an exit. */
  exit: RegionExit;
};

export type RegionCompositionSeed = {
  id: RegionId;
  mode?: "open" | "closed" | "collapsed";
  /** Seed-time tenancy policy, including the default tenant that fills the
   * region when empty. Omitted means the composition keeps existing tenancy. */
  tenancy?: RegionTenancySeed;
};

export type RegionTenancySeed = {
  activeSurfaceId?: string | null;
  claimedBy?: RegionClaimSeed | null;
  defaultTenant?: RegionDefaultTenantContract;
  /** The base tenant this region returns to when the exclusive claim is lifted.
   * Companion to the `restore-base` exit kind; required in the final gate
   * (Task 5); additive/optional in Task 1. */
  base?: SurfaceOpenInput;
};

export type RegionClaimSeed = {
  regionClaim: Extract<SurfaceRegionClaim, "exclusive">;
  surfaceId: string;
  companionOf?: SurfaceCompanionOwner;
  extensionId?: string;
  extensionSurfaceId?: string;
  sessionId?: string;
  /** How the user leaves this exclusive region claim. Required: every exclusive
   * region claim must declare an exit so the region is never a trap. */
  exit: RegionExit;
};

export type RailCompositionSeed = {
  id: RegionId;
  label: string;
  composition: RailCompositionMode;
};

export type SurfaceSeed = {
  surfaceId: string;
  contributionId?: string;
  kind: SurfaceKind;
  title: string;
  regionAffinity: RegionId;
  params?: PaneParams;
  extensionId?: string;
  extensionSurfaceId?: string;
  sessionId?: string;
  associations?: SurfaceAssociation[];
  /** Seed-time tenancy so a composition can express claim/companion before
   * the surface mounts — what Coding Mode (companion panels) and Action Board
   * (exclusive detail) need to round-trip through a view seed. */
  closePolicy?: SurfaceClosePolicy;
  regionClaim?: SurfaceRegionClaim;
  companionOf?: SurfaceCompanionOwner;
  /** How the user exits this surface when it exclusively claims a region.
   * Required in the final gate (Task 5); additive/optional here. */
  exit?: RegionExit;
  /** Threaded from the contribution at seed time. The frame uses this to apply
   * the header-offset inset. Absent for non-main surfaces. */
  headerInset?: "offset" | "under";
};

export type HeaderPolicySeed = {
  title?: string;
  mode?: WorkbenchHeaderMode;
};

export type ExtensionRenderContractProps<TContract> = {
  contract: TContract;
};

export type ExtensionSurfaceContractProps =
  ExtensionRenderContractProps<SurfaceContract>;

export type ExtensionRailContractProps =
  ExtensionRenderContractProps<RailContract>;

export type ContractualSlotChrome = SlotChrome | "contract";
