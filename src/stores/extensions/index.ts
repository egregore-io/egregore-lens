export {
  extensionPaneId,
  getExtensionSurface,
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
  listRegisteredExtensions,
  listRegisteredExtensionSurfaces,
  registerBundledExtension,
} from "./extensionHost";
export type {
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
} from "@/ports/ExtensionPort";
