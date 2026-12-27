export {
  PLUGIN_REGISTRY_SUBJECT,
  PLUGIN_SCHEMA_MUTATION_ID,
  PLUGIN_SCHEMA_SUBJECT,
  pluginTables,
} from "./pluginTables";
export {
  emptyProvides,
  emptyRequirements,
  extractPluginProvides,
  extractPluginRequirements,
  isCorePluginId,
  planDisablePlugin,
  planEnablePlugin,
  resolvePluginStates,
  resolveProjectPlugins,
  type PluginEffectiveStatus,
  type PluginInteropDependencySummary,
  type PluginProvides,
  type PluginRequirements,
  type ProjectPluginResolution,
  type ResolvedPluginRecord,
  type StoredPluginRecord,
  type UnmetPluginDependency,
} from "./dependencies";
export {
  createPluginRegistryService,
  openPluginRegistryStore,
  type PluginGrantRecord,
  type PluginRegistryError,
  type PluginRegistryService,
  type PluginRegistrySnapshot,
} from "./pluginRegistryStore";
export { filesystemManifestSource, MANIFEST_FILENAME } from "./scanPlugins";
export {
  applyLegacyPluginTakeover,
  legacyPluginsTakeoverKind,
  legacyRegistryDbPath,
  readLegacyPluginRegistry,
  readLegacyPluginRegistryDetailed,
  takeoverLegacyPluginsAtomic,
  type LegacyPluginGrant,
  type LegacyPluginRegistryData,
} from "./takeover";
