export {
  extensionPaneId,
  getExtensionSurface,
  listExtensionRailContributions,
  listBundledExtensions,
  listExtensionSurfaces,
  renderExtensionSurfacePane,
  useOpenExtensionSurface,
  type BundledExtension,
} from "./extensionStore";
export {
  createExtensionPorts,
  getRegisteredExtension,
  getRegisteredExtensionSurface,
  listRegisteredExtensionRailContributions,
  listRegisteredExtensions,
  listRegisteredExtensionSurfaces,
  registerBundledExtension,
} from "./extensionHost";
export {
  getActiveProfile,
  getMessages,
  hasBackendBridge,
  listProjects,
  onTurnComplete,
  saveAgent,
  saveProfileBundle,
  sendMessage,
  startAgentTestRun,
} from "./extensionRuntime";
export type {
  ProjectMeta,
  RestoredMessage,
  TurnCompletePayload,
} from "./extensionRuntime";
export type {
  ExtensionAssistantMessage,
  ExtensionRailContribution,
  ExtensionRailProject,
  ExtensionRailRegistry,
  ExtensionRailRenderProps,
  ExtensionHost,
  ExtensionHeaderControlsProps,
  ExtensionInstaller,
  ExtensionMeta,
  ExtensionPorts,
  ExtensionSource,
  ExtensionStatus,
  ExtensionSurfaceContribution,
  ExtensionSurfaceRenderProps,
  ExtensionSurfaceRegistry,
  RegisteredExtension,
} from "@/ports";
