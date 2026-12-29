import type {
  LensRuntimeCapabilities,
  LensRuntimeContract,
  LensRuntimeInfo,
} from "../LensRuntimeContract";

const noopUnsubscribe = () => {};

const testCapabilities: LensRuntimeCapabilities = {
  supportsBackendBridge: false,
  supportsAgentExecution: false,
  supportsSessionPersistence: false,
  supportsScaffoldInvocation: false,
  supportsShellScaffold: false,
  supportsWorkspaceFiles: false,
  supportsExternalEditor: false,
  supportsFloatingWindows: true,
  supportsNativeWindowControls: false,
  supportsFolderPicker: false,
  supportsDisplayShapeIndex: false,
  supportsMcpServer: false,
  supportsRuntimeLogs: false,
};

const testInfo: LensRuntimeInfo = {
  kind: "test",
  appVersion: "0.1.0",
};

export function createTestRuntime(
  overrides: Partial<LensRuntimeContract> = {},
): LensRuntimeContract {
  const runtime: LensRuntimeContract = {
    info: testInfo,
    capabilities: testCapabilities,
    agents: unsupportedDomain("agents"),
    chat: unsupportedDomain("chat"),
    sessions: unsupportedDomain("sessions"),
    projects: unsupportedDomain("projects"),
    actionItems: unsupportedDomain("actionItems"),
    comments: unsupportedDomain("comments"),
    themes: unsupportedDomain("themes"),
    profiles: unsupportedDomain("profiles"),
    providers: unsupportedDomain("providers"),
    scaffolds: unsupportedDomain("scaffolds"),
    workspace: unsupportedDomain("workspace"),
    display: unsupportedDomain("display"),
    logs: unsupportedDomain("logs"),
    windows: {
      pickFolderPath: async () => undefined,
      pickFilePath: async () => undefined,
      pickImageFilePath: async () => undefined,
      getPathForFile: () => null,
      writeImageAttachment: async () => undefined,
      writeFileAttachment: async () => undefined,
      runNativeWindowCommand: async () => {},
    },
    artifacts: {
      registerArtifactRoot: async () => {
        throw new Error(
          "Test Lens runtime does not implement artifacts.registerArtifactRoot.",
        );
      },
      artifactUrlForPath: async () => {
        throw new Error(
          "Test Lens runtime does not implement artifacts.artifactUrlForPath.",
        );
      },
      listArtifactRoots: async () => [],
      registerLocalhost: async () => {
        throw new Error(
          "Test Lens runtime does not implement artifacts.registerLocalhost.",
        );
      },
      unregisterLocalhost: async () => {},
      listLocalhost: async () => [],
    },
    plugins: unsupportedDomain("plugins"),
    events: {
      subscribe: async () => noopUnsubscribe,
      onToken: async () => noopUnsubscribe,
      onToolEvent: async () => noopUnsubscribe,
      onOverseerEvent: async () => noopUnsubscribe,
      onSessionUiRowUpsert: async () => noopUnsubscribe,
      onDisplayShapeUpdated: async () => noopUnsubscribe,
      onSnapshot: async () => noopUnsubscribe,
      onTurnComplete: async () => noopUnsubscribe,
      listen: async () => noopUnsubscribe,
    },
  };

  return {
    ...runtime,
    ...overrides,
    info: { ...runtime.info, ...overrides.info },
    capabilities: { ...runtime.capabilities, ...overrides.capabilities },
  };
}

/** A runtime without these says so by not having them. */
const OPTIONAL = new Set(["subscribeSubject", "subscribeChanges", "subscribeCapabilities", "lookup"]);

function unsupportedDomain<T extends object>(domain: string): T {
  return new Proxy(
    {},
    {
      get(_target, property) {
        if (typeof property !== "string" || OPTIONAL.has(property)) return undefined;
        return async () => {
          throw new Error(
            `Test Lens runtime does not implement ${domain}.${property}.`,
          );
        };
      },
    },
  ) as T;
}
