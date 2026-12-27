import type { ComponentType, ReactNode } from "react";
import type { NexusSubagent } from "@/runtime/nexus/contract/types";
import type {
  ActionDecision,
  ActionTrack,
  ActionDecisionsListResult,
  PersistedActionItem,
  ProjectRuntimeLink,
  ProjectRuntimeLinkMetadataValue,
} from "@/runtime/types/projects";
import type { ChatPaneBinding } from "@/ui/workbench/protocol/chatPaneBinding";
import type { ExtensionCapabilityRegistry } from "./ExtensionPort";

export type ProjectIntegrationId = "action-board" | "nexus" | "changes";

export type ProjectIntegrationContractId =
  | "lens.project-action-board"
  | "lens.project-nexus"
  | "lens.project-changes";

export type ProjectIntegrationRuntimeLink = Readonly<ProjectRuntimeLink>;

/**
 * Freshness of an action items source. `stale`: the last backend read failed
 * (or its result could not be cached), so the snapshot holds the last items
 * loaded; `error` says why. See docs/contracts/action-board-cache-events.md.
 */
export type ProjectActionItemsReadStatus =
  | { state: "current" }
  | { state: "stale"; error: string };

/** Host-only evidence of the exact rows read on one installed runtime visit. */
export type ProjectActionItemsReadWitness = Readonly<{
  visit: number;
  items: readonly PersistedActionItem[];
}>;

export type ProjectActionItemsSource = {
  getSnapshot(): readonly PersistedActionItem[];
  subscribe(listener: () => void): () => void;
  refresh(): Promise<readonly PersistedActionItem[]>;
  /**
   * Optional, read-only. `subscribe` listeners are called when it changes.
   * Absent, or `undefined`, means unknown (for example no active provider);
   * it is never read as `current`.
   */
  readStatus?(): ProjectActionItemsReadStatus | undefined;
  /**
   * When true, the backend pushes the authoritative cross-project badge count
   * (`projects.needs_badge_count` + `needs_badge.changed`), so the Projects rail
   * badge never mounts per-project readers when Projects Home is closed.
   */
  readonly pushedNeedsBadge?: boolean;
};

/** Scope of the dashboard's "Needs you" panel. `all`: every open decision, with or without a project. */
export type ProjectDecisionsScope =
  | Readonly<{ kind: "all" }>
  | Readonly<{ kind: "project"; projectId: string }>;

/**
 * Ownership token AND the only read capability (C35 "Decisions source").
 * The HOST builds it per capture: the runtime-bound reader from the host
 * door, the scope, the page size and the provider contribution it was built
 * for. Object identity is the generation. A new runtime binding, scope or
 * registry capture gets a new object, never matched by value, so project
 * 1 -> 2 -> 1 never revives 1. `readFirstPage` reads the FIRST page of OPEN
 * decisions in `scope` with `limit` rows. It takes no argument, so a
 * provider cannot widen the scope, the state or the page.
 */
export type ProjectDecisionsOwner = Readonly<{
  scope: ProjectDecisionsScope;
  /** Host constant; C43 allows 1..100. */
  limit: number;
  readFirstPage(): Promise<ActionDecisionsListResult>;
  /** Projects Center follows the store-issued cursors in this same scope. */
  readNextPage?(cursor: string): Promise<ActionDecisionsListResult>;
}>;

export type ProjectDecisionsSnapshot =
  | Readonly<{ owner: ProjectDecisionsOwner; state: "loading" }>
  /** No read has succeeded for this owner. The count is UNKNOWN. */
  | Readonly<{ owner: ProjectDecisionsOwner; state: "failed"; error: string }>
  | Readonly<{
      owner: ProjectDecisionsOwner;
      /** `stale`: the latest re-read failed. These are the last rows and total read. */
      state: "current" | "stale";
      /** The first page as the backend returned it: `D-<n>` ascending, at most `owner.limit` rows, all `open`. */
      decisions: readonly ActionDecision[];
      /** `counts.open` of the SAME response: the backend's true total for the scope. */
      openTotal: number;
      /** Epoch ms of the read that produced `decisions` and `openTotal`. */
      readAt: number;
      /** Present only when `state` is `stale`: the backend's words. */
      error?: string;
    }>;

/**
 * Open decisions for the Projects dashboard (C43 data, C38 listener).
 * Read-only. Host-only: not part of ProjectIntegrationBinding.
 */
export type ProjectDecisionsSource = {
  /**
   * Retains the store's one change listener. Reads `owner` now and on every
   * change while subscribed. The returned unsubscribe is idempotent.
   */
  subscribe(owner: ProjectDecisionsOwner, listener: () => void): () => void;
  /** `null` when `owner` is not subscribed. Never another owner's data. */
  getSnapshot(owner: ProjectDecisionsOwner): ProjectDecisionsSnapshot | null;
  /** One more coalesced read for a subscribed owner (Retry). The outcome arrives through `subscribe`. */
  refresh(owner: ProjectDecisionsOwner): void;
};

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

/**
 * - `kind_not_declared`: the kind is not in the integration's manifest
 *   `runtimeLinks.write` list. Nothing was sent.
 * - `invalid`: the request failed host or storage validation. Not committed.
 * - `owner_conflict`: the identity is linked by another owner or unstamped.
 *   Not committed.
 * - `not_found`: remove matched no link of this project and owner.
 * - `retired`: the project visit or plugin activation the actions were
 *   captured for is no longer current. `committed` is true only when storage
 *   returned a receipt before retirement was observed.
 * - `unavailable`: the host could not send the request. Not committed.
 * - `unknown`: the outcome is unknown (timeout, transport loss). Do not
 *   assume either way and do not retry blindly.
 */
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

/** Declared write capability; derived by the host from the manifest only. */
export type ProjectRuntimeLinkWriteCapability = Readonly<{
  kinds: readonly string[];
}>;

/**
 * One linked target as a Fleet member, projected by its provider. `online`
 * means connected or present, NOT working: core never counts it as running.
 * `offline` needs provider evidence; anything the provider cannot establish
 * is `unavailable`. Core renders the state as given and never matches by name.
 */
export type ProjectFleetLinkState = "online" | "offline" | "unavailable" | "unresolved";

/** Optional execution activity reported by a live provider for a linked agent. */
export type ProjectFleetLinkActivity = "working" | "waiting" | "idle";

/**
 * A bounded presentation mark (C36 Amendment 1 / C35): a host-drawn brand mark
 * that REPLACES the plain text it accompanies (header `subtitleMark`, Fleet
 * `detailMark`). `id` (≤ 64 code points, no control characters; longer is
 * malformed) must be an exact id of the host's closed registry of shipped
 * provider marks; a bounded id outside it falls back to the plain text.
 * `label` (≤ 80 code points) is the accessible name, `tooltip` (≤ 40) the
 * visible hover text. `emphasis` is presentation only (default "normal"). No URL, path,
 * component, handler or markup can be expressed.
 */
export type PresentationMark = Readonly<{
  id: string;
  label: string;
  tooltip: string;
  emphasis?: "normal" | "muted";
}>;

/**
 * The member's avatar as its provider draws it: an identicon seed, or a
 * base64 PNG/JPEG/WebP data URL with the seed as its fallback.
 */
export type ProjectFleetAvatar = Readonly<
  | { kind: "identicon"; seed: string }
  | { kind: "image"; seed: string; dataUrl: string }
>;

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
  /** Optional live work state ("working", "waiting", or "idle"). */
  activity?: ProjectFleetLinkActivity;
  /** Provider-reported work description of this exact online member. */
  currentWork?: string;
  detail?: string;
  /** Replaces `detail` with a host-drawn mark; `detail` stays the fallback text. */
  detailMark?: PresentationMark;
  /** Live compaction state when the exact bound target is compacting. */
  compacting?: ProjectFleetCompaction;
  /** Optional Lens metadata job role id or label. */
  jobRole?: string | null;
  /** The member's avatar, when the provider has one. */
  avatar?: ProjectFleetAvatar;
}>;

/**
 * Read-only Fleet projection over the project's runtime links. The HOST
 * passes in the captured project's current links of the declared Fleet kinds
 * on every read, so the provider projects them over its existing store and
 * keeps no per-project state, poller or cache. The host admits only rows
 * whose `linkId` is one of the links it passed.
 *
 * `getSnapshot` may return a new array on each call; the host re-reads it
 * after `subscribe` notifies. `null` means the provider cannot project right
 * now (for example not activated); the host then lists the links from their
 * stored labels as unavailable.
 */
export type ProjectFleetSource = {
  getSnapshot(
    links: readonly ProjectIntegrationRuntimeLink[],
  ): readonly ProjectFleetLinkRow[] | null;
  subscribe(listener: () => void): () => void;
  refresh(
    links: readonly ProjectIntegrationRuntimeLink[],
  ): Promise<readonly ProjectFleetLinkRow[] | null>;
  /**
   * Optional (C35 "Agent working directories", C44 repo branches): the
   * working directory the provider REPORTS for each linked target's current
   * session, read once per call on demand (the project page's branch list
   * when it is opened or refreshed). Same links as `refresh`; the host admits
   * only rows whose `linkId` is one of them, with an absolute path. No
   * poller and no cache. `null`: the provider cannot say now.
   */
  workdirs?(
    links: readonly ProjectIntegrationRuntimeLink[],
  ): Promise<readonly ProjectAgentWorkdir[] | null>;
};

/**
 * A linked target's reported working directory. Evidence of where its
 * current session was started, not proof that it is still working there.
 */
export type ProjectAgentWorkdir = Readonly<{
  linkId: string;
  path: string;
}>;

/**
 * Which runtime link kinds are Fleet members and how to label them, e.g.
 * `{kinds: ["my-agent"], label: "Linked agent"}`. For a manifest plugin
 * the host takes it from the validated manifest (`fleet`), never from the
 * binding, so linked entries can be listed while the provider is not ready.
 */
export type ProjectFleetDeclaration = Readonly<{
  kinds: readonly string[];
  label: string;
}>;

/**
 * One comment delivery (C40) to one linked agent: `link` is one of the
 * captured project's current runtime links of the integration's declared
 * Fleet kinds; `message` is the exact plain text the comments backend
 * composed (C39); `idempotencyKey` is stable per admitted recipient, so a
 * retry never sends twice. Frozen plain data.
 */
export type ProjectCommentDeliveryInput = Readonly<{
  voiceContext?: import("@/ports/chat/ChatPort").ChatInput["voiceContext"];
  link: ProjectIntegrationRuntimeLink;
  message: string;
  idempotencyKey: string;
}>;

/**
 * - `accepted`: the provider's bus acknowledged it; `messageId` is the receipt.
 * - `refused`: nothing was sent; `reason` says why, in plain words.
 * - `unknown`: it may have been sent; a retry with the same key is safe.
 * The host reads the provider's answer once into this frozen shape; anything
 * else (a throw, a rejection, no message id) is `unknown`.
 */
export type ProjectCommentDeliveryResult =
  | Readonly<{ status: "accepted"; messageId: string }>
  | Readonly<{ status: "refused" | "unknown"; reason: string }>;

/** A provider's operator send to the agents it links (comment deliveries). */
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
    /** Optional stored display name for live local relaunch resolution on the same Gateway. */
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
  /** Full connected roster (agents and humans) for comment recipient and @mention pickers. */
  roster?: ProjectFileOwnerDeliverySource;
};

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

/**
 * Props of a provider's full view of ONE project, mounted by the project
 * page in its own tab (C35 "Project view"). The view is locked to
 * `projectId`; `projectName` is display only. `openItemId`: an item to show
 * when the tab opens (the Overview panel's selection), or none.
 */
export type ProjectIntegrationProjectViewProps = {
  projectId: string;
  projectName: string;
  projectIcon?: string | null;
  projectColor?: string | null;
  openItemId?: string | null;
  /** A comment thread on the requested ticket to reveal in its rail tab. */
  openThreadId?: string;
};

/**
 * Props of a provider's controls in its Overview panel's header (C35
 * "Panel views"), drawn by the host between the panel's title (or expand
 * control) and Go to. `mode` is the panel's current form.
 */
export type ProjectIntegrationHeaderControlsProps = {
  projectId: string;
  projectName?: string;
  mode: "summary" | "expanded";
  /**
   * Host-only hint, present when the project page has the provider's own
   * tab (its `ProjectView`): selects that tab, as Go to does, with no
   * selection. The provider sets up its own view state first.
   */
  openProjectView?(): void;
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
   * Side target (C35 side-chat unit): the chat binding of the provider's OWN
   * declared right-slot surface. The host copies it as bounded plain data
   * (at most 2 KiB UTF-8 serialized), checks its resolver is registered by
   * the provider's current activation, opens the surface in the right panel
   * itself and acknowledges. Never allowed on a main target.
   */
  chatBinding?: ChatPaneBinding;
};

/**
 * The host's acknowledgement of a side open: the right panel now shows the
 * target as its active tab, either newly opened or an existing tab of the
 * same binding refocused. Only the host creates it.
 */
export type ProjectIntegrationSideOpenAck = Readonly<{
  status: "opened" | "refocused";
  surfaceId: string;
}>;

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

export type ProjectIntegrationActivationSnapshot =
  | { status: "idle" | "loading" | "ready" }
  | { status: "error"; message: string };

export type ProjectIntegrationActivation = {
  getSnapshot(): ProjectIntegrationActivationSnapshot;
  subscribe(listener: () => void): () => void;
  activate(): void;
  retry(): void;
};

export type ProjectOperatorIdentity = Readonly<{
  name: string;
  readonly source?: string | null;
}>;

export type ProjectOperatorSource = {
  getSnapshot(): ProjectOperatorIdentity | null;
  subscribe(listener: () => void): () => void;
};

/**
 * Read-only badge count for a manifest-declared `projectTab` on one project.
 * Returns a non-negative integer when known, or `null` when unavailable.
 */
export type ProjectTabBadgeSource = {
  getCount(projectId: string): number | null;
  subscribe(projectId: string, listener: () => void): () => void;
};

export type ProjectIntegrationContribution = {
  id: ProjectIntegrationId;
  contract: ProjectIntegrationContractId;
  version: number;
  title: string;
  goToLabel: string;
  /**
   * The link's visible words where they should be short (the Action Board:
   * "Open board"); `goToLabel` stays its accessible name and hover text.
   * Absent: `goToLabel` is shown.
   */
  goToShortLabel?: string;
  activation?: ProjectIntegrationActivation;
  actionItems?: ProjectActionItemsSource;
  /** Bundled read-only projection of the Action Board track cache for Projects. */
  TrackData?: ComponentType<{
    children(data: { tracks: readonly ActionTrack[]; status: ProjectActionItemsReadStatus | { state: "unavailable" } }): ReactNode;
  }>;
  /** Bundled host-only review of an already displayed project ticket. */
  ticketReview?: {
    Description: ComponentType<{ text: string }>;
    /** For consumers that must not turn display-only cached rows into write targets. */
    authoritativeItems?: {
      getSnapshot(): ProjectActionItemsReadWitness | null;
      subscribe(listener: () => void): () => void;
    };
    save(
      id: string, patch: Partial<Pick<PersistedActionItem, "status" | "assignee" | "scheduledStart" | "scheduledEnd" | "metadata">>,
      options: {
        expectedProjectId: string;
        expectedUpdatedAt: number;
        updateNote?: string;
        deferDiscussionCloseMs?: number;
        requirePendingDiscussionClose?: boolean;
      },
      visit: number,
    ): Promise<PersistedActionItem>;
  };
  /** Host-only. A shared right-panel surface for one local task discussion. */
  taskDiscussionSurfaceId?: string;
  /** Host-only; only the bundled Action Board supplies it. */
  decisions?: ProjectDecisionsSource;
  /**
   * Host-only: the provider's full view of one project for the project
   * page's tab, with its own per-instance state. Only the bundled Action
   * Board supplies it; with it, the page's "Go to" selects that tab.
   */
  ProjectView?: ComponentType<ProjectIntegrationProjectViewProps>;
  /**
   * Host-only: the provider's controls in its Overview panel's header (the
   * Action Board's view switch). Only the bundled Action Board supplies it.
   */
  HeaderControls?: ComponentType<ProjectIntegrationHeaderControlsProps>;
  /**
   * Host-owned, from the manifest only: when present, the project page adds
   * one tab with this label after its built-in tabs, rendering this
   * integration's own `Render` in `mode="expanded"` under host readiness
   * and failure isolation. A binding can never add or widen it.
   */
  projectTab?: Readonly<{ label: string }>;
  /**
   * Host-adapted badge count for a manifest-declared `projectTab`. Present
   * only when the manifest declares `projectTab`.
   */
  readonly projectTabBadge?: ProjectTabBadgeSource;
  /** Set by the host from the manifest; absent means read-only. */
  runtimeLinkWrite?: ProjectRuntimeLinkWriteCapability;
  /** Fleet link kinds and label; from the manifest for manifest plugins. */
  fleetDeclaration?: ProjectFleetDeclaration;
  /** Host-only names for page views of the declared Fleet snapshot. */
  readonly pageComponents?: readonly Readonly<{ id: string; version: 1; source: "fleet" }>[];
  /** Host-owned eligibility and currency check for an explicit project manager choice. */
  projectManagerDeclaration?: Readonly<{
    kinds: readonly string[];
    capture(): (() => boolean) | null;
  }>;
  /** Provider's Fleet projection for the declared kinds. */
  fleet?: ProjectFleetSource;
  /** Signed-in human operator identity reported by the provider. */
  readonly operator?: ProjectOperatorSource;
  /**
   * Comment delivery to the declared Fleet kinds (C35, C40). On a
   * contribution it is host-adapted: present only with a manifest Fleet
   * declaration, fenced by kind, request and activation, answers read once.
   */
  commentDelivery?: ProjectCommentDeliverySource;
  Render: ComponentType<ProjectIntegrationRenderProps>;
  /**
   * The host's open seat. A target (no `status`) is a main target: the
   * caller turns it into canonical navigation. An acknowledgement means the
   * host itself opened or refocused a side target: the caller navigates
   * nothing and is done. `null` means the host refused the provider's
   * output and has already reported that failure: the caller opens and
   * records nothing, and reports nothing more.
   */
  open(
    input: ProjectIntegrationOpenInput,
  ): ProjectIntegrationOpenTarget | ProjectIntegrationSideOpenAck | null;
  sessionProvenance?(sessionIds: readonly string[]): ReadonlySet<string>;
};

export type ProjectIntegrationBinding = Omit<
  ProjectIntegrationContribution,
  | "id"
  | "contract"
  | "version"
  | "title"
  | "goToLabel"
  | "goToShortLabel"
  | "TrackData"
  | "runtimeLinkWrite"
  | "fleetDeclaration"
  | "pageComponents"
  | "projectManagerDeclaration"
  | "decisions"
  | "taskDiscussionSurfaceId"
  | "ticketReview"
  | "ProjectView"
  | "HeaderControls"
  | "projectTab"
  | "open"
> & {
  /** The provider's own open always returns a target; only the host refuses. */
  open(input: ProjectIntegrationOpenInput): ProjectIntegrationOpenTarget;
};

export type ProjectIntegrationRegistry =
  ExtensionCapabilityRegistry<ProjectIntegrationContribution>;
