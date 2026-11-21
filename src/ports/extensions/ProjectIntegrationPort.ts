import type { ComponentType } from "react";
import type {
  PersistedActionItem,
  ProjectRuntimeLink,
  ProjectRuntimeLinkMetadataValue,
} from "@/runtime/types/projects";
import type { ExtensionCapabilityRegistry } from "./ExtensionPort";

export type ProjectIntegrationId = "action-board" | "nexus";

export type ProjectIntegrationContractId =
  | "lens.project-action-board"
  | "lens.project-nexus";

export type ProjectIntegrationRuntimeLink = Readonly<ProjectRuntimeLink>;

export type ProjectActionItemsSource = {
  getSnapshot(): readonly PersistedActionItem[];
  subscribe(listener: () => void): () => void;
  refresh(): Promise<readonly PersistedActionItem[]>;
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

export type ProjectIntegrationRenderProps = {
  mode: "summary" | "expanded";
  projectId: string;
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

export type ProjectIntegrationActivationSnapshot =
  | { status: "idle" | "loading" | "ready" }
  | { status: "error"; message: string };

export type ProjectIntegrationActivation = {
  getSnapshot(): ProjectIntegrationActivationSnapshot;
  subscribe(listener: () => void): () => void;
  activate(): void;
  retry(): void;
};

export type ProjectIntegrationContribution = {
  id: ProjectIntegrationId;
  contract: ProjectIntegrationContractId;
  version: number;
  title: string;
  goToLabel: string;
  activation?: ProjectIntegrationActivation;
  actionItems?: ProjectActionItemsSource;
  /** Set by the host from the manifest; absent means read-only. */
  runtimeLinkWrite?: ProjectRuntimeLinkWriteCapability;
  Render: ComponentType<ProjectIntegrationRenderProps>;
  open(input: ProjectIntegrationOpenInput): ProjectIntegrationOpenTarget;
  sessionProvenance?(sessionIds: readonly string[]): ReadonlySet<string>;
};

export type ProjectIntegrationBinding = Omit<
  ProjectIntegrationContribution,
  "id" | "contract" | "version" | "title" | "goToLabel" | "runtimeLinkWrite"
>;

export type ProjectIntegrationRegistry =
  ExtensionCapabilityRegistry<ProjectIntegrationContribution>;
