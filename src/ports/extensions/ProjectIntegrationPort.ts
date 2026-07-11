import type { ComponentType } from "react";
import type {
  PersistedActionItem,
  ProjectRuntimeLink,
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

export type ProjectIntegrationRenderProps = {
  mode: "summary" | "expanded";
  projectId: string;
  runtimeLinks: readonly ProjectIntegrationRuntimeLink[];
  selectedId: string | null;
  onSelect(id: string): void;
};

export type ProjectIntegrationOpenTarget = {
  extensionId: string;
  surfaceId: string;
  params: Record<string, string>;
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
  Render: ComponentType<ProjectIntegrationRenderProps>;
  open(input: {
    projectId: string;
    selectedId: string | null;
  }): ProjectIntegrationOpenTarget;
  sessionProvenance?(sessionIds: readonly string[]): ReadonlySet<string>;
};

export type ProjectIntegrationBinding = Omit<
  ProjectIntegrationContribution,
  "id" | "contract" | "version" | "title" | "goToLabel"
>;

export type ProjectIntegrationRegistry =
  ExtensionCapabilityRegistry<ProjectIntegrationContribution>;
