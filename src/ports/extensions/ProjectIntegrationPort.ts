import type { ComponentType } from "react";
import type { ExtensionCapabilityRegistry } from "./ExtensionPort";

export type ProjectIntegrationId = "action-board" | "nexus";

export type ProjectIntegrationContractId =
  | "lens.project-action-board"
  | "lens.project-nexus";

export type ProjectIntegrationRenderProps = {
  mode: "summary" | "expanded";
  projectId: string;
  selectedId: string | null;
  onSelect(id: string): void;
};

export type ProjectIntegrationContribution = {
  id: ProjectIntegrationId;
  contract: ProjectIntegrationContractId;
  version: 1;
  title: string;
  goToLabel: string;
  Render: ComponentType<ProjectIntegrationRenderProps>;
  open(input: { projectId: string; selectedId: string | null }): void;
  sessionProvenance?(sessionIds: readonly string[]): ReadonlySet<string>;
};

export type ProjectIntegrationBinding = Omit<
  ProjectIntegrationContribution,
  "id" | "contract" | "version" | "title" | "goToLabel"
>;

export type ProjectIntegrationRegistry =
  ExtensionCapabilityRegistry<ProjectIntegrationContribution>;
