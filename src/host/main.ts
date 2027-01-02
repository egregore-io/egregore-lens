// The one entry of the code that Electron's main process loads (scripts/bundle-discussions-host.mjs).
import { lensPluginIpc } from "./lensPluginIpc";
import type { Subscribe } from "./pluginEvents";
import { pluginStore } from "./pluginStore";
import { savedNotices } from "./savedNotices";
import { discussionAuthor } from "./discussionAuthor";
import { nexusMessages } from "./nexusMessages";
import { localDiscussionsSource, onLocalGatewayChange } from "./localGateway";
import { sharedDiscussionsHost, type Parts } from "./sharedDiscussionsHost";
import {
  createPluginRegistryService,
  filesystemManifestSource,
  openPluginRegistryStore,
  takeoverLegacyPluginsAtomic,
  type PluginRegistryService,
} from "./plugins";
import {
  createNeedsYouService,
  openNeedsYouStore,
  takeoverLegacyNeedsYouAtomic,
  type NeedsYouService,
} from "./needsYou";

export { sharedDiscussionsHost };
export {
  CORE_TAKEOVER_SCHEMA_MUTATION_ID,
  CORE_TAKEOVER_SUBJECT,
  CORE_TAKEOVER_TABLE,
  coreTakeoverTables,
  fingerprintParts,
  readTakeoverMark,
  runCoreTakeover,
} from "./coreTakeover";
export { sharedBoardHost, localBoardHost } from "./sharedBoardHost";
export { sharedProjectsHost, localProjectsHost } from "./sharedProjectsHost";
export { sharedSettingsHost, localSettingsHost } from "./sharedSettingsHost";
export { takeoverLegacyBoard } from "./takeoverLegacyBoard";
export { legacyProjectsTakeoverKind, takeoverLegacyProjectsAtomic } from "./takeoverLegacyProjects";
export { legacySettingsTakeoverKind, takeoverLegacySettings, takeoverWindowLook } from "./takeoverLegacySettings";
export { threadCli } from "./threadCli";
export { createThemesHost } from "./themes/themesHost";
export { createCoreFilesService } from "./files";
export { createCoreLogsService } from "./logs";
export {
  applyLegacyPluginTakeover,
  createPluginRegistryService,
  filesystemManifestSource,
  legacyPluginsTakeoverKind,
  openPluginRegistryStore,
  takeoverLegacyPluginsAtomic,
} from "./plugins";
export {
  applyLegacyNeedsYouTakeover,
  createNeedsYouService,
  legacyNeedsYouTakeoverKind,
  openNeedsYouStore,
  takeoverLegacyNeedsYouAtomic,
  wireNeedsYouPushForwarder,
} from "./needsYou";
export { CoreFtsIndex, searchWorkspaceText } from "./search";
export {
  createBridgeLiveClient,

  readLocalBridgeEndpoint,
  type BridgeEndpoint,
  type BridgeLiveEvent,
  type BridgeLiveOptions,
  type BridgeLiveStatus,
} from "./bridgeLive";

/** The core plugin registry host backed by lens.db over the Nexus plugin bridge. */
export async function localPluginRegistryHost({
  nexusHome,
  pluginsDir,
  dataHome,
  signal,
  subscribeSaved,
  onTakeoverNotice,
}: {
  nexusHome: string;
  pluginsDir?: string;
  dataHome?: string;
  signal?: AbortSignal;
  subscribeSaved?: Subscribe;
  onTakeoverNotice?: (notice: string) => void;
}): Promise<PluginRegistryService> {
  const store = await openPluginRegistryStore(lensPluginIpc(nexusHome), signal, subscribeSaved);
  const service = createPluginRegistryService(store);
  if (pluginsDir) {
    await service.syncCatalog(filesystemManifestSource(pluginsDir));
  }
  if (dataHome) {
    const report = await takeoverLegacyPluginsAtomic(store, dataHome);
    if (report.notice) onTakeoverNotice?.(report.notice);
  }
  return service;
}

/** The core Needs you host backed by lens.db over the Nexus plugin bridge. */
export async function localNeedsYouHost({
  nexusHome,
  dataHome,
  signal,
  subscribeSaved,
  onTakeoverNotice,
}: {
  nexusHome: string;
  dataHome?: string;
  signal?: AbortSignal;
  subscribeSaved?: Subscribe;
  onTakeoverNotice?: (notice: string) => void;
}): Promise<NeedsYouService> {
  const store = await openNeedsYouStore(lensPluginIpc(nexusHome), signal, subscribeSaved);
  if (dataHome) {
    const report = await takeoverLegacyNeedsYouAtomic(store, dataHome);
    if (report.notice) onTakeoverNotice?.(report.notice);
  }
  return createNeedsYouService(store);
}
/** The host with this computer's own Nexus. */
export { registerDesktop, askNexus, nexusEndpoint, sdkDesktopProof, olderDaemonConnection } from "./nexusSocket";
export const localDiscussionsHost = ({ nexusHome, ...parts }:
  Omit<Parts, "gateway" | "onGatewayChange" | "storage" | "person" | "messages"> & { nexusHome: string }) =>
  sharedDiscussionsHost({ ...parts, person: () => discussionAuthor(nexusHome), messages: nexusMessages(nexusHome),
    gateway: localDiscussionsSource(nexusHome),
    onGatewayChange: listener => onLocalGatewayChange(nexusHome, listener),
    // Bound to one start of Nexus by its endpoint file, which every call looks at. Another login or Gateway ends the visit.
    storage: ({ signal }) => pluginStore(lensPluginIpc(nexusHome), signal, savedNotices(nexusHome)),
  });
export { reviewedHost } from "./plugins/reviewedHost";
