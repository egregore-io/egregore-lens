/**
 * Plugin manifest public surface.
 *
 * The authoritative contract is language-neutral and lives in
 * `src/plugin/schema/`. This file intentionally remains as a stable wrapper for
 * existing imports from `@lens/plugin` and internal plugin code.
 */
export type {
  ActivationEvent,
  PluginAgentToolContribution,
  PluginAgentToolEffect,
  PluginBackendDeclaration,
  PluginChrome,
  PluginCommandContribution,
  PluginContributes,
  PluginFileEditorContribution,
  PluginFileEditorWholeScreenDeclaration,
  PluginId,
  PluginManifest,
  PluginManifestValidationResult,
  PluginPanePickerContribution,
  PluginProjectIntegrationContribution,
  PluginRailContribution,
  PluginSettingContribution,
  PluginSidecarDeclaration,
  PluginSlot,
  PluginSurfaceContribution,
  PluginSurfaceWholeScreenDeclaration,
  PluginWholeScreenLeftTabDeclaration,
  PluginWholeScreenRightTabDeclaration,
  MainPluginSurfaceContribution,
  OtherPluginSurfaceContribution,
  RawPluginManifest,
  RailBehavior,
  SurfaceSeat,
  RegionClaim,
  SidecarHealthCheck,
  SidecarRestartPolicy,
  SurfaceHeaderInset,
  SurfacePresentation,
} from "./schema/generated";
export {
  AGENT_TOOL_EFFECTS,
  PLUGIN_ID_PATTERN,
  agentToolWireName,
  formatPluginGateError,
  pluginNamespace,
  validateRawPluginManifest,
} from "./schema/generated";
