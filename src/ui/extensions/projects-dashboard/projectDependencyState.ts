import type {
  ProjectIntegrationContribution,
  ProjectIntegrationId,
  RegisteredExtension,
} from "@/ports";

export type OwnedProjectIntegration = {
  extension: RegisteredExtension;
  integration: ProjectIntegrationContribution;
};

export type ProjectDependencyLifecycleState =
  | { status: "disabled"; enable?: () => void }
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready" }
  | { status: "error"; message: string; retry: () => void };

export type ProjectDependencyState =
  | { status: "missing"; pluginId: string; install?: () => void }
  | { status: "disabled"; pluginId: string; enable?: () => void }
  | { status: "activating"; pluginId: string }
  | {
      status: "incompatible";
      pluginId: string;
      expected: string;
      actual: string;
      update?: () => void;
    }
  | { status: "error"; pluginId: string; message: string; retry: () => void }
  | {
      status: "ready";
      pluginId: string;
      version: string;
      contract: ProjectIntegrationContribution;
    };

const OFFICIAL = {
  "action-board": {
    pluginId: "lens.action-board",
    contract: "lens.project-action-board",
    version: 1,
  },
  nexus: {
    pluginId: "lens.nexus",
    contract: "lens.project-nexus",
    version: 1,
  },
  video: {
    pluginId: "lens.video",
    contract: "lens.project-video",
    version: 1,
  },
} as const;

/** Every official project integration slot, in a stable order. */
export const OFFICIAL_PROJECT_INTEGRATION_IDS = Object.freeze(
  Object.keys(OFFICIAL) as ProjectIntegrationId[],
);

export function officialProjectIntegration(
  registered: readonly OwnedProjectIntegration[],
  id: ProjectIntegrationId,
): OwnedProjectIntegration | undefined {
  const expected = OFFICIAL[id];
  return registered.find(
    ({ extension, integration }) =>
      extension.id === expected.pluginId && integration.id === id,
  );
}

export function officialProjectPluginId(id: ProjectIntegrationId): string {
  return OFFICIAL[id].pluginId;
}

export function resolveProjectDependency(
  registered: readonly OwnedProjectIntegration[],
  id: ProjectIntegrationId,
  lifecycle: ProjectDependencyLifecycleState = { status: "ready" },
): ProjectDependencyState {
  const expected = OFFICIAL[id];
  const owned = officialProjectIntegration(registered, id);

  if (!owned) {
    if (lifecycle.status === "disabled") {
      return {
        status: "disabled",
        pluginId: expected.pluginId,
        ...(lifecycle.enable ? { enable: lifecycle.enable } : {}),
      };
    }
    return { status: "missing", pluginId: expected.pluginId };
  }

  if (
    owned.integration.contract !== expected.contract ||
    owned.integration.version !== expected.version
  ) {
    return {
      status: "incompatible",
      pluginId: expected.pluginId,
      expected: `${expected.contract}@${expected.version}`,
      actual: `${owned.integration.contract}@${owned.integration.version}`,
    };
  }

  if (lifecycle.status === "disabled") {
    return {
      status: "disabled",
      pluginId: expected.pluginId,
      ...(lifecycle.enable ? { enable: lifecycle.enable } : {}),
    };
  }
  if (lifecycle.status === "idle" || lifecycle.status === "loading") {
    return { status: "activating", pluginId: expected.pluginId };
  }
  if (lifecycle.status === "error") {
    return {
      status: "error",
      pluginId: expected.pluginId,
      message: lifecycle.message,
      retry: lifecycle.retry,
    };
  }

  return {
    status: "ready",
    pluginId: expected.pluginId,
    version: String(owned.integration.version),
    contract: owned.integration,
  };
}
