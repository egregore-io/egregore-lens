import { nexusObjects } from "./lensTransport";
/**
 * P1-7 — the manifest-fed surface plane.
 *
 * Static contributions (surfaces / rail / commands) register into the existing
 * extension host DIRECTLY FROM the validated manifest, BEFORE any plugin code
 * loads. Plugin code loads LAZILY: the first render of a declared surface (or
 * first command run) dynamic-imports the plugin's `ui` entry and calls
 * `activate(ctx)`; renderers bind to their declared ids and the surface
 * re-renders bound. The main window also activates hook-request listeners
 * so operator attention does not depend on a mounted plugin surface.
 *
 * Gate posture (fail alone + LOUD): a plugin whose manifest fails promotion
 * never registers; a plugin whose activation throws — or whose binds don't
 * match its declarations both ways — renders a gate-error panel in its own
 * surfaces. The kernel and other plugins are untouched.
 *
 * dean's B5/B6 fire on this path for free: registration goes through
 * `registerBundledExtension` (namespace uniqueness) and the per-plugin
 * capability registries (contribution-id dup-throw).
 */
import { handFile, useHandedFile } from "./handedFiles";
import { humanPluginName, humanizeEnumToken } from "@/lib/humanLabels";
import { usePhoneLoading } from "@/lib/phoneLoading";
import { SurfacePending } from "@/ui/design/primitives/display/SurfacePending";
import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ComponentType } from "react";
import {
  listRegisteredExtensions,
  registerBundledExtension,
  registeredExtensionIsDisabled,
  registeredExtensionsRevision,
  setRegisteredExtensionDisabled,
  subscribeRegisteredExtensions,
  unregisterExtension,
} from "@/stores/extensions/extensionHost";
import {
  readSeatedSurfaces,
  registerSeatedSurfaceReader,
  useSeatedSurfaces,
  type SeatedSurface,
  type SeatedSurfaceProps,
} from "@/stores/extensions/seatedSurfaces";
import { isCoreModuleId } from "@/stores/extensions/coreModules";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { openAsTabInMain, useLayoutPort } from "@/stores/workbench/layout";
import { getActiveViewSlotLocks } from "@/stores/workbench/layout/viewSlotLocks";
import { openPluginAccessReview } from "@/ui/features/app-pages/plugin-access/pluginAccessStore";
import { isPluginsPageMain, showPluginsPage } from "@/ui/features/app-pages/plugin-access/pluginsPageView";
import { regionHasExclusiveOccupant } from "@/ui/workbench/protocol/surfaceCardinality";
import {
  beginRegistryLoading,
  trackRegistryLoading,
} from "@/ui/workbench/protocol/registryLoading";
import type { AgentHealthSource, WaitingAgentSource } from "@/ports/attention";
import { registerAgentHealthSource, registerWaitingAgentSource } from "@/stores/attention";
import type { PaletteItemSource } from "@/ports/palette";
import { registerPaletteItemSource } from "@/stores/palette";
import type { PaneContextBinding } from "@/ui/workbench/protocol/paneContextBinding";
import type { TerminalPaneBinding } from "@/ui/workbench/protocol/terminalBinding";
import {
  chatPaneBindingEquals,
  createChatPaneBindingResolverLifetime,
  getChatPaneBindingResolverRegistration,
  type ChatPaneBindingResolverLifetime,
} from "@/ui/workbench/protocol/chatPaneBinding";
import {
  bindProjectIntegrationSideOpener,
  copyBoundedChatBinding,
  openDeclaredSideSurface,
  openProjectIntegrationSide,
  type ProjectSideOpenOutcome,
  type ProjectSideOpenRequest,
} from "./projectIntegrationSideOpen";
import { openTaskDiscussionSide, registerTaskDiscussionResolver } from "./taskDiscussionSideOpen";
import {
  canReplaceNexusHomeCompanionInRight,
  floatBoundChatSurface,
  openOrMoveBoundChatSurface,
  retireNexusHomeCompanionInRight,
} from "./sessionSurfaceMove";
import {
  registerManifestPeekOwner,
  unregisterPluginPeeks,
  type PeekOwner,
  type PeekProvider,
} from "@/ui/features/references/peekProtocol";
import {
  registerTerminalProvider,
  setTerminalProviderActivationHint,
  type TerminalProvider,
} from "@/ui/terminal/provider/terminalProviderRegistry";
import {
  buildExtensionSurfaceOpenInputs,
  getExtensionSurface,
} from "@/stores/extensions/extensionStore";
import type {
  ExtensionHeaderControlsProps,
  ExtensionRailRenderProps,
  ExtensionSurfaceRenderProps,
  SurfaceHeaderDescriptor,
  SurfaceHeaderFactory,
} from "@/ports/extensions/ExtensionPort";
import { validateSurfaceHeaderDescriptor } from "@/stores/extensions/surfaceHeaderDescriptor";
import {
  captureHeaderHandle,
  cleanUpOnce,
  providerStep,
  type CapturedHeaderHandle,
} from "@/stores/extensions/surfaceHeaderProviderStep";
import type {
  ProjectIntegrationBinding,
  ProjectActionItemsReadStatus,
  ProjectActionItemsSource,
  ProjectCommentDeliveryInput,
  ProjectCommentDeliveryResult,
  ProjectCommentDeliverySource,
  ProjectFileOwnerAgent,
  ProjectFileOwnerDeliveryInput,
  ProjectFileOwnerDeliverySource,
  ProjectFleetSource,
  ProjectIntegrationContribution,
  ProjectIntegrationOpenInput,
  ProjectIntegrationOpenTarget,
  ProjectIntegrationRenderProps,
  ProjectIntegrationSideOpenAck,
  ProjectOperatorIdentity,
  ProjectOperatorSource,
  ProjectTabBadgeSource,
  ProjectRuntimeLinkActions,
  ProjectRuntimeLinkAddInput,
  ProjectRuntimeLinkRemoveInput,
  RuntimeLinkRefusal,
  RuntimeLinkResult,
} from "@/ports";
import type { PluginStorage } from "./storage";
import {
  createPluginBackendInvoke,
  type PluginFailureReporter,
} from "./runtime/backendInvoke";
import { createPluginEvents } from "./runtime/pluginEvents";
import { createPluginLanes } from "./runtime/pluginLanes";
import { createChatPlaneContract } from "./chat-plane";
import type {
  EditorPlaneContract,
  EditorPlaneLifetime,
} from "./editor-plane";
import { surfaceUserActionError } from "@/stores/userActions/userActionErrors";
import { projectIntegrationTitle } from "@/ports/extensions/projectIntegrationTitle";
import { cloneAndValidateSurfaceState } from "@/ui/workbench/contracts";
import { wrapInvokeForWireSnapshot } from "@/testing/wire/snapshot";
import type {
  CommandRun,
  FileEditorRender,
  Params,
  PluginContext,
  PluginNavSurfacePlacement,
  RailRender,
  SurfaceBindOptions,
  SurfaceRender,
} from "./context";
import {
  registerFileEditor,
  registerFileOpener,
  type SeatedFileEditorProps,
} from "@/ui/features/explorer/fileEditorRegistry";
import type { LensPlugin } from "./plugin";
import type { PluginManifest, PluginSurfaceContribution, SurfaceSeat } from "./manifest";
import { bindPluginAccessReviewNavigation, createPluginInteropHandle, type PluginInteropHandle } from "./interop";
import { pluginNamespace } from "./manifest";
import { bundledPluginLogoAssets, resolvePluginLogo, type PluginLogoAssets } from "./pluginLogo";
import { pluginStorageLocalStorageKey } from "./storageKeys";
import {
  bundledManifestSource,
  loadManifests,
  type LoadedPluginManifest,
} from "./loadManifests";
import {
  registerPanePickerContribution,
  unregisterPanePickerContributionsByOwner,
} from "@/ui/workbench/protocol/panePickerContribution";
import { registerPanePickerSource, type PanePickerSource } from "@/ui/workbench/protocol/panePickerSource";
import { openSettingsLink } from "@/ui/features/app-pages/settings/settingsLinks";
import { registerSettingsContribution } from "@/ui/features/app-pages/settings/settingsContribution";
import {
  registerScopedReferenceKind,
  type ReferenceGrammar,
  type ReferenceScope,
  type ScopedReferenceEntry,
  type ScopedReferenceProvider,
} from "@/ui/features/references/references";
import type { PluginReferenceKindContribution } from "./schema/generated";
import {
  getPluginActivationSnapshot,
  publishPluginActivation,
  resetPluginActivationSnapshots,
  subscribePluginActivation,
} from "./activationState";

// --- plugin code entries (wave-1: build-time glob; wave-2 seam mirrors
// ManifestSource) ------------------------------------------------------------
export type PluginEntryLoader = () => Promise<{ default: LensPlugin }>;
export type PluginEntries = Record<string, PluginEntryLoader>;

export function bundledPluginEntries(): PluginEntries {
  const modules = import.meta.glob("../../plugins/*/ui/index.tsx") as Record<
    string,
    PluginEntryLoader
  >;
  const entries: PluginEntries = {};
  for (const [path, loader] of Object.entries(modules)) {
    const folder = path.split("/").at(-3);
    if (folder) entries[folder] = loader;
  }
  return entries;
}

function validateSettingsSurfaceRefs(manifest: PluginManifest): void {
  const surfaceIds = new Set(
    (manifest.contributes?.surfaces ?? []).map((surface) => surface.id),
  );
  for (const item of manifest.contributes?.settings ?? []) {
    if (!surfaceIds.has(item.surfaceId)) {
      throw new Error(
        `[plugin-gate] ${manifest.id}: settings(${JSON.stringify(item.id)}) references undeclared surface ${JSON.stringify(item.surfaceId)}.`,
      );
    }
  }
}

function registerManifestSettingsContributions(manifest: PluginManifest): void {
  for (const item of manifest.contributes?.settings ?? []) {
    registerSettingsContribution({
      id: `plugin:${manifest.id}:${item.id}`,
      owner: `plugin:${manifest.id}`,
      title: item.title,
      ...(item.description ? { description: item.description } : {}),
      category: item.category,
      sections: item.sections,
      rows: item.rows,
      sectionTabs: item.sectionTabs,
      ...(item.keywords ? { keywords: item.keywords } : {}),
      route: { pageId: `plugin:${manifest.id}:${item.id}` },
      rail: {
        label: item.rail?.label ?? item.title,
        ...(item.rail?.icon ? { icon: item.rail.icon } : {}),
        ...(item.rail?.group ? { group: item.rail.group } : {}),
        ...(typeof item.rail?.order === "number"
          ? { order: item.rail.order }
          : {}),
      },
      dataBoundary: { kind: "plugin" },
      render: { surfaceId: `extension:${manifest.id}:${item.surfaceId}` },
    });
  }
}

// --- activation state (module store; React reads via useSyncExternalStore) ---
type Binds = {
  surfaces: Map<
    string,
    {
      Render: SurfaceRender;
      options: SurfaceBindOptions;
    }
  >;
  rail: Map<string, RailRender>;
  commands: Map<string, CommandRun>;
  projectIntegrations: Map<string, ProjectIntegrationBinding>;
  referenceKinds: Map<string, ScopedReferenceProvider>;
  peeks: Map<string, PeekOwner>;
  fileEditors: Map<string, FileEditorRender>;
  waitingAgentRequests?: WaitingAgentSource;
  agentHealthAlerts?: AgentHealthSource;
  paletteItems?: PaletteItemSource;
  panePicker: Map<string, PanePickerSource>;
};

const panePickerBindings = new Map<string, () => void>();
const waitingRequestBindings = new Map<string, () => void>();
const paletteItemBindings = new Map<string, () => void>();
const fileEditorDisposers = new Map<string, Array<() => void>>();

function unregisterManifestFileEditors(pluginId: string): void {
  const disposers = fileEditorDisposers.get(pluginId);
  fileEditorDisposers.delete(pluginId);
  if (!disposers) return;
  for (const dispose of disposers) {
    try {
      dispose();
    } catch (error) {
      console.error(`[plugin-gate] ${pluginId}: file editor unbind failed`, error);
    }
  }
}

function unbindWaitingRequests(pluginId: string) {
  const dispose = waitingRequestBindings.get(pluginId);
  waitingRequestBindings.delete(pluginId);
  try {
    dispose?.();
  } catch (error) {
    surfaceUserActionError(error, {
      area: "plugins",
      action: `${pluginId}:waitingAgentRequests`,
      message: "Could not unsubscribe from waiting requests",
      toast: false,
    });
  }
}

function unbindPaletteItems(pluginId: string) {
  const dispose = paletteItemBindings.get(pluginId);
  paletteItemBindings.delete(pluginId);
  try {
    dispose?.();
  } catch (error) {
    surfaceUserActionError(error, {
      area: "plugins",
      action: `${pluginId}:paletteItems`,
      message: "Could not unsubscribe from command palette items",
      toast: false,
    });
  }
}

function unbindPanePicker(pluginId: string): void {
  panePickerBindings.get(pluginId)?.();
  panePickerBindings.delete(pluginId);
}

function bindPanePicker(pluginId: string, bound: ReadonlyMap<string, PanePickerSource>): void {
  unbindPanePicker(pluginId);
  const stops = [...bound].map(([id, source]) => registerPanePickerSource(panePickerId(pluginId, id), source));
  panePickerBindings.set(pluginId, () => { for (const stop of stops) stop(); });
}

const panePickerId = (pluginId: string, id: string) => `plugin:${pluginId}:${id}`;

// A declared reference kind is registered while its activation is current;
// this is its unbinding (deactivation, a replacing activation, a reset).
const referenceKindBindings = new Map<string, () => void>();

function unbindReferenceKinds(pluginId: string): void {
  const unbind = referenceKindBindings.get(pluginId);
  referenceKindBindings.delete(pluginId);
  try {
    unbind?.();
  } catch (error) {
    console.error(`[plugin-gate] ${pluginId}: reference kinds unbind failed`, error);
  }
}

// Ordinary references carry flat params. A bound side chat uses the same
// copied and bounded target as a project integration's open seat.
function readReferenceOpen(value: unknown):
  | { params: Record<string, string | number | boolean | null> }
  | { sideChat: ProjectSideOpenRequest }
  | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const fields = Object.entries(value);
  const only = fields.length === 1 ? fields[0] : undefined;
  if (only && only[0] === "sideChat" && only[1] && typeof only[1] === "object") {
    const read = readProviderOpenTarget(only[1]);
    if (!read.ok || !read.target.chatBinding) return null;
    return { sideChat: { ...read.target, chatBinding: read.target.chatBinding } };
  }
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, item] of fields) {
    if (item === null || typeof item === "string" || typeof item === "boolean") out[key] = item;
    else if (typeof item === "number" && Number.isFinite(item)) out[key] = item;
    else return null;
  }
  return { params: out };
}

function grammarOf(kind: PluginReferenceKindContribution): ReferenceGrammar {
  if (kind.grammar === "at-name") return { type: "sigil-name", sigil: "@" };
  if (kind.grammar === "hash-name") return { type: "sigil-name", sigil: "#" };
  return { type: "prefixed-hex", prefix: kind.prefix ?? "" };
}

/**
 * Register a ready activation's reference kinds: each resolves and opens only
 * while that activation is current and its plugin enabled. Both flat params
 * and bound side chats can open only the reference's declared surface.
 */
function bindReferenceKinds(
  manifest: PluginManifest,
  owners: ReadonlyMap<string, ScopedReferenceProvider>,
  isCurrent: () => boolean,
): void {
  unbindReferenceKinds(manifest.id);
  const live = () => isCurrent() && !registeredExtensionIsDisabled(manifest.id);
  // An owner reads only the project links its own plugin stamped (C35 owner).
  const ownScope = (scope: ReferenceScope): ReferenceScope => ({
    ...scope,
    ...(scope.links ? { links: scope.links.filter((link) => link.provider === manifest.id) } : {}),
    ...(scope.agentLinks
      ? { agentLinks: { ...scope.agentLinks, links: scope.agentLinks.links.filter((link) => link.provider === manifest.id) } }
      : {}),
  });
  const unbinds: Array<() => void> = [];
  for (const kind of manifest.contributes?.referenceKinds ?? []) {
    const owner = owners.get(kind.id);
    if (!owner) continue;
    try {
      unbinds.push(registerScopedReferenceKind({
        id: `${manifest.id}/${kind.id}`,
        grammar: grammarOf(kind),
        provider: {
          index: (scope) => (live() ? owner.index(ownScope(scope)) : null),
          confirm: (token, entry, scope) => (live() ? owner.confirm(token, entry, ownScope(scope)) : null),
          ...(owner.subscribe ? { subscribe: owner.subscribe } : {}),
          ...(owner.peek ? { peek: (token, entry, scope, signal) => (live() ? owner.peek!(token, entry, ownScope(scope), signal) : null) } : {}),
          ...(owner.context ? { context: (token, entry, scope, signal) => (live() ? owner.context!(token, entry, ownScope(scope), signal) : null) } : {}),
          ...(owner.openPeekSession ? { openPeekSession: (token, entry, scope) => (live() ? owner.openPeekSession!(token, entry, ownScope(scope)) : null) } : {}),
          ...(owner.openChannelPeekSession ? { openChannelPeekSession: (token, entry, scope) => (live() ? owner.openChannelPeekSession!(token, entry, ownScope(scope)) : null) } : {}),
        },
        open: (confirmed, entry, destination) => {
          if (!live()) return false;
          let request: ReturnType<typeof readReferenceOpen>;
          try {
            request = readReferenceOpen(confirmed);
          } catch {
            return false;
          }
          if (!request || !live() || !getExtensionSurface(manifest.id, kind.surface)) return false;
          if ("sideChat" in request) {
            const target = request.sideChat;
            if (target.extensionId !== manifest.id || target.surfaceId !== kind.surface) return false;
            const surface = manifest.contributes.surfaces?.find(
              (item) =>
                item.id === kind.surface &&
                (item.slot === "right" || item.presentation === "chat"),
            );
            if (chatRefusal(target, surface && (surface.restorableParams ?? []))) return false;
            if (destination === "main" && surface?.presentation === "chat") {
              const { extensionId, surfaceId, params, chatBinding, title } = target;
              return dispatchPluginNavOpenSurface({ extensionId, surfaceId, params, placement: { chatBinding, title } });
            }
            const outcome = openProjectIntegrationSide(target);
            return outcome.status === "opened" || outcome.status === "refocused";
          }
          const title = typeof entry.label === "string" ? entry.label.trim().slice(0, 120) : "";
          return dispatchPluginNavOpenSurface({
            extensionId: manifest.id,
            surfaceId: kind.surface,
            params: request.params,
            ...(destination === "rail"
              ? { placement: { title, regionAffinity: "right" } }
              : title ? { placement: { title } } : {}),
          });
        },
      }));
    } catch (error) {
      // Another plugin owns this grammar: this kind stays plain text.
      console.error(`[plugin-gate] ${manifest.id}: reference kind "${kind.id}" not bound`, error);
    }
  }
  referenceKindBindings.set(manifest.id, () => {
    // Every kind is unbound, whatever one of them throws.
    for (const unbind of unbinds) {
      try {
        unbind();
      } catch (error) {
        console.error(`[plugin-gate] ${manifest.id}: a reference kind unbind failed`, error);
      }
    }
  });
}

function bindManifestPeeks(
  manifest: PluginManifest,
  peekOwners: Map<string, PeekOwner>,
  referenceOwners: Map<string, ScopedReferenceProvider>,
  live: () => boolean,
): void {
  unregisterPluginPeeks(manifest.id);
  const declaredPeeks = manifest.contributes?.peeks ?? [];
  if (declaredPeeks.length === 0) return;
  const ownScope = (scope: ReferenceScope): ReferenceScope => ({
    ...scope,
    ...(scope.links ? { links: scope.links.filter((link) => link.provider === manifest.id) } : {}),
    ...(scope.agentLinks
      ? { agentLinks: { ...scope.agentLinks, links: scope.agentLinks.links.filter((link) => link.provider === manifest.id) } }
      : {}),
  });
  const hasFrontend = Boolean(manifest.frontend?.entry);
  for (const decl of declaredPeeks) {
    const directOwner = peekOwners.get(decl.id);
    const refOwner = referenceOwners.get(decl.referenceKind ?? decl.id);
    const rawOwner: PeekOwner | null = directOwner
      ? directOwner
      : refOwner?.peekProvider
        ? { peekProvider: refOwner.peekProvider }
        : null;
    if (!rawOwner) continue;
    const provider = rawOwner.peekProvider;
    const guardedProvider: PeekProvider = {
      resolve: async (target, scope, signal) => {
        if (!live()) return null;
        const scoped = ownScope(scope);
        if (rawOwner.confirm && !rawOwner.confirm(target, scoped)) return null;
        return provider.resolve(target, scoped, signal);
      },
      ...(provider.Body ? { Body: provider.Body } : {}),
    };
    const guardedOwner: PeekOwner = {
      ...(rawOwner.confirm ? { confirm: (t, s) => (live() ? rawOwner.confirm!(t, ownScope(s)) : false) } : {}),
      peekProvider: guardedProvider,
      ...(rawOwner.resolveTheme ? { resolveTheme: (t, v) => (live() ? rawOwner.resolveTheme!(t, v) : null) } : {}),
    };
    try {
      registerManifestPeekOwner(manifest.id, decl, guardedOwner, {
        allowCustomUi: hasFrontend,
        allowReservedNamespace: manifest.id.startsWith("lens."),
      });
    } catch (error) {
      console.error(`[plugin-gate] ${manifest.id}: peek "${decl.id}" not bound`, error);
    }
  }
}

type Activation =
  | { status: "idle" | "loading" }
  | { status: "ready"; binds: Binds; plugin: LensPlugin }
  | { status: "error"; error: string };

const activations = new Map<string, Activation>();
const interopHandles = new Map<string, PluginInteropHandle>();
const activationGenerations = new Map<string, object>();
const activationCleanups = new Map<string, () => Promise<void>>();
// C13 §1: each activation's chat resolver lifetime, kept apart from the
// generation map so revoking it never suppresses the host's own error
// publication. Revoked synchronously on every retirement path, before any
// plugin cleanup is awaited; a missing or held deactivate cannot keep it.
const resolverLifetimes = new Map<string, ChatPaneBindingResolverLifetime>();
const editorPlaneLifetimes = new Map<string, EditorPlaneLifetime>();
const listeners = new Set<() => void>();

function revokeResolverLifetime(
  pluginId: string,
  lifetime: ChatPaneBindingResolverLifetime | undefined = resolverLifetimes.get(pluginId),
): void {
  lifetime?.revoke();
  if (lifetime && resolverLifetimes.get(pluginId) === lifetime) {
    resolverLifetimes.delete(pluginId);
  }
}

function retireEditorPlaneLifetime(
  pluginId: string,
  lifetime: EditorPlaneLifetime | undefined = editorPlaneLifetimes.get(pluginId),
): void {
  lifetime?.retire();
  if (lifetime && editorPlaneLifetimes.get(pluginId) === lifetime) {
    editorPlaneLifetimes.delete(pluginId);
  }
}

// Host-driven plugin code still outstanding from earlier activations, per
// plugin OBJECT: an activate() still running (with the host cleanup that
// follows it) or a cleanup in progress. An activation of the SAME plugin
// object (a reload that returns the same module) calls activate() only after
// that object's earlier work settles, so its shared deactivate() (module-level
// "current" disposer, the lens.nexus pattern) can never run after the
// successor registered. A different plugin object does not wait. Work that
// never settles keeps the same-object successor loading.
type PluginWorkRecord = { readonly plugin: LensPlugin; readonly done: Promise<void> };
const pluginLifecycleWork = new Map<string, Set<PluginWorkRecord>>();

function trackPluginWork(pluginId: string, plugin: LensPlugin, work: Promise<unknown>): void {
  const records = pluginLifecycleWork.get(pluginId) ?? new Set<PluginWorkRecord>();
  pluginLifecycleWork.set(pluginId, records);
  const record: PluginWorkRecord = {
    plugin,
    done: work.then(() => undefined, () => undefined),
  };
  records.add(record);
  void record.done.then(() => {
    records.delete(record);
    if (records.size === 0 && pluginLifecycleWork.get(pluginId) === records) {
      pluginLifecycleWork.delete(pluginId);
    }
  });
}

// A UI wait bound for a same-object successor, measured from when it starts
// waiting. It does not cancel the predecessor, time out ordinary activation,
// or let the successor start anyway: on expiry the still-current waiter
// shows one error, and only an explicit retry tries again.
const PREDECESSOR_WAIT_MS = 10_000;
const PREDECESSOR_BUSY_MESSAGE =
  "The previous plugin instance hasn't finished. Retry after it finishes, or restart Lens.";

function waitForPredecessor(work: Promise<void>): Promise<"settled" | "expired"> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("expired"), PREDECESSOR_WAIT_MS);
    void work.then(() => {
      clearTimeout(timer);
      resolve("settled");
    });
  });
}

function pendingWorkOfPlugin(pluginId: string, plugin: LensPlugin): Promise<void> | null {
  const pending = [...(pluginLifecycleWork.get(pluginId) ?? [])]
    .filter((record) => record.plugin === plugin)
    .map((record) => record.done);
  return pending.length > 0 ? Promise.all(pending).then(() => undefined) : null;
}

// Stable reference: useSyncExternalStore requires getSnapshot to return the
// SAME object until state changes (fresh objects loop the render).
const IDLE_ACTIVATION: Activation = { status: "idle" };

function setActivation(pluginId: string, next: Activation): void {
  activations.set(pluginId, next);
  publishPluginActivation(
    pluginId,
    next.status === "error"
      ? { status: "error", message: next.error }
      : { status: next.status },
  );
  for (const listener of listeners) listener();
}

function getActivation(pluginId: string): Activation {
  return activations.get(pluginId) ?? IDLE_ACTIVATION;
}

function subscribeActivation(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

// --- canonical-nav bridge -----------------------------------------------------
// ctx.nav routes through the canonical navigation stack, not directly into the
// layout. This makes params part of the ViewRef identity, so same-surface
// changes (e.g. nexus thread -> agent session) are real navigation entries.
type OpenPluginSurface = (
  extensionId: string,
  surfaceId: string,
  params: Params,
  placement?: PluginNavSurfacePlacement,
  paneContextBinding?: PaneContextBinding,
) => void;

const PLUGIN_NAV_OPEN_SURFACE_EVENT = "lens:plugin-nav-open-surface";

type PluginNavOpenSurfaceEventDetail = {
  extensionId: string;
  handled?: boolean;
  params?: Params;
  placement?: PluginNavSurfacePlacement;
  surfaceId: string;
  paneContextBinding?: PaneContextBinding;
};

function pluginNavOpenSurfaceEventDetail(
  value: unknown,
): PluginNavOpenSurfaceEventDetail | null {
  if (!value || typeof value !== "object") return null;
  const detail = value as Record<string, unknown>;
  if (typeof detail.extensionId !== "string") return null;
  if (typeof detail.surfaceId !== "string") return null;
  const params =
    detail.params && typeof detail.params === "object"
      ? (detail.params as Params)
      : undefined;
  const placement =
    detail.placement && typeof detail.placement === "object"
      ? (detail.placement as PluginNavSurfacePlacement)
      : undefined;
  const paneContextBinding =
    detail.paneContextBinding && typeof detail.paneContextBinding === "object"
      ? (detail.paneContextBinding as PaneContextBinding)
      : undefined;
  return {
    extensionId: detail.extensionId,
    surfaceId: detail.surfaceId,
    ...(params ? { params } : {}),
    ...(placement ? { placement } : {}),
    ...(paneContextBinding ? { paneContextBinding } : {}),
    handled: detail.handled === true,
  };
}

function dispatchPluginNavOpenSurface(
  detail: Omit<PluginNavOpenSurfaceEventDetail, "handled">,
): boolean {
  if (typeof window === "undefined") return false;
  const eventDetail: PluginNavOpenSurfaceEventDetail = {
    ...detail,
    handled: false,
  };
  window.dispatchEvent(
    new CustomEvent(PLUGIN_NAV_OPEN_SURFACE_EVENT, { detail: eventDetail }),
  );
  return eventDetail.handled === true;
}

/**
 * Ask the mounted PluginNavBridge to open a plugin's surface with these params
 * (the same open a plugin's own `nav.openSurface` takes). False: no bridge took it.
 */
export function requestPluginSurfaceOpen(
  extensionId: string,
  surfaceId: string,
  params: Params,
  title?: string,
): boolean {
  return dispatchPluginNavOpenSurface({
    extensionId,
    surfaceId,
    params,
    ...(title ? { placement: { title } } : {}),
  });
}

function markPluginNavOpenSurfaceHandled(value: unknown): void {
  if (!value || typeof value !== "object") return;
  (value as { handled?: boolean }).handled = true;
}

const PLUGIN_TERMINAL_OPEN_EVENT = "lens:plugin-terminal-open";

type PluginTerminalOpenEventDetail = {
  binding: TerminalPaneBinding;
  placement?: { title?: string; placement?: "tab" | "split" };
  title?: string;
  handled?: boolean;
};

function dispatchTerminalOpen(
  detail: Omit<PluginTerminalOpenEventDetail, "handled">,
): boolean {
  if (typeof window === "undefined") return false;
  const eventDetail: PluginTerminalOpenEventDetail = { ...detail, handled: false };
  window.dispatchEvent(
    new CustomEvent(PLUGIN_TERMINAL_OPEN_EVENT, { detail: eventDetail }),
  );
  return eventDetail.handled === true;
}

/** Mounted ONCE by the app inside the workbench provider tree (App.tsx).
 * Detached/provider-less renders simply have no bridge; plugin nav then
 * surfaces a loud error instead of crashing the tree. */
export function PluginNavBridge() {
  const navigation = useNavigation();
  const layout = useLayoutPort();
  useEffect(registerTaskDiscussionResolver, []);
  const reviewTarget = useRef({ navigation, layout });
  useLayoutEffect(() => {
    reviewTarget.current = { navigation, layout };
  }, [navigation, layout]);
  // C35: new side targets open in the right panel; an exact existing tab
  // is revealed through the layout wherever the user placed it.
  const sideLayout = useRef(layout);
  useLayoutEffect(() => {
    sideLayout.current = layout;
  }, [layout]);
  useEffect(
    () =>
      bindProjectIntegrationSideOpener((request) =>
        openDeclaredSideSurface(sideLayout.current, request),
      ),
    [],
  );
  // Binding identity belongs to this mounted shell, not its reactive nav value.
  // access reviews open in the Plugins marketplace page on the exact
  // pair; Back returns to the view that asked, unless that was this page.
  useEffect(() => bindPluginAccessReviewNavigation((pair) => {
    const { navigation: nav, layout: current } = reviewTarget.current;
    const returnOnBack = !isPluginsPageMain(current.state);
    openPluginAccessReview(pair, { returnOnBack });
    showPluginsPage((ref) => nav.to(ref));
  }), []);
  useEffect(() => {
    const open: OpenPluginSurface = (extensionId, surfaceId, params, placement, paneContextBinding) => {
      const title = primitiveTitle(placement?.title);
      // Only MAIN-slot surfaces are navigation: the nav stack models the main
      // view, so recording a side-slot surface (e.g. a right-rail inspector)
      // as the history head leaves head≠main forever and trips the §5.6.3
      // nav-head invariant. Non-main surfaces open directly into the layout.
      const match = getExtensionSurface(extensionId, surfaceId);
      if (match?.extension.projectIntegrations.some(entry => entry.taskDiscussionSurfaceId === surfaceId)) {
        try {
          openTaskDiscussionSide(layout, extensionId, surfaceId, params);
        } catch (error) {
          surfaceUserActionError(error, {
            area: "plugins", action: `${extensionId}:nav`, message: "Could not open the task discussion",
          });
        }
        return;
      }
      const slot = match?.surface.preferredSlot;
      const navParams = primitiveNavParams(params);
      if (placement?.floating) {
        if (match?.surface.presentation !== "chat" || !placement.chatBinding ||
            document.documentElement.hasAttribute("data-lens-phone")) return;
        const [input] = buildExtensionSurfaceOpenInputs({
          extensionId, surfaceId, params: navParams, regionAffinity: "right",
          chatBinding: placement.chatBinding,
          ...(title ? { title } : {}),
          ...(paneContextBinding ? { paneContextBinding } : {}),
        });
        if (input) floatBoundChatSurface(layout, input);
        return;
      }
      const targetSlot =
        (placement?.regionAffinity === "right" ||
          placement?.regionAffinity === "bottom") &&
        (slot !== "main" || match?.surface.presentation === "chat")
          ? placement.regionAffinity
          : slot;
      if (targetSlot && targetSlot !== "main") {
        const inputs = buildExtensionSurfaceOpenInputs({
          extensionId,
          surfaceId,
          params: navParams,
          regionAffinity: targetSlot,
          ...(placement?.chatBinding
            ? { chatBinding: placement.chatBinding }
            : {}),
          ...(placement?.placement ? { placement: placement.placement } : {}),
          ...(title ? { title } : {}),
          ...(paneContextBinding ? { paneContextBinding } : {}),
        });
        if (
          placement?.moveToRegion &&
          placement.chatBinding &&
          targetSlot === "right"
        ) {
          const moveOutcome = openOrMoveBoundChatSurface({
            layout,
            extensionId,
            targetRegion: "right",
            params: navParams,
            chatBinding: placement.chatBinding,
            ...(title ? { title } : {}),
            openInputs: inputs,
          });
          if (moveOutcome === "moved" || moveOutcome === "refused") {
            return;
          }
          const currentState = layout.getState ? layout.getState() : layout.state;
          if (
            getActiveViewSlotLocks().right?.mode === "locked-closed" ||
            (regionHasExclusiveOccupant(currentState, "right") &&
              !canReplaceNexusHomeCompanionInRight({
                state: currentState,
                extensionId,
                surfaceId,
                params: navParams,
                chatBinding: placement.chatBinding,
                targetRegion: "right",
              }))
          ) {
            return;
          }
          if (
            inputs.length > 0 &&
            regionHasExclusiveOccupant(currentState, "right") &&
            !retireNexusHomeCompanionInRight({
              layout,
              readState: () => (layout.getState ? layout.getState() : layout.state),
              extensionId,
              surfaceId,
              params: navParams,
              chatBinding: placement.chatBinding,
            })
          ) {
            return;
          }
        }
        const openedId = inputs.length ? layout.openSurface(inputs[0]!) : null;
        for (const input of inputs.slice(1)) layout.openSurface(input);
        if (openedId && inputs.length > 1) layout.focusSurface(openedId);
        return;
      }
      if (placement?.moveToRegion && placement.chatBinding) {
        const moveOutcome = openOrMoveBoundChatSurface({
          layout,
          extensionId,
          targetRegion: "main",
          params: navParams,
          chatBinding: placement.chatBinding,
          ...(title ? { title } : {}),
        });
        if (moveOutcome === "moved" || moveOutcome === "refused") {
          return;
        }
      } else if (placement?.chatBinding) {
        const floatingOverlay = layout.state.floating.find((overlay) => {
          const surface = layout.state.surfaces[overlay.ref.surfaceId];
          return (
            surface?.kind === "extension" &&
            surface.extensionId === extensionId &&
            surface.extensionSurfaceId === surfaceId &&
            surface.chatBinding !== undefined &&
            chatPaneBindingEquals(surface.chatBinding, placement.chatBinding)
          );
        });
        if (floatingOverlay) {
          layout.focusFloatingSurface(floatingOverlay.id);
          return;
        }
      }
      navigation.to({
        kind: "extension-surface",
        extensionId,
        extensionSurfaceId: surfaceId,
        params: navParams,
        ...(title ? { title } : {}),
        ...(placement?.chatBinding ? { chatBinding: placement.chatBinding } : {}),
        ...(paneContextBinding ? { paneContextBinding } : {}),
      });
    };
    const onOpenSurface = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const detail = pluginNavOpenSurfaceEventDetail(event.detail);
      if (!detail) return;
      markPluginNavOpenSurfaceHandled(event.detail);
      const run = () => open(
        detail.extensionId,
        detail.surfaceId,
        detail.params ?? {},
        detail.placement,
        detail.paneContextBinding,
      );
      // the plugin's public door for "Open as tab in main": the
      // same open, run as a deliberate tab-in (one open path).
      if (detail.placement?.asTab === true) openAsTabInMain(run);
      else run();
    };
    const onOpenTerminal = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const detail = event.detail as PluginTerminalOpenEventDetail | undefined;
      if (!detail?.binding) return;
      detail.handled = true;
      // A terminal is a real navigable MAIN view: route through navigation so it
      // carries nav-driven provenance and a matching nav-head entry (the §5.6.3
      // invariant). Direct layout.openSurface into main is blocked by the gate.
      const title = detail.title ?? detail.binding.endpoint.title;
      navigation.to({
        kind: "terminal",
        terminalBinding: detail.binding,
        ...(title ? { title } : {}),
      });
    };
    window.addEventListener(PLUGIN_NAV_OPEN_SURFACE_EVENT, onOpenSurface);
    window.addEventListener(PLUGIN_TERMINAL_OPEN_EVENT, onOpenTerminal);
    return () => {
      window.removeEventListener(PLUGIN_NAV_OPEN_SURFACE_EVENT, onOpenSurface);
      window.removeEventListener(PLUGIN_TERMINAL_OPEN_EVENT, onOpenTerminal);
    };
  }, [navigation, layout]);
  return null;
}

function primitiveNavParams(
  params: Params = {},
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(params)) {
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      out[key] = value;
    }
  }
  return out;
}

function primitiveTitle(title: unknown): string | undefined {
  return typeof title === "string" && title.trim() ? title.trim() : undefined;
}


// --- storage (dean's PluginStorage over localStorage, plugin-scoped) ----------
function createPluginStorage(pluginId: string): PluginStorage {
  const scopedKey = (key: string) => pluginStorageLocalStorageKey(pluginId, key);
  const prefix = scopedKey("");
  const scopedKeys = (): string[] => {
    const keys: string[] = [];
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key?.startsWith(prefix)) keys.push(key.slice(prefix.length));
    }
    return keys;
  };
  function get<T>(key: string, fallback?: T): T | undefined {
    try {
      const raw = window.localStorage.getItem(scopedKey(key));
      if (raw === null) return fallback;
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return {
    has: (key) => window.localStorage.getItem(scopedKey(key)) !== null,
    get,
    set: async (key, value) => {
      window.localStorage.setItem(scopedKey(key), JSON.stringify(value));
    },
    delete: async (key) => {
      window.localStorage.removeItem(scopedKey(key));
    },
    keys: scopedKeys,
    clear: async () => {
      for (const key of scopedKeys()) {
        window.localStorage.removeItem(prefix + key);
      }
    },
  };
}


function wrapInvokeForDevProof(
  namespace: string,
  backend: ReturnType<typeof createPluginBackendInvoke>,
): ReturnType<typeof createPluginBackendInvoke> {
  if (!import.meta.env.DEV) return backend;
  return {
    invoke<T = unknown>(verb: string, args?: Record<string, unknown>) {
      const wire = `${namespace}.${verb}`;
      if (devForcedFailures.has(wire)) {
        return Promise.reject(
          new Error(`[dev-proof] forced failure for ${wire}`),
        ) as Promise<T>;
      }
      return backend.invoke<T>(verb, args);
    },
  };
}

// --- ctx (provisional P1-8 shim) ----------------------------------------------
// TODO(P1-8/oscar+operator): this is the MINIMAL ctx the surface plane needs to
// activate plugins. oscar's P1-8 replaces the internals (capability-gated
// events, chatPlane, sessions) behind the SAME PluginContext type — plugins
// don't change.
function buildCtx(
  manifest: PluginManifest,
  binds: Binds,
  interop: PluginInteropHandle,
  resolverLifetime: ChatPaneBindingResolverLifetime,
  editorPlane: EditorPlaneContract | undefined,
): PluginContext {
  const namespace = pluginNamespace(manifest.id);
  const reportBackendFailure: PluginFailureReporter = (action, error) =>
    surfaceUserActionError(error, {
      area: "plugins",
      action: `${manifest.id}:${action}`,
      message: `${manifest.name}: ${action} failed`,
      toast: false,
    });
  const declaredSurfaces = new Set(
    (manifest.contributes?.surfaces ?? []).map((surface) => surface.id),
  );
  const declaredSurfaceHeaderRight = new Set(
    (manifest.contributes?.surfaces ?? [])
      .filter((surface) => surface.headerRightControls === true)
      .map((surface) => surface.id),
  );
  const declaredSurfaceHeader = new Set(
    (manifest.contributes?.surfaces ?? [])
      .filter((surface) => surface.header === "descriptor")
      .map((surface) => surface.id),
  );
  const declaredRail = new Set(
    (manifest.contributes?.rail ?? []).map((rail) => rail.id),
  );
  const declaredCommands = new Set(
    (manifest.contributes?.commands ?? []).map((command) => command.id),
  );
  const declaredProjectIntegrations = new Set(
    (manifest.contributes?.projectIntegrations ?? []).map(
      (integration) => integration.id,
    ),
  );
  const declaredReferenceKinds = new Set(
    (manifest.contributes?.referenceKinds ?? []).map((kind) => kind.id),
  );
  const declaredPeeks = new Map(
    (manifest.contributes?.peeks ?? []).map((peek) => [peek.id, peek]),
  );
  const declaredFileEditors = new Set(
    (manifest.contributes?.fileEditors ?? []).filter((editor) => editor.surface === undefined).map((editor) => editor.id),
  );
  const bindErrors: string[] = [];
  const assertDeclared = (plane: string, declared: Set<string>, id: string) => {
    if (!declared.has(id)) {
      bindErrors.push(
        `[plugin-gate] ${manifest.id}: ${plane}.bind(${JSON.stringify(id)})` +
          ` binds an id not declared in the manifest.` +
          ` Declare it under contributes.${plane}.`,
      );
    }
  };
  const ctx: PluginContext & { __bindErrors: string[] } = {
    manifest,
    plugins: interop.api,
    nexus: manifest.id === "lens.nexus" ? nexusObjects() : undefined,
    surfaces: {
      bind: (id, render, rawOptions) => {
        assertDeclared("surfaces", declaredSurfaces, id);
        // Bound fields are read exactly ONCE, here, into a frozen plain
        // snapshot; nothing later (seats, lazy header handles, activation
        // listeners) touches the plugin's object or its getters again.
        const options = snapshotSurfaceBindOptions(rawOptions, (message) =>
          bindErrors.push(
            `[plugin-gate] ${manifest.id}: surfaces.bind(${JSON.stringify(id)})` +
              ` options could not be read: ${message}`,
          ),
        );
        if (options.HeaderRightControls && !declaredSurfaceHeaderRight.has(id)) {
          bindErrors.push(
            `[plugin-gate] ${manifest.id}: surfaces.bind(${JSON.stringify(id)})` +
              ` binds HeaderRightControls but the manifest surface does not` +
              ` declare "headerRightControls": true.`,
          );
        }
        // C36: a header descriptor factory exactly when declared, both ways
        // (the declared-but-unbound direction is checked after activate()).
        if (options.header !== undefined) {
          if (!declaredSurfaceHeader.has(id)) {
            bindErrors.push(
              `[plugin-gate] ${manifest.id}: surfaces.bind(${JSON.stringify(id)})` +
                ` binds a header factory but the manifest surface does not` +
                ` declare "header": "descriptor".`,
            );
          } else if (typeof options.header !== "function") {
            bindErrors.push(
              `[plugin-gate] ${manifest.id}: surfaces.bind(${JSON.stringify(id)})` +
                ` header must be a factory function (instance) => handle.`,
            );
          }
        }
        binds.surfaces.set(id, { Render: render, options });
      },
    },
    rail: {
      bind: (id, render) => {
        assertDeclared("rail", declaredRail, id);
        binds.rail.set(id, render);
      },
    },
    commands: {
      bind: (id, run) => {
        assertDeclared("commands", declaredCommands, id);
        binds.commands.set(id, run);
      },
    },
    projectIntegrations: {
      bind: (id, contribution) => {
        assertDeclared(
          "projectIntegrations",
          declaredProjectIntegrations,
          id,
        );
        binds.projectIntegrations.set(id, contribution);
      },
    },
    references: {
      bind: (id, rawOwner) => {
        if (!declaredReferenceKinds.has(id)) {
          bindErrors.push(
            `[plugin-gate] ${manifest.id}: references.bind(${JSON.stringify(id)})` +
              ` binds an id not declared in the manifest.` +
              ` Declare it under contributes.referenceKinds.`,
          );
          return;
        }
        // Read once into a plain owner; the plugin's object is not read again.
        let owner: ScopedReferenceProvider | null = null;
        try {
          const { index, confirm, subscribe, peek, context, openPeekSession, openChannelPeekSession, peekProvider } = rawOwner;
          const validPeekProvider =
            peekProvider === undefined ||
            (peekProvider !== null &&
              typeof peekProvider === "object" &&
              typeof peekProvider.resolve === "function" &&
              (peekProvider.Body === undefined || typeof peekProvider.Body === "function"));
          if (
            typeof index === "function" &&
            typeof confirm === "function" &&
            (subscribe === undefined || typeof subscribe === "function") &&
            (peek === undefined || typeof peek === "function") &&
            (context === undefined || typeof context === "function") &&
            (openPeekSession === undefined || typeof openPeekSession === "function") &&
            (openChannelPeekSession === undefined || typeof openChannelPeekSession === "function") &&
            validPeekProvider
          ) {
            owner = {
              index: (scope) => index.call(rawOwner, scope),
              confirm: (token, entry, scope) => confirm.call(rawOwner, token, entry, scope),
              ...(subscribe ? { subscribe: (listener: () => void) => subscribe.call(rawOwner, listener) } : {}),
              // The hover peek (read-only, plain data the host cleans and draws as text).
              ...(peek ? { peek: (token: string, entry: ScopedReferenceEntry, scope: ReferenceScope, signal: AbortSignal) => peek.call(rawOwner, token, entry, scope, signal) } : {}),
              // A message's overlay context (read-only, plain data the host cleans).
              ...(context ? { context: (token: string, entry: ScopedReferenceEntry, scope: ReferenceScope, signal: AbortSignal) => context.call(rawOwner, token, entry, scope, signal) } : {}),
              // Live agent peek session (scoped to this activation and surface scope).
              ...(openPeekSession ? { openPeekSession: (token: string, entry: ScopedReferenceEntry, scope: ReferenceScope) => openPeekSession.call(rawOwner, token, entry, scope) } : {}),
              // Live channel peek session (scoped to this activation and surface scope).
              ...(openChannelPeekSession ? { openChannelPeekSession: (token: string, entry: ScopedReferenceEntry, scope: ReferenceScope) => openChannelPeekSession.call(rawOwner, token, entry, scope) } : {}),
              // Shared peek protocol provider.
              ...(peekProvider ? {
                peekProvider: {
                  resolve: (target, scope, signal) => peekProvider.resolve(target, scope, signal),
                  ...(peekProvider.Body ? { Body: peekProvider.Body } : {}),
                },
              } : {}),
            };
          }
        } catch {
          owner = null;
        }
        if (!owner) {
          bindErrors.push(
            `[plugin-gate] ${manifest.id}: references.bind(${JSON.stringify(id)})` +
              ` needs an owner with index(scope) and confirm(token, entry, scope).`,
          );
          return;
        }
        binds.referenceKinds.set(id, owner);
      },
    },
    peeks: {
      bind: (id, rawOwner) => {
        const decl = declaredPeeks.get(id);
        if (!decl) {
          bindErrors.push(
            `[plugin-gate] ${manifest.id}: peeks.bind(${JSON.stringify(id)})` +
              ` binds an id not declared in the manifest.` +
              ` Declare it under contributes.peeks.`,
          );
          return;
        }
        if (binds.peeks.has(id)) {
          bindErrors.push(
            `[plugin-gate] ${manifest.id}: peeks.bind(${JSON.stringify(id)})` +
              ` bound more than once.`,
          );
          return;
        }
        let owner: PeekOwner | null = null;
        try {
          const { confirm, peekProvider, resolveTheme } = rawOwner;
          if (
            peekProvider &&
            typeof peekProvider === "object" &&
            typeof peekProvider.resolve === "function" &&
            (peekProvider.Body === undefined || typeof peekProvider.Body === "function") &&
            (confirm === undefined || typeof confirm === "function") &&
            (resolveTheme === undefined || typeof resolveTheme === "function")
          ) {
            owner = {
              ...(confirm ? { confirm: (t, s) => confirm.call(rawOwner, t, s) } : {}),
              peekProvider: {
                resolve: (t, s, sig) => peekProvider.resolve(t, s, sig),
                ...(peekProvider.Body ? { Body: peekProvider.Body } : {}),
              },
              ...(resolveTheme ? { resolveTheme: (t, v) => resolveTheme.call(rawOwner, t, v) } : {}),
            };
          }
        } catch {
          owner = null;
        }
        if (!owner) {
          bindErrors.push(
            `[plugin-gate] ${manifest.id}: peeks.bind(${JSON.stringify(id)})` +
              ` requires an owner with peekProvider.resolve(target, scope, signal).`,
          );
          return;
        }
        if (decl.mode === "custom" && !owner.peekProvider.Body) {
          bindErrors.push(
            `[plugin-gate] ${manifest.id}: peek "${id}" declares mode "custom" and must supply peekProvider.Body.`,
          );
          return;
        }
        if (decl.mode === "description" && owner.peekProvider.Body) {
          bindErrors.push(
            `[plugin-gate] ${manifest.id}: peek "${id}" declares mode "description" and cannot supply peekProvider.Body.`,
          );
          return;
        }
        binds.peeks.set(id, owner);
      },
    },
    fileEditors: {
      bind: (id, render) => {
        assertDeclared("fileEditors", declaredFileEditors, id);
        if (typeof render !== "function") {
          bindErrors.push(
            `[plugin-gate] ${manifest.id}: fileEditors.bind(${JSON.stringify(id)})` +
              ` requires a React component renderer.`,
          );
          return;
        }
        binds.fileEditors.set(id, render);
      },
    },
    nav: {
      openSettings: (id, section) => {
        const page = manifest.contributes?.settings?.find(item => item.id === id);
        if (!page || (section && !page.sections?.some(item => item.key === section))) return false;
        return openSettingsLink({ pageId: `plugin:${manifest.id}:${id}`, section });
      },
      openSurface: (id, params, placement, paneContextBinding) => {
        // C35 discussion tiles use the qualified surface address from door-symmetry I1.
        const separator = id.indexOf(":");
        const extensionId = separator < 0 ? manifest.id : id.slice(0, separator);
        const surfaceId = separator < 0 ? id : id.slice(separator + 1);
        if (separator >= 0) {
          const capability = `plugin:${extensionId}:open` as const;
          if (!manifest.capabilities.includes(capability)) throw new Error(`Missing capability ${capability}`);
          if (!getExtensionSurface(extensionId, surfaceId) || registeredExtensionIsDisabled(extensionId)) {
            throw new Error(`Surface unavailable: ${id}`);
          }
        }
        const handled = dispatchPluginNavOpenSurface({
          extensionId,
          surfaceId,
          params: (params ?? {}) as Record<string, unknown>,
          placement,
          ...(paneContextBinding ? { paneContextBinding } : {}),
        });
        if (!handled) {
          surfaceUserActionError(
            new Error(`nav.openSurface(${id}) before any plugin UI mounted`),
            {
              area: "plugins",
              action: `${manifest.id}:nav`,
              message: `${manifest.name}: could not open ${id}`,
            },
          );
          return;
        }
      },
    },
    // ONE invoke path (reviewer's P1-8 note): operator's primitive owns wire
    // derivation + verb validation + fail routing. The dev proof seam wraps
    // it (DEV-only) so forced failures stay drivable by the harness.
    backend: wrapInvokeForDevProof(
      namespace,
      wrapInvokeForWireSnapshot(
        namespace,
        createPluginBackendInvoke({
          manifest,
          fail: reportBackendFailure,
        }),
        reportBackendFailure,
      ),
    ),
    storage: manifest.capabilities?.includes("storage")
      ? createPluginStorage(manifest.id)
      : undefined,
    events: createPluginEvents(manifest.capabilities ?? []),
    lanes: createPluginLanes(manifest),
    waitingAgentRequests: manifest.capabilities?.includes("events:hook-requests")
      ? {
          bind(source) {
            if (
              binds.waitingAgentRequests ||
              typeof source?.subscribe !== "function" ||
              typeof source.getSnapshot !== "function"
            ) {
              bindErrors.push(`[plugin-gate] ${manifest.id}: expected one waiting-request source with subscribe and getSnapshot.`);
              return;
            }
            binds.waitingAgentRequests = source;
          },
          bindHealth(source) {
            if (
              binds.agentHealthAlerts ||
              typeof source?.subscribe !== "function" ||
              typeof source.getSnapshot !== "function"
            ) {
              bindErrors.push(`[plugin-gate] ${manifest.id}: expected one agent-health source with subscribe and getSnapshot.`);
              return;
            }
            binds.agentHealthAlerts = source;
          },
        }
      : undefined,
    paletteItems: {
      bind(source) {
        if (
          binds.paletteItems ||
          typeof source?.subscribe !== "function" ||
          typeof source.getSnapshot !== "function"
        ) {
          bindErrors.push(`[plugin-gate] ${manifest.id}: expected one palette-items source with subscribe and getSnapshot.`);
          return;
        }
        binds.paletteItems = source;
      },
    },
    panePicker: {
      bind(id, source) {
        const entry = manifest.contributes?.panePicker?.find((candidate) => candidate.id === id);
        if (!entry?.live || binds.panePicker.has(id) || typeof source?.read !== "function" || typeof source.subscribe !== "function") {
          bindErrors.push(`[plugin-gate] ${manifest.id}: panePicker.bind(${JSON.stringify(id)}) needs one source with read and subscribe, for an entry declared with "live": true.`);
          return;
        }
        binds.panePicker.set(id, source);
      },
    },
    // C13 §1: every resolver is stamped with this plugin and THIS activation,
    // fenced to the plugin's namespace, and lives only as long as the
    // activation's resolver lifetime.
    chatPlane: manifest.capabilities.includes("kernel:chat-plane")
      ? createChatPlaneContract(resolverLifetime)
      : undefined,
    editorPlane,
    terminal: manifest.capabilities?.includes("kernel:terminal")
      ? {
          registerProvider(providerId: string, provider: TerminalProvider) {
            const prefix = `lens.plugins.${namespace}.`;
            if (!providerId.startsWith(prefix)) {
              throw new Error(
                `[plugin-gate] ${manifest.id}: terminal provider ${JSON.stringify(providerId)} ` +
                  `must be under ${JSON.stringify(prefix)}.`,
              );
            }
            return registerTerminalProvider(providerId, provider);
          },
          open(
            binding: TerminalPaneBinding,
            placement?: { title?: string; placement?: "tab" | "split" },
          ) {
            const handled = dispatchTerminalOpen({
              binding,
              placement,
              title: placement?.title,
            });
            if (!handled) {
              surfaceUserActionError(
                new Error("No terminal host is mounted to open the terminal pane."),
                {
                  area: "plugins",
                  action: `${manifest.id}:terminal.open`,
                  message: `${manifest.name}: could not open terminal (no host mounted)`,
                },
              );
            }
          },
        }
      : undefined,
    fail: (action, error) => {
      const plain =
        error && typeof error === "object"
          ? (error as Record<symbol, unknown>)[Symbol.for("lens.plainActionError")] as
              | { message?: string; technicalDetail?: string | null; actionLabel?: string; onAction?: () => void }
              | undefined
          : undefined;
      if (plain && typeof plain.message === "string" && plain.message.trim()) {
        surfaceUserActionError(error, {
          area: "plugins",
          action: `${manifest.id}:${action}`,
          message: plain.message,
          technicalDetail: plain.technicalDetail ?? null,
          ...(plain.actionLabel ? { actionLabel: plain.actionLabel, onAction: plain.onAction } : {}),
        });
        return;
      }
      const technicalAction = /[._]/.test(action) || /^[a-z][a-z0-9]*$/.test(action);
      surfaceUserActionError(error, {
        area: "plugins",
        action: `${manifest.id}:${action}`,
        message: technicalAction
          ? `${manifest.name}: something went wrong.`
          : `${manifest.name}: ${action} failed`,
      });
    },
    __bindErrors: bindErrors,
  };
  return ctx;
}

// Open surfaces can observe idle during unregister and try to wake their old module.
const retiredEntries = new WeakSet<PluginEntries>();

async function ensureActivated(
  manifest: PluginManifest,
  entries: PluginEntries,
): Promise<void> {
  if (retiredEntries.has(entries)) return;
  const current = getActivation(manifest.id);
  if (current.status === "ready" || current.status === "loading") return;
  const generation = {};
  activationGenerations.set(manifest.id, generation);
  const isCurrent = () => activationGenerations.get(manifest.id) === generation;
  // A replaced activation's reference kinds are plain text from now.
  unbindReferenceKinds(manifest.id);
  unbindWaitingRequests(manifest.id);
  unbindPaletteItems(manifest.id);
  unbindPanePicker(manifest.id);
  // A replaced activation (a retry never runs its cleanup) stops serving and
  // admitting resolvers now; this activation gets its own lifetime.
  revokeResolverLifetime(manifest.id);
  retireEditorPlaneLifetime(manifest.id);
  const resolverLifetime = createChatPaneBindingResolverLifetime(manifest.id, generation);
  resolverLifetimes.set(manifest.id, resolverLifetime);
  let editorPlaneLifetime: EditorPlaneLifetime | undefined;
  const retireResolvers = () => {
    revokeResolverLifetime(manifest.id, resolverLifetime);
    if (editorPlaneLifetime) {
      retireEditorPlaneLifetime(manifest.id, editorPlaneLifetime);
    }
  };
  const interop = createPluginInteropHandle(manifest);
  interopHandles.set(manifest.id, interop);
  let plugin: LensPlugin | undefined;
  let moduleSettled = false;
  let cleanupRequested = false;
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = (): Promise<void> => {
    cleanupRequested = true;
    if (!moduleSettled || !plugin) return Promise.resolve();
    if (cleanupPromise) return cleanupPromise;
    const owner = plugin;
    cleanupPromise = Promise.resolve().then(() => owner.deactivate?.()).catch(error => {
      surfaceUserActionError(error, { area: "plugins", action: `${manifest.id}:deactivate`, message: "Plugin cleanup failed", toast: false });
    });
    // A same-object successor waits for this cleanup, whichever path ran it.
    trackPluginWork(manifest.id, owner, cleanupPromise);
    return cleanupPromise;
  };
  activationCleanups.set(manifest.id, cleanup);
  // This run's activation phase (activate + any host cleanup after it).
  let finishRun: () => void = () => undefined;
  const runFinished = new Promise<void>((resolve) => {
    finishRun = resolve;
  });
  setActivation(manifest.id, { status: "loading" });
  const binds: Binds = {
    surfaces: new Map(),
    rail: new Map(),
    commands: new Map(),
    projectIntegrations: new Map(),
    referenceKinds: new Map(),
    peeks: new Map(),
    fileEditors: new Map(),
    panePicker: new Map(),
  };
  try {
    const loader = entries[manifest.id];
    if (!loader) {
      throw new Error(
        `[plugin-gate] ${manifest.id}: frontend entry not found.` +
          ` Add plugins/${manifest.id}/ui/index.tsx with a default LensPlugin export.`,
      );
    }
    const wantsEditorPlane = manifest.capabilities.includes("kernel:editor-plane");
    const [module, editorPlaneMod] = await Promise.all([
      loader(),
      wantsEditorPlane ? import("./editor-plane") : Promise.resolve(null),
    ]);
    if (!isCurrent()) { retireResolvers(); return; }
    let editorPlane: EditorPlaneContract | undefined;
    if (editorPlaneMod) {
      editorPlaneLifetime = editorPlaneMod.createEditorPlaneLifetime(manifest.id);
      editorPlaneLifetimes.set(manifest.id, editorPlaneLifetime);
      editorPlane = editorPlaneMod.createEditorPlaneContract(editorPlaneLifetime);
    }
    // Read once; the same object is activated and published as ready.
    const activePlugin = module.default;
    // Earlier work of this SAME plugin object finishes before activate().
    const earlier = pendingWorkOfPlugin(manifest.id, activePlugin);
    trackPluginWork(manifest.id, activePlugin, runFinished);
    if (earlier) {
      const outcome = await waitForPredecessor(earlier);
      // A superseded waiter publishes nothing.
      if (!isCurrent()) { retireResolvers(); return; }
      if (outcome === "expired") {
        // This run never activated: nothing of it is cleaned up and the
        // predecessor is not cancelled. Its late completion cannot resume
        // this run, and it is no longer current, so it publishes nothing.
        retireResolvers();
        void interop.retire({ failed: true }).catch(() => undefined);
        console.error(`[plugin-gate] ${manifest.id}: ${PREDECESSOR_BUSY_MESSAGE}`);
        setActivation(manifest.id, { status: "error", error: PREDECESSOR_BUSY_MESSAGE });
        return;
      }
    }
    plugin = activePlugin;
    const ctx = buildCtx(manifest, binds, interop, resolverLifetime, editorPlane);
    try {
      await activePlugin.activate(ctx);
    } finally {
      moduleSettled = true;
      if (cleanupRequested) await cleanup();
    }
    if (!isCurrent()) { retireResolvers(); await cleanup(); return; }
    const errors = (ctx as PluginContext & { __bindErrors: string[] })
      .__bindErrors;
    // Cross-check the other direction: declared surfaces/rail must be bound.
    for (const surface of manifest.contributes?.surfaces ?? []) {
      if (!binds.surfaces.has(surface.id)) {
        errors.push(
          `[plugin-gate] ${manifest.id}: surface "${surface.id}" is declared` +
            ` in the manifest but activate() never bound it.` +
            ` Call ctx.surfaces.bind(${JSON.stringify(surface.id)}, Render).`,
        );
      }
      if (
        surface.headerRightControls === true &&
        !binds.surfaces.get(surface.id)?.options.HeaderRightControls
      ) {
        errors.push(
          `[plugin-gate] ${manifest.id}: surface "${surface.id}" declares` +
            ` headerRightControls but activate() did not bind one.` +
            ` Pass { HeaderRightControls } to ctx.surfaces.bind(${JSON.stringify(surface.id)}, Render, options).`,
        );
      }
    }
    for (const surface of manifest.contributes?.surfaces ?? []) {
      if (
        surface.header === "descriptor" &&
        binds.surfaces.has(surface.id) &&
        binds.surfaces.get(surface.id)?.options.header === undefined
      ) {
        errors.push(
          `[plugin-gate] ${manifest.id}: surface "${surface.id}" declares` +
            ` "header": "descriptor" but activate() did not bind a header factory.` +
            ` Pass { header } to ctx.surfaces.bind(${JSON.stringify(surface.id)}, Render, options).`,
        );
      }
    }
    for (const rail of manifest.contributes?.rail ?? []) {
      if (!binds.rail.has(rail.id)) {
        errors.push(
          `[plugin-gate] ${manifest.id}: rail "${rail.id}" is declared but` +
            ` never bound. Call ctx.rail.bind(${JSON.stringify(rail.id)}, Render).`,
        );
      }
    }
    for (const integration of manifest.contributes?.projectIntegrations ?? []) {
      if (!binds.projectIntegrations.has(integration.id)) {
        errors.push(
          `[plugin-gate] ${manifest.id}: project integration "${integration.id}" is declared` +
            ` in the manifest but activate() never bound it.` +
            ` Call ctx.projectIntegrations.bind(${JSON.stringify(integration.id)}, contribution).`,
        );
      }
    }
    for (const kind of manifest.contributes?.referenceKinds ?? []) {
      if (!binds.referenceKinds.has(kind.id)) {
        errors.push(
          `[plugin-gate] ${manifest.id}: reference kind "${kind.id}" is declared` +
            ` in the manifest but activate() never bound it.` +
            ` Call ctx.references.bind(${JSON.stringify(kind.id)}, owner).`,
        );
      }
    }
    for (const peek of manifest.contributes?.peeks ?? []) {
      const hasDirect = binds.peeks.has(peek.id);
      const refOwner = binds.referenceKinds.get(peek.referenceKind ?? peek.id);
      const hasRefProvider = Boolean(refOwner?.peekProvider);
      if (hasDirect && hasRefProvider) {
        errors.push(
          `[plugin-gate] ${manifest.id}: peek "${peek.id}" was bound through both ctx.peeks.bind and ctx.references.bind. Bind each peek once.`,
        );
      } else if (!hasDirect && !hasRefProvider) {
        errors.push(
          `[plugin-gate] ${manifest.id}: peek "${peek.id}" is declared in the manifest but activate() never bound it.` +
            ` Call ctx.peeks.bind(${JSON.stringify(peek.id)}, owner) or supply peekProvider on ctx.references.bind.`,
        );
      } else if (hasRefProvider && refOwner?.peekProvider) {
        if (peek.mode === "custom" && !refOwner.peekProvider.Body) {
          errors.push(
            `[plugin-gate] ${manifest.id}: peek "${peek.id}" declares mode "custom" and must supply peekProvider.Body.`,
          );
        } else if (peek.mode === "description" && refOwner.peekProvider.Body) {
          errors.push(
            `[plugin-gate] ${manifest.id}: peek "${peek.id}" declares mode "description" and cannot supply peekProvider.Body.`,
          );
        }
      }
    }
    for (const editor of manifest.contributes?.fileEditors ?? []) {
      if (editor.surface === undefined && !binds.fileEditors.has(editor.id)) {
        errors.push(
          `[plugin-gate] ${manifest.id}: file editor "${editor.id}" is declared` +
            ` in the manifest but activate() never bound it.` +
            ` Call ctx.fileEditors?.bind(${JSON.stringify(editor.id)}, Render).`,
        );
      }
    }
    if (errors.length > 0) throw new Error(errors.join("\n"));
    // Local declaration gates apply even when no interop host is needed.
    interop.validateBindings();
    // Ordinary plugins do not require an interop host merely to render.
    if (manifest.interop || manifest.capabilities.some(capability => capability === "plugins:invoke" || capability === "plugins:discover")) {
      await interop.activate();
    }
    if (!isCurrent()) { retireResolvers(); await cleanup(); return; }
    if (binds.waitingAgentRequests) {
      const unbind = registerWaitingAgentSource(binds.waitingAgentRequests, (error) =>
        surfaceUserActionError(error, {
          area: "plugins",
          action: `${manifest.id}:waitingAgentRequests`,
          message: `${manifest.name}: could not read waiting requests`,
          toast: false,
        }),
      );
      if (!isCurrent()) { unbind(); retireResolvers(); await cleanup(); return; }
      waitingRequestBindings.set(manifest.id, unbind);
    }
    if (binds.agentHealthAlerts) {
      const unbind = registerAgentHealthSource(binds.agentHealthAlerts, (error) =>
        surfaceUserActionError(error, {
          area: "plugins",
          action: `${manifest.id}:agentHealthAlerts`,
          message: `${manifest.name}: could not read agent health`,
          toast: false,
        }),
      );
      if (!isCurrent()) { unbind(); retireResolvers(); await cleanup(); return; }
      // Released with the waiting requests: one attention binding per plugin.
      const previous = waitingRequestBindings.get(manifest.id);
      waitingRequestBindings.set(manifest.id, () => {
        try { previous?.(); } finally { unbind(); }
      });
    }
    if (binds.paletteItems) {
      const unbind = registerPaletteItemSource(manifest.id, binds.paletteItems, (error) =>
        surfaceUserActionError(error, {
          area: "plugins",
          action: `${manifest.id}:paletteItems`,
          message: `${manifest.name}: could not read command palette items`,
          toast: false,
        }),
      );
      if (!isCurrent()) { unbind(); retireResolvers(); await cleanup(); return; }
      paletteItemBindings.set(manifest.id, unbind);
    }
    // Registration was admitted while activating; backing is served from here.
    resolverLifetime.markReady();
    setActivation(manifest.id, { status: "ready", binds, plugin: activePlugin });
    // Its reference kinds and peeks resolve from here, for this activation only.
    if (isCurrent()) {
      bindReferenceKinds(manifest, binds.referenceKinds, isCurrent);
      bindManifestPeeks(manifest, binds.peeks, binds.referenceKinds, isCurrent);
      bindPanePicker(manifest.id, binds.panePicker);
    }
  } catch (error) {
    // Close resolver admission and use before any plugin cleanup is awaited.
    retireResolvers();
    if (isCurrent()) {
      unregisterPluginPeeks(manifest.id);
      unbindWaitingRequests(manifest.id);
      unbindPaletteItems(manifest.id);
      unbindPanePicker(manifest.id);
    }
    const retirement = interop.retire({ failed: isCurrent() }).catch(() => undefined);
    await cleanup();
    await retirement;
    if (!isCurrent()) return;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[plugin-gate] ${manifest.id}: activation failed`, error);
    setActivation(manifest.id, { status: "error", error: message });
  } finally {
    finishRun();
  }
}

async function deactivateManifestPlugin(pluginId: string): Promise<void> {
  activationGenerations.delete(pluginId);
  // Synchronously, before the plugin's (possibly held) cleanup is awaited.
  revokeResolverLifetime(pluginId);
  retireEditorPlaneLifetime(pluginId);
  unregisterPluginPeeks(pluginId);
  unbindReferenceKinds(pluginId);
  unbindWaitingRequests(pluginId);
  unbindPaletteItems(pluginId);
  unbindPanePicker(pluginId);
  const interop = interopHandles.get(pluginId);
  interopHandles.delete(pluginId);
  const cleanup = activationCleanups.get(pluginId);
  activationCleanups.delete(pluginId);
  try {
    const retirement = interop?.retire().catch(error => {
      // The scoped handle is already retired locally. A lost/replaced host lease
      // must not prevent plugin resources and contribution seats from unloading.
      surfaceUserActionError(error, { area: "plugins", action: `${pluginId}:interop-retire`, message: "Plugin interface retirement could not be confirmed", toast: false });
    });
    await cleanup?.();
    await retirement;
  } finally {
    if (!activationGenerations.has(pluginId)) {
      activations.delete(pluginId);
      publishPluginActivation(pluginId, { status: "idle" });
      for (const listener of listeners) listener();
    }
  }
}


// --- DEV-ONLY proof seam (editor's acceptance ask; never ships) -------------------
// window.__lensPluginProof lets operator's harness drive the two remaining Wave-1
// acceptance items without monkey-patching the frozen lensElectron bridge:
//   forceBackendFailure -> proves ctx.fail -> toast + no-blank
//   disable/enablePlugin -> proves namespace unload/reload (FE lifecycle;
//     backend wire lifecycle is a wave-2 item and flagged as such)
//   manifestSourceMarker -> deterministic manifest-fed-vs-bundled assert
const devForcedFailures = new Set<string>();
const registeredManifests = new Map<
  string,
  { manifest: PluginManifest; entries: PluginEntries }
>();
export function getRegisteredPluginManifest(pluginId: string): PluginManifest | undefined {
  return registeredManifests.get(pluginId)?.manifest;
}

/** Start authenticated hook-request listeners with the main workbench. */
export function useHookRequestPluginActivation(enabled: boolean): void {
  const revision = useSyncExternalStore(
    subscribeRegisteredExtensions,
    registeredExtensionsRevision,
    registeredExtensionsRevision,
  );
  useEffect(() => {
    if (!enabled) return;
    for (const { id } of listRegisteredExtensions()) {
      const entry = registeredManifests.get(id);
      if (
        entry?.manifest.capabilities?.includes("events:hook-requests") &&
        !registeredExtensionIsDisabled(id) &&
        getActivation(id).status === "idle"
      ) {
        void ensureActivated(entry.manifest, entry.entries);
      }
    }
  }, [enabled, revision]);
}

let lastRegistrationResult: RegisterManifestPluginsResult | null = null;

function installDevProofSeam(): void {
  if (!import.meta.env.DEV || typeof window === "undefined") return;
  (window as unknown as Record<string, unknown>).__lensPluginProof = {
    forceBackendFailure(wire: string, on = true): void {
      if (on) devForcedFailures.add(wire);
      else devForcedFailures.delete(wire);
    },
    async disablePlugin(pluginId: string): Promise<boolean> {
      if (isCoreModuleId(pluginId)) {
        console.warn(`[lens.core] refusing to disable core module "${pluginId}"`);
        return false;
      }
      if (!registeredManifests.has(pluginId)) return false;
      setRegisteredExtensionDisabled(pluginId, true);
      await unregisterExtension(pluginId);
      activations.delete(pluginId);
      for (const listener of listeners) listener();
      return true;
    },
    enablePlugin(pluginId: string): boolean {
      const entry = registeredManifests.get(pluginId);
      if (!entry) return false;
      setRegisteredExtensionDisabled(pluginId, false);
      const result = registerManifestPlugins({
        manifests: [
          {
            pluginId,
            folder: pluginId,
            manifest: entry.manifest,
            error: null,
          },
        ],
        entries: entry.entries,
      });
      return result.registered.includes(pluginId);
    },
    get manifestSourceMarker(): {
      registered: string[];
      failed: { pluginId: string; error: string }[];
    } | null {
      return lastRegistrationResult;
    },
    /** LIVE registry state (not history): manifest-fed plugin ids currently
     * registered — disable drops the id, enable re-adds it (operator's 4th
     * acceptance check needs the round-trip observable). */
    get railDebug(): unknown {
      // DEV diagnosis: what the rail-slot resolver would see right now.
      return {
        railContributions: listRegisteredExtensions().flatMap((extension) =>
          extension.rail.map((rail) => ({
            extensionId: extension.id,
            railId: rail.id,
            surfaceId: rail.surfaceId,
          })),
        ),
      };
    },
    get activePluginIds(): string[] {
      return listRegisteredExtensions()
        .map((extension) => extension.id)
        .filter((id) => registeredManifests.has(id));
    },
  };
}

// --- fail-loud panel (invariant #3: surfaced failures, never silent) ----------
function GateErrorPanel({ pluginId, error }: { pluginId: string; error: string }) {
  return (
    <div
      role="alert"
      data-testid="plugin-gate-error"
      style={{
        margin: 16, padding: "14px 16px", borderRadius: 10,
        border: "1px solid rgba(217,119,87,.45)",
        background: "rgba(217,119,87,.08)",
        color: "#e8926f", fontSize: 12.5, whiteSpace: "pre-wrap",
        fontFamily: "var(--lens-font-mono, monospace)", overflow: "auto",
      }}
    >
      {`plugin "${pluginId}" failed its gate\n\n${error}`}
    </div>
  );
}

function useActivation(
  manifest: PluginManifest,
  entries: PluginEntries,
): Activation {
  const activation = useSyncExternalStore(subscribeActivation, () =>
    getActivation(manifest.id),
  );
  useEffect(() => {
    if (activation.status === "idle") void ensureActivated(manifest, entries);
  }, [activation.status, manifest, entries]);
  return activation;
}

export { readSeatedSurfaces, useSeatedSurfaces, type SeatedSurface, type SeatedSurfaceProps };

const seatedSurfaces = new WeakMap<PluginManifest, Map<string, SeatedSurface>>();
let seatedRead: { revision: number; bySeat: Map<SurfaceSeat, readonly SeatedSurface[]> } | null = null;

function seatedSurfaceOf(entry: { manifest: PluginManifest; entries: PluginEntries }, surface: PluginSurfaceContribution): SeatedSurface {
  const { manifest, entries } = entry;
  const known = seatedSurfaces.get(manifest) ?? new Map<string, SeatedSurface>();
  seatedSurfaces.set(manifest, known);
  const found = known.get(surface.id);
  if (found) return found;
  function Render({ params }: SeatedSurfaceProps) {
    const activation = useActivation(manifest, entries);
    if (activation.status === "error") {
      // A whole tab has room to say what is wrong. A mark or a card stays as it is without the plugin.
      return surface.seat === "ticket-tab" ? <GateErrorPanel pluginId={manifest.id} error={activation.error} /> : null;
    }
    const Bound = activation.status === "ready" ? activation.binds.surfaces.get(surface.id)?.Render : undefined;
    return Bound ? <Bound active params={params} updateParams={() => {}} /> : null;
  }
  const seated = { pluginId: manifest.id, surfaceId: surface.id, label: surface.label, showsNotes: surface.showsNotes ?? [], Render };
  known.set(surface.id, seated);
  return seated;
}

/** What plugins that are on bring to a place of another page, in the order of their ids.
 * A plugin whose required plugin is off brings nothing. The same array until a plugin comes or goes. */
function readManifestSeatedSurfaces(seat: SurfaceSeat): readonly SeatedSurface[] {
  const revision = registeredExtensionsRevision();
  if (seatedRead?.revision !== revision) seatedRead = { revision, bySeat: new Map() };
  const read = seatedRead!.bySeat.get(seat);
  if (read) return read;
  const next = listRegisteredExtensions().flatMap(({ id }) => {
    const entry = registeredManifests.get(id);
    if (!entry || [id, ...(entry.manifest.requires ?? [])].some(registeredExtensionIsDisabled)) return [];
    return (entry.manifest.contributes?.surfaces ?? []).filter((surface) => surface.seat === seat).map((surface) => seatedSurfaceOf(entry, surface));
  }).sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  seatedRead!.bySeat.set(seat, next);
  return next;
}

registerSeatedSurfaceReader(readManifestSeatedSurfaces);

// --- lazy wrappers -------------------------------------------------------------
function makeLazySurface(
  manifest: PluginManifest,
  surfaceId: string,
  entries: PluginEntries,
): ComponentType<ExtensionSurfaceRenderProps> {
  return function ManifestSurface(props: ExtensionSurfaceRenderProps) {
    const activation = useActivation(manifest, entries);
    const handedFile = useHandedFile(manifest.id, surfaceId);
    usePhoneLoading(activation.status === "idle" || activation.status === "loading");
    if (activation.status === "error") {
      return <GateErrorPanel pluginId={manifest.id} error={activation.error} />;
    }
    if (activation.status !== "ready") {
      return typeof document !== "undefined" && document.documentElement.dataset.lensMobile
        ? <div role="status">Opening {manifest.name}…</div> : <SurfacePending />;
    }
    const binding = activation.binds.surfaces.get(surfaceId);
    if (!binding) return null; // unreachable: unbound-declared fails activation
    const regionId = props.contract?.chrome?.regionId ?? props.pane?.slot ?? "main";
    const inMain =
      regionId === "main" &&
      props.contract?.chrome?.frame !== "floating" &&
      props.contract?.chrome?.frame !== "native";
    const surfaceInstanceId =
      props.contract?.identity?.surfaceId ?? props.pane?.surfaceId ?? props.pane?.id;
    return (
      <binding.Render
        {...(surfaceInstanceId ? { surfaceInstanceId } : {})}
        params={(props.pane.params ?? {}) as Params}
        {...(props.pane.chatBinding !== undefined
          ? { chatBinding: props.pane.chatBinding }
          : {})}
        {...(props.pane.paneContextBinding !== undefined
          ? { paneContextBinding: props.pane.paneContextBinding }
          : {})}
        {...(props.pane.contextScopeBinding !== undefined
          ? { contextScopeBinding: props.pane.contextScopeBinding }
          : {})}
        active={Boolean(props.pane.active)}
        {...(handedFile && props.pane.active ? { handedFile } : {})}
        inMain={inMain}
        updateParams={(next, options) =>
          props.updateParams(next as Record<string, unknown>, options)
        }
        {...(props.contract?.actions?.canClose === true &&
        typeof props.contract?.actions?.close === "function"
          ? { close: () => props.contract.actions.close() }
          : {})}
      />
    );
  };
}

function makeLazySurfaceHeaderRightControls(
  manifest: PluginManifest,
  surfaceId: string,
  entries: PluginEntries,
): ComponentType<ExtensionHeaderControlsProps> {
  return function ManifestSurfaceHeaderRightControls(
    props: ExtensionHeaderControlsProps,
  ) {
    const activation = useActivation(manifest, entries);
    if (activation.status !== "ready") return null;
    const HeaderRightControls = activation.binds.surfaces.get(surfaceId)?.options
      .HeaderRightControls;
    if (!HeaderRightControls) return null;
    return <HeaderRightControls {...props} />;
  };
}

/**
 * C36: the manifest surface's header descriptor factory, reachable before
 * activation. The host calls it from a committed effect once per pane instance
 * and params generation; the returned handle follows the CURRENT ready
 * activation. Each time the activation changes (ready, deactivated, retried)
 * the previous provider handle is unsubscribed and disposed exactly once and
 * its notifications are fenced; a new one is created from the new binding.
 * Provider throws stay inside this handle (the host isolates the rest).
 */
/** Read the plugin's bind options once into a frozen plain record. */
function snapshotSurfaceBindOptions(
  raw: SurfaceBindOptions | undefined,
  fail: (message: string) => void,
): SurfaceBindOptions {
  if (raw === undefined || raw === null) return Object.freeze({});
  try {
    const HeaderRightControls = raw.HeaderRightControls;
    const header = raw.header;
    return Object.freeze({
      ...(HeaderRightControls !== undefined ? { HeaderRightControls } : {}),
      ...(header !== undefined ? { header } : {}),
    });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
    return Object.freeze({});
  }
}

function makeLazySurfaceHeader(
  manifest: PluginManifest,
  surfaceId: string,
  entries: PluginEntries,
): SurfaceHeaderFactory {
  return (instance) => {
    type Inner = {
      activation: Activation & { status: "ready" };
      handle: CapturedHeaderHandle | null;
      unsubscribe: unknown;
      failed: boolean;
      raw: unknown;
      snapshot: SurfaceHeaderDescriptor | null;
    };
    const UNREAD = Symbol("unread");
    let inner: Inner | null = null;
    let disposed = false;
    const listeners = new Set<() => void>();
    const emit = () => {
      for (const listener of [...listeners]) listener();
    };
    // The exact captured record of THIS activation; checked after each
    // contained provider step (surfaceHeaderProviderStep.ts).
    const liveFor = (record: Inner) => () =>
      inner === record && !disposed && isCurrentActivation(manifest.id, record.activation);
    const retireInner = () => {
      const current = inner;
      inner = null;
      if (!current) return;
      // Provider cleanups, once each; nothing is adopted after them.
      cleanUpOnce(current.unsubscribe);
      cleanUpOnce(current.handle?.dispose);
    };
    const rebind = () => {
      if (disposed) return;
      const activation = getActivation(manifest.id);
      const ready =
        activation.status === "ready" && isCurrentActivation(manifest.id, activation)
          ? activation
          : null;
      if (inner && inner.activation === ready) return;
      if (!inner && !ready) return;
      retireInner();
      // The bound options were snapshotted once at bind: plain host data.
      const bound = ready?.binds.surfaces.get(surfaceId)?.options.header;
      if (ready && typeof bound === "function") {
        const record: Inner = {
          activation: ready,
          handle: null,
          unsubscribe: null,
          failed: false,
          raw: UNREAD,
          snapshot: null,
        };
        inner = record;
        const live = liveFor(record);
        // Retirement-safe acquisition: a contained step (the factory call,
        // the capture transaction reading the handle's methods once, the
        // subscribe call) can retire this record, e.g. by an activation
        // retry. The record is checked after each step, before adoption and
        // before the next ordinary call; late resources are cleaned once and
        // never attached; the successor record is never touched.
        const made = providerStep(live, () => bound(instance));
        if (!made.current) {
          disposeLateHeaderHandle(made.value);
          return;
        }
        if (!made.ok) {
          record.failed = true;
          emit();
          return;
        }
        const produced = made.value;
        const captured = providerStep(live, () => captureHeaderHandle(produced));
        if (!captured.current) {
          cleanUpOnce(captured.value?.dispose);
          return;
        }
        record.handle = captured.ok ? captured.value : null;
        if (!record.handle?.usable) {
          record.failed = true;
          emit();
          return;
        }
        const handle = record.handle;
        const subscribed = providerStep(live, () =>
          handle.subscribe(() => {
            if (inner === record && !disposed) emit();
          }),
        );
        if (!subscribed.current) {
          // retireInner already disposed the attached handle.
          cleanUpOnce(subscribed.value);
          return;
        }
        if (!subscribed.ok) record.failed = true;
        else record.unsubscribe = subscribed.value;
      }
      emit();
    };
    // Runs inside the SHARED activation listener loop: it must never throw,
    // or one header handle would break every other plugin's activation.
    const bind = () => {
      try {
        rebind();
      } catch {
        retireInner();
      }
    };
    let unsubscribeActivation: () => void = () => undefined;
    try {
      unsubscribeActivation = subscribeActivation(bind);
      if (getActivation(manifest.id).status === "idle") void ensureActivated(manifest, entries);
      bind();
    } catch (error) {
      // Construction failed: leave nothing installed, then let the host see
      // the throw (it treats the descriptor as absent).
      disposed = true;
      unsubscribeActivation();
      retireInner();
      throw error;
    }
    return {
      // Two contained steps, each checked before its result is used: the
      // provider's getSnapshot call, then the validation transaction (each
      // field of the returned descriptor read once into a frozen copy). A
      // value produced while its activation retired is never returned. The
      // result is a frozen plain descriptor, so the host's own validation
      // runs no provider code.
      getSnapshot: () => {
        const record = inner;
        if (!record || record.failed || !record.handle?.usable) return null;
        const live = liveFor(record);
        const handle = record.handle;
        const got = providerStep(live, () => handle.getSnapshot());
        if (!got.current || !got.ok) return null;
        if (got.value === record.raw) return record.snapshot;
        const raw = got.value;
        const checked = providerStep(live, () => validateSurfaceHeaderDescriptor(raw));
        if (!checked.current) return null;
        record.raw = raw;
        record.snapshot = checked.ok ? checked.value : null;
        return record.snapshot;
      },
      subscribe: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        try {
          unsubscribeActivation();
        } finally {
          retireInner();
          listeners.clear();
        }
      },
    };
  };
}

/** A handle that arrived after its record retired: read `dispose` once and call it. */
function disposeLateHeaderHandle(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  let dispose: unknown;
  try {
    dispose = (value as { dispose?: unknown }).dispose;
  } catch {
    return;
  }
  cleanUpOnce(dispose, value);
}

function makeLazyRail(
  manifest: PluginManifest,
  railId: string,
  entries: PluginEntries,
): ComponentType<ExtensionRailRenderProps> {
  return function ManifestRail(props: ExtensionRailRenderProps) {
    const activation = useActivation(manifest, entries);
    if (activation.status === "error") {
      return <GateErrorPanel pluginId={manifest.id} error={activation.error} />;
    }
    if (activation.status !== "ready") return null;
    const Render = activation.binds.rail.get(railId);
    if (!Render) return null;
    return <Render params={(props.activePane?.params ?? {}) as Params} />;
  };
}

function makeLazyFileEditor(
  manifest: PluginManifest,
  editorId: string,
  entries: PluginEntries,
): ComponentType<SeatedFileEditorProps> {
  return function ManifestFileEditor(props: SeatedFileEditorProps) {
    const activation = useActivation(manifest, entries);
    if (activation.status === "error") {
      return <GateErrorPanel pluginId={manifest.id} error={activation.error} />;
    }
    if (activation.status !== "ready") return null;
    const Render = activation.binds.fileEditors.get(editorId);
    if (!Render) return null;
    return <Render {...props} />;
  };
}

// --- runtime link write fence -------------------------------------------------
// A ready activation is current while it is still the plugin's published
// activation and its generation has not been dropped by deactivation.
function isCurrentActivation(pluginId: string, activation: Activation): boolean {
  return getActivation(pluginId) === activation && activationGenerations.has(pluginId);
}

function retiredRuntimeLinkCall(committed: boolean): RuntimeLinkRefusal {
  return Object.freeze({
    status: "refused",
    code: "retired",
    committed,
    message: committed
      ? "The link was written, but the plugin was reloaded or turned off before the result returned."
      : "The plugin was reloaded or turned off; this link action is no longer valid.",
  });
}

/**
 * Wraps the host's writer for one ready activation. Checked before the call
 * and again before returning: a stale callback never reaches the host, and a
 * late result keeps only its commit disposition, not its provider data.
 */
function fenceRuntimeLinkActions(
  actions: ProjectRuntimeLinkActions,
  isCurrent: () => boolean,
): ProjectRuntimeLinkActions {
  // Caller-supplied fields are read exactly once, HERE, into a plain
  // getter-free snapshot; only then is the activation checked. The host reads
  // that snapshot, checks its project visit and dispatches to storage in the
  // same synchronous turn (`call` runs before this function's first await),
  // so no plugin code can retire the activation between the last check and
  // the storage call.
  const run = async <T,>(
    extract: () => T,
    call: (snapshot: T) => Promise<RuntimeLinkResult>,
  ): Promise<RuntimeLinkResult> => {
    let snapshot: T;
    try {
      snapshot = extract();
    } catch {
      return Object.freeze({
        status: "refused",
        code: "invalid",
        message: "The link request could not be read.",
      });
    }
    if (!isCurrent()) return retiredRuntimeLinkCall(false);
    let result: RuntimeLinkResult;
    try {
      result = await call(snapshot);
    } catch {
      result = Object.freeze({
        status: "refused",
        code: "unknown",
        message: "The outcome of the link request is unknown.",
      });
    }
    if (isCurrent()) return result;
    if (result.status === "committed") return retiredRuntimeLinkCall(true);
    if (result.code === "retired" || result.code === "unknown") return result;
    return retiredRuntimeLinkCall(false);
  };
  return Object.freeze({
    add: (input) => run(() => snapshotAddInput(input), (snapshot) => actions.add(snapshot)),
    remove: (input) => run(() => snapshotRemoveInput(input), (snapshot) => actions.remove(snapshot)),
  });
}

/** Reads each known add field once; anything that is not an object passes through for the host to refuse. */
function snapshotAddInput(raw: unknown): ProjectRuntimeLinkAddInput {
  if (typeof raw !== "object" || raw === null) return raw as ProjectRuntimeLinkAddInput;
  const input = raw as Record<string, unknown>;
  const kind = input.kind;
  const source = input.source;
  const targetId = input.targetId;
  const role = input.role;
  const metadata = input.metadata;
  const metadataCopy =
    typeof metadata === "object" && metadata !== null && !Array.isArray(metadata)
      ? Object.freeze(Object.fromEntries(Object.entries(metadata)))
      : metadata;
  return Object.freeze({
    kind,
    source,
    targetId,
    ...(role !== undefined ? { role } : {}),
    ...(metadata !== undefined ? { metadata: metadataCopy } : {}),
  }) as unknown as ProjectRuntimeLinkAddInput;
}

// C35 open seat: bounds on a provider's open target params.
const MAX_OPEN_TARGET_PARAMS = 32;
const MAX_OPEN_TARGET_PARAM_KEY_LENGTH = 64;
const MAX_OPEN_TARGET_PARAM_VALUE_LENGTH = 4096;

type ProviderOpenRead =
  | { ok: true; target: ProjectIntegrationOpenTarget }
  | { ok: false; reason: string };

/**
 * Reads a provider's open result into host-owned plain values: each field
 * exactly once, params by one key enumeration and one read per key. The
 * provider's object is not kept. Throws propagate to the caller's containment.
 */
function readProviderOpenTarget(raw: unknown): ProviderOpenRead {
  if (typeof raw !== "object" || raw === null) {
    return { ok: false, reason: "returned no target" };
  }
  const source = raw as Record<string, unknown>;
  const extensionId = source.extensionId;
  const surfaceId = source.surfaceId;
  const params = source.params;
  const title = source.title;
  const chatBinding = source.chatBinding;
  if (typeof extensionId !== "string" || typeof surfaceId !== "string") {
    return { ok: false, reason: "returned a target without string extensionId and surfaceId" };
  }
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    return { ok: false, reason: "returned a target whose params are not an object" };
  }
  const keys = Object.keys(params);
  if (keys.length > MAX_OPEN_TARGET_PARAMS) {
    return { ok: false, reason: `returned more than ${MAX_OPEN_TARGET_PARAMS} params` };
  }
  const entries: Array<[string, string]> = [];
  for (const key of keys) {
    if (!key || key.length > MAX_OPEN_TARGET_PARAM_KEY_LENGTH) {
      return { ok: false, reason: "returned a param with an empty or over-long name" };
    }
    const value = (params as Record<string, unknown>)[key];
    if (typeof value !== "string") {
      return { ok: false, reason: "returned a non-string param" };
    }
    if (value.length > MAX_OPEN_TARGET_PARAM_VALUE_LENGTH) {
      return { ok: false, reason: "returned an over-long param value" };
    }
    entries.push([key, value]);
  }
  // The existing title rule (plain, bounded text; unusable means none).
  const boundedTitle = projectIntegrationTitle(title);
  // Side target: copied once into bounded plain values (C35 side-chat unit).
  let boundedBinding: ProjectIntegrationOpenTarget["chatBinding"];
  if (chatBinding !== undefined) {
    const copied = copyBoundedChatBinding(chatBinding);
    if (!copied.ok) return { ok: false, reason: copied.reason };
    boundedBinding = copied.binding;
  }
  return {
    ok: true,
    target: {
      extensionId,
      surfaceId,
      params: Object.fromEntries(entries),
      ...(boundedTitle ? { title: boundedTitle } : {}),
      ...(boundedBinding ? { chatBinding: boundedBinding } : {}),
    },
  };
}

/**
 * The binding's resolver must be registered, ready and stamped by the host
 * with THIS plugin and its current activation (C13 §1); read from the
 * registry only, never by calling the resolver.
 */
function resolverOwnedByCurrentActivation(pluginId: string, resolverId: string): boolean {
  const registration = getChatPaneBindingResolverRegistration(resolverId);
  return (
    registration !== null &&
    registration.ready &&
    registration.owner?.pluginId === pluginId &&
    registration.owner.activation === activationGenerations.get(pluginId)
  );
}

function chatRefusal(
  request: ProjectSideOpenRequest,
  restorable: readonly string[] | undefined,
): Extract<ProjectSideOpenOutcome, { status: "refused" }> | null {
  if (!restorable) return { status: "refused", reason: "named a chat binding for a surface outside the right panel" };
  if (Object.keys(request.params).some(key => !restorable.includes(key))) {
    return { status: "refused", reason: "named a param its side surface does not restore" };
  }
  if (!resolverOwnedByCurrentActivation(request.extensionId, request.chatBinding.resolverId)) {
    return { status: "refused", reason: "named a chat resolver its activation does not own" };
  }
  return null;
}

function snapshotRemoveInput(raw: unknown): ProjectRuntimeLinkRemoveInput {
  if (typeof raw !== "object" || raw === null) return raw as ProjectRuntimeLinkRemoveInput;
  return Object.freeze({ id: (raw as Record<string, unknown>).id }) as ProjectRuntimeLinkRemoveInput;
}

function makeLazyProjectIntegration(
  manifest: PluginManifest,
  integration: NonNullable<PluginManifest["contributes"]["projectIntegrations"]>[number],
  entries: PluginEntries,
): ProjectIntegrationContribution {
  const firstSurfaceId = manifest.contributes?.surfaces?.[0]?.id ?? integration.id;
  const declaredSurfaces = manifest.contributes?.surfaces ?? [];
  const declaredSurfaceIds = new Set(declaredSurfaces.map((surface) => surface.id));
  const declaredMainSurfaceIds = new Set(
    declaredSurfaces.filter((surface) => surface.slot === "main").map((surface) => surface.id),
  );
  // C35 side-chat unit: the provider's OWN declared right-slot or chat-presentation
  // surfaces and the params each one restores; nothing else is admitted as a side target.
  const declaredRightSurfaceParams = new Map(
    declaredSurfaces
      .filter((surface) => surface.slot === "right" || surface.presentation === "chat")
      .map((surface) => [surface.id, surface.restorableParams ?? []] as const),
  );
  // C35: ONE host-owned, visible report per refused open; the caller gets
  // null and opens, records and reports nothing.
  // The report carries only host-owned, bounded text: a fixed reason and the
  // manifest's own ids. No provider value (a thrown value, an id it named) is
  // passed to the reporter, formatted, logged or kept.
  const refuseOpen = (reason: string): null => {
    surfaceUserActionError(
      new Error(`[plugin-gate] ${manifest.id}: project integration "${integration.id}" open ${reason}.`),
      {
        area: "plugins",
        action: `${manifest.id}:projectIntegrations.open`,
        message: `${manifest.name}: could not open ${integration.title}`,
        details: { integrationId: integration.id, reason },
      },
    );
    return null;
  };
  const RETIRED = "was retired or replaced";
  const openReadyProvider = (
    activation: Activation & { status: "ready" },
    input: ProjectIntegrationOpenInput,
  ): ProjectIntegrationOpenTarget | ProjectIntegrationSideOpenAck | null => {
    const bindings = activation.binds.projectIntegrations;
    // A host Map read; no provider code runs.
    const binding = bindings.get(integration.id);
    // The exact activation and binding, from host state only.
    const live = () =>
      isCurrentActivation(manifest.id, activation) && bindings.get(integration.id) === binding;
    // (1) Before touching the provider at all (a held unload keeps the
    // activation published as ready after its generation is gone).
    if (!live()) return refuseOpen(RETIRED);
    if (!binding) return refuseOpen("has no bound integration");
    let open: unknown;
    try {
      open = binding.open;
    } catch {
      return refuseOpen("could not be read");
    }
    // (2) After acquiring the method, before invoking it.
    if (!live()) return refuseOpen(RETIRED);
    if (typeof open !== "function") return refuseOpen("has no bound open");
    let raw: unknown;
    try {
      raw = Reflect.apply(open, binding, [input]);
    } catch {
      return refuseOpen("threw");
    }
    // (3) After the call, before its result is inspected.
    if (!live()) return refuseOpen(RETIRED);
    let read: ProviderOpenRead;
    try {
      read = readProviderOpenTarget(raw);
    } catch {
      return refuseOpen("returned a target that could not be read");
    }
    // (4) After every read of the target.
    if (!live()) return refuseOpen(RETIRED);
    if (!read.ok) return refuseOpen(read.reason);
    const target = read.target;
    if (target.extensionId !== manifest.id) return refuseOpen("named another extension");
    if (!declaredSurfaceIds.has(target.surfaceId)) return refuseOpen("named an undeclared surface");
    const { chatBinding, ...openTarget } = target;
    if (chatBinding) {
      // Side target: the host opens it in the right panel and acknowledges.
      const restorable = declaredRightSurfaceParams.get(target.surfaceId);
      const sideTarget = { ...openTarget, chatBinding };
      const outcome = chatRefusal(sideTarget, restorable) ?? openProjectIntegrationSide(sideTarget);
      if (outcome.status === "refused") return refuseOpen(outcome.reason);
      return outcome;
    }
    if (!declaredMainSurfaceIds.has(target.surfaceId)) {
      return refuseOpen("named a surface that is not a main surface");
    }
    return openTarget;
  };
  // The write capability comes from the validated manifest closure only; a
  // binding cannot add or widen it.
  const declaredWriteKinds = integration.runtimeLinks?.write;
  const runtimeLinkWrite = declaredWriteKinds
    ? Object.freeze({ kinds: Object.freeze([...declaredWriteKinds]) })
    : undefined;
  // Fleet kinds and label also come from the manifest only, so the host can
  // list linked entries while the provider is not ready. Without a
  // declaration no Fleet source is exposed, whatever the binding supplies.
  const fleetDeclaration = integration.fleet
    ? Object.freeze({
        kinds: Object.freeze([...integration.fleet.kinds]),
        label: integration.fleet.label,
      })
    : undefined;
  const pageComponents = integration.pageComponents?.map(({ id, version, source }) =>
    Object.freeze({ id, version, source }),
  );
  const projectTab = integration.projectTab
    ? Object.freeze({ label: integration.projectTab.label })
    : undefined;
  const projectManagerDeclaration = integration.projectManagerKind
    ? Object.freeze({
        kinds: Object.freeze([integration.projectManagerKind]),
        capture() {
          const activation = getActivation(manifest.id);
          if (activation.status !== "ready" || !isCurrentActivation(manifest.id, activation)) return null;
          const bindings = activation.binds.projectIntegrations;
          const binding = bindings.get(integration.id);
          return binding
            ? () => isCurrentActivation(manifest.id, activation) && bindings.get(integration.id) === binding
            : null;
        },
      })
    : undefined;

  function ManifestProjectIntegration({
    runtimeLinkActions,
    ...props
  }: ProjectIntegrationRenderProps) {
    const activation = useActivation(manifest, entries);
    // Stripped for every integration that did not declare the capability.
    const fencedActions = useMemo(
      () =>
        runtimeLinkWrite && runtimeLinkActions && activation.status === "ready"
          ? fenceRuntimeLinkActions(runtimeLinkActions, () =>
              isCurrentActivation(manifest.id, activation),
            )
          : undefined,
      [activation, runtimeLinkActions],
    );
    if (activation.status === "error") {
      return <GateErrorPanel pluginId={manifest.id} error={activation.error} />;
    }
    if (activation.status !== "ready") return null;
    const binding = activation.binds.projectIntegrations.get(integration.id);
    if (!binding) return null;
    return (
      <binding.Render
        {...props}
        {...(fencedActions ? { runtimeLinkActions: fencedActions } : {})}
      />
    );
  }

  return {
    id: integration.id,
    contract: integration.contract,
    version: integration.version,
    title: integration.title,
    goToLabel: integration.goToLabel,
    ...(runtimeLinkWrite ? { runtimeLinkWrite } : {}),
    ...(projectManagerDeclaration ? { projectManagerDeclaration } : {}),
    ...(projectTab
      ? {
          projectTab,
          projectTabBadge: makeLazyProjectTabBadge(manifest, integration.id, entries),
        }
      : {}),
    activation: {
      getSnapshot: () => getPluginActivationSnapshot(manifest.id),
      subscribe: (listener) => subscribePluginActivation(manifest.id, listener),
      activate: () => void ensureActivated(manifest, entries),
      retry: () => {
        // C13 §1: the outgoing activation's resolvers stop BEFORE anyone hears
        // "idle" (listeners run inline and may throw).
        revokeResolverLifetime(manifest.id);
        retireEditorPlaneLifetime(manifest.id);
        unbindWaitingRequests(manifest.id);
        unbindPaletteItems(manifest.id);
        activations.delete(manifest.id);
        publishPluginActivation(manifest.id, { status: "idle" });
        void ensureActivated(manifest, entries);
      },
    },
    actionItems: makeLazyProjectActionItems(manifest, integration.id, entries),
    operator: makeLazyProjectOperator(manifest.id, integration.id),
    ...(fleetDeclaration
      ? {
          fleetDeclaration,
          ...(pageComponents ? { pageComponents: Object.freeze(pageComponents) } : {}),
          fleet: makeLazyProjectFleet(manifest, integration.id, entries),
          // Comment delivery goes only to the declared Fleet kinds.
          commentDelivery: makeLazyCommentDelivery(manifest, integration.id, entries, fleetDeclaration.kinds),
        }
      : {}),
    Render: ManifestProjectIntegration,
    open: (input) => {
      const activation = getActivation(manifest.id);
      // A ready provider's output is admitted or refused; it never falls
      // back to the provider's home.
      if (activation.status === "ready") return openReadyProvider(activation, input);
      // Not ready: open the provider's own home. The opaque selectedId is
      // never forwarded as a target, so nothing substitutes for the provider.
      return {
        extensionId: manifest.id,
        surfaceId: firstSurfaceId,
        params: { projectId: input.projectId },
      };
    },
    sessionProvenance: (sessionIds) => {
      const activation = getActivation(manifest.id);
      if (activation.status !== "ready") return new Set();
      return (
        activation.binds.projectIntegrations
          .get(integration.id)
          ?.sessionProvenance?.(sessionIds) ?? new Set()
      );
    },
  };
}

const EMPTY_PROJECT_ACTION_ITEMS = [] as const;

function boundProjectActionItems(
  pluginId: string,
  integrationId: string,
): ProjectActionItemsSource | undefined {
  const activation = getActivation(pluginId);
  if (activation.status !== "ready") return undefined;
  return activation.binds.projectIntegrations.get(integrationId)?.actionItems;
}

/**
 * The current provider's action items read status, as ONE contained
 * transaction over provider-controlled objects. The binding, its actionItems
 * source, the readStatus property and the returned status may all be getters
 * or proxies that throw or retire the activation. So: look up the source,
 * capture readStatus once, call it, read `state` and `error` once each into
 * plain values, and only then check, from host state alone, that the exact
 * activation and binding captured at the start are still current. Any throw,
 * any retirement or rebinding, or any other shape yields `undefined`.
 */
function readProjectActionItemsStatus(
  pluginId: string,
  integrationId: string,
): ProjectActionItemsReadStatus | undefined {
  try {
    const activation = getActivation(pluginId);
    if (activation.status !== "ready") return undefined;
    const bindings = activation.binds.projectIntegrations;
    const binding = bindings.get(integrationId);
    if (!binding) return undefined;
    const source: unknown = binding.actionItems;
    if (!source || typeof source !== "object") return undefined;
    const read: unknown = (source as { readStatus?: unknown }).readStatus;
    if (typeof read !== "function") return undefined;
    const raw: unknown = Reflect.apply(read, source, []);
    if (!raw || typeof raw !== "object") return undefined;
    const state: unknown = (raw as { state?: unknown }).state;
    let status: ProjectActionItemsReadStatus | undefined;
    if (state === "current") {
      status = { state: "current" };
    } else if (state === "stale") {
      const error: unknown = (raw as { error?: unknown }).error;
      if (typeof error === "string") status = { state: "stale", error };
    }
    // Host state only: no provider getter is read from here on.
    if (!isCurrentActivation(pluginId, activation)) return undefined;
    if (bindings.get(integrationId) !== binding) return undefined;
    return status;
  } catch {
    return undefined;
  }
}

const MAX_OPERATOR_SOURCE_CHARS = 256;

function normalizeOperatorSourceUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(DELIVERY_CONTROL, "").trim().replace(/\/+$/, "");
  if (!cleaned || cleaned.length > MAX_OPERATOR_SOURCE_CHARS) return null;
  return cleaned;
}

function makeLazyProjectTabBadge(
  manifest: PluginManifest,
  integrationId: string,
  entries: PluginEntries,
): ProjectTabBadgeSource {
  const pluginId = manifest.id;
  const read = (projectId: string): number | null => {
    try {
      const activation = getActivation(pluginId);
      if (activation.status !== "ready" || !isCurrentActivation(pluginId, activation)) {
        return null;
      }
      const bindings = activation.binds.projectIntegrations;
      const binding = bindings.get(integrationId);
      const source: unknown = binding?.projectTabBadge;
      if (!source || typeof source !== "object") return null;
      const getCount: unknown = (source as { getCount?: unknown }).getCount;
      if (typeof getCount !== "function") return null;
      const raw: unknown = Reflect.apply(getCount, source, [projectId]);
      if (!isCurrentActivation(pluginId, activation) || bindings.get(integrationId) !== binding) {
        return null;
      }
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > 999_999) {
        return null;
      }
      return raw;
    } catch {
      return null;
    }
  };
  return {
    getCount: read,
    subscribe: (projectId, listener) => {
      let currentSource: ProjectTabBadgeSource | undefined;
      let unsubscribeSource: (() => void) | undefined;
      let initialized = false;
      const release = () => {
        currentSource = undefined;
        try {
          unsubscribeSource?.();
        } catch {
          // A provider's cleanup failure stays inside the provider.
        }
        unsubscribeSource = undefined;
      };
      const bindSource = () => {
        const activation = getActivation(pluginId);
        const binding =
          activation.status === "ready" && isCurrentActivation(pluginId, activation)
            ? activation.binds.projectIntegrations.get(integrationId)
            : undefined;
        const nextSource = binding?.projectTabBadge;
        if (nextSource === currentSource) return;
        release();
        currentSource = nextSource;
        if (nextSource && typeof nextSource.subscribe === "function") {
          try {
            const stop = nextSource.subscribe(projectId, () => {
              if (currentSource === nextSource && isCurrentActivation(pluginId, activation)) {
                listener();
              }
            });
            unsubscribeSource = typeof stop === "function" ? stop : undefined;
          } catch {
            release();
          }
        }
        if (initialized) listener();
      };
      const unsubscribeActivation = subscribePluginActivation(pluginId, bindSource);
      bindSource();
      initialized = true;
      if (getActivation(pluginId).status === "idle") {
        void ensureActivated(manifest, entries);
      }
      return () => {
        release();
        unsubscribeActivation();
      };
    },
  };
}

function makeLazyProjectOperator(
  pluginId: string,
  integrationId: string,
): ProjectOperatorSource {
  let cached: ProjectOperatorIdentity | null = null;
  const read = (): ProjectOperatorIdentity | null => {
    try {
      const activation = getActivation(pluginId);
      if (activation.status !== "ready" || !isCurrentActivation(pluginId, activation)) {
        cached = null;
        return null;
      }
      const bindings = activation.binds.projectIntegrations;
      const binding = bindings.get(integrationId);
      const source: unknown = binding?.operator;
      if (!source || typeof source !== "object") {
        cached = null;
        return null;
      }
      const getSnapshot: unknown = (source as { getSnapshot?: unknown }).getSnapshot;
      if (typeof getSnapshot !== "function") {
        cached = null;
        return null;
      }
      const raw: unknown = Reflect.apply(getSnapshot, source, []);
      if (!isCurrentActivation(pluginId, activation) || bindings.get(integrationId) !== binding) {
        cached = null;
        return null;
      }
      if (!raw || typeof raw !== "object") {
        cached = null;
        return null;
      }
      const rawName: unknown = (raw as { name?: unknown }).name;
      const rawSource: unknown = (raw as { source?: unknown }).source;
      if (!isCurrentActivation(pluginId, activation) || bindings.get(integrationId) !== binding) {
        cached = null;
        return null;
      }
      if (typeof rawName !== "string") {
        cached = null;
        return null;
      }
      const cleaned = rawName.replace(DELIVERY_CONTROL, " ").replace(/\s+/g, " ").trim();
      const bounded = Array.from(cleaned).slice(0, 80).join("");
      if (!bounded) {
        cached = null;
        return null;
      }
      const normalizedSource = normalizeOperatorSourceUrl(rawSource);
      if (cached && cached.name === bounded && (cached.source ?? null) === normalizedSource) {
        return cached;
      }
      cached = Object.freeze({ name: bounded, source: normalizedSource });
      return cached;
    } catch {
      cached = null;
      return null;
    }
  };
  return {
    getSnapshot: read,
    subscribe: (listener) => {
      let currentSource: ProjectOperatorSource | undefined;
      let unsubscribeSource: (() => void) | undefined;
      let initialized = false;
      const release = () => {
        currentSource = undefined;
        try {
          unsubscribeSource?.();
        } catch {
          // A provider's cleanup failure stays inside the provider.
        }
        unsubscribeSource = undefined;
      };
      const bindSource = () => {
        const activation = getActivation(pluginId);
        const binding =
          activation.status === "ready" && isCurrentActivation(pluginId, activation)
            ? activation.binds.projectIntegrations.get(integrationId)
            : undefined;
        const nextSource = binding?.operator;
        if (nextSource === currentSource) return;
        release();
        currentSource = nextSource;
        if (nextSource && typeof nextSource.subscribe === "function") {
          try {
            const stop = nextSource.subscribe(() => {
              if (currentSource === nextSource && isCurrentActivation(pluginId, activation)) {
                listener();
              }
            });
            unsubscribeSource = typeof stop === "function" ? stop : undefined;
          } catch {
            release();
          }
        }
        if (initialized) listener();
      };
      const unsubscribeActivation = subscribePluginActivation(pluginId, bindSource);
      bindSource();
      initialized = true;
      return () => {
        unsubscribeActivation();
        release();
      };
    },
  };
}

function makeLazyProjectActionItems(
  manifest: PluginManifest,
  integrationId: string,
  entries: PluginEntries,
): ProjectActionItemsSource {
  return {
    getSnapshot: () =>
      boundProjectActionItems(manifest.id, integrationId)?.getSnapshot() ??
      EMPTY_PROJECT_ACTION_ITEMS,
    refresh: async () => {
      await ensureActivated(manifest, entries);
      return (
        (await boundProjectActionItems(
          manifest.id,
          integrationId,
        )?.refresh()) ?? EMPTY_PROJECT_ACTION_ITEMS
      );
    },
    // Only the CURRENT activation's source can say whether its items are
    // current. No provider (not active, loading, failed, retired) or one that
    // does not implement readStatus reports nothing; a provider's throw, an
    // unknown shape, or a retirement during the read also reports nothing.
    // Never a fabricated status.
    readStatus: () => readProjectActionItemsStatus(manifest.id, integrationId),
    get pushedNeedsBadge(): boolean {
      const bound = boundProjectActionItems(manifest.id, integrationId);
      if (bound) return bound.pushedNeedsBadge === true;
      return manifest.id === "lens.action-board";
    },
    subscribe: (listener) => {
      let source: ProjectActionItemsSource | undefined;
      let unsubscribeSource: () => void = () => undefined;
      const bindSource = () => {
        const next = boundProjectActionItems(manifest.id, integrationId);
        if (next === source) return;
        unsubscribeSource();
        source = next;
        unsubscribeSource = next?.subscribe(listener) ?? (() => undefined);
        listener();
      };
      const unsubscribeActivation = subscribePluginActivation(
        manifest.id,
        bindSource,
      );
      bindSource();
      return () => {
        unsubscribeSource();
        unsubscribeActivation();
      };
    },
  };
}

// C35/C40 comment delivery: bounds of the host's request and of a provider answer.
const COMMENT_MESSAGE_MAX = 20_000;
const COMMENT_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const DELIVERY_REASON_MAX = 300;
const DELIVERY_MESSAGE_ID_MAX = 256;
// Unicode category Cc.
const DELIVERY_CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

function deliveryOutcome(
  status: "refused" | "unknown",
  reason: string,
): ProjectCommentDeliveryResult {
  return Object.freeze({ status, reason });
}

/**
 * The provider's answer, read once into plain values. Only `accepted` with a
 * bounded message id is a receipt; `refused` and `unknown` keep the
 * provider's words, single-line and bounded (else a host-owned reason). Anything
 * else may have been sent, so it is `unknown`; nothing is ever fabricated.
 */
function readCommentDeliveryResult(raw: unknown, name: string): ProjectCommentDeliveryResult {
  const lost = deliveryOutcome("unknown", `${name} did not confirm the message; it may have been sent.`);
  if (!raw || typeof raw !== "object") return lost;
  const status: unknown = (raw as { status?: unknown }).status;
  if (status === "accepted") {
    const messageId: unknown = (raw as { messageId?: unknown }).messageId;
    if (
      typeof messageId === "string" &&
      messageId.trim() &&
      messageId.length <= DELIVERY_MESSAGE_ID_MAX &&
      !messageId.match(DELIVERY_CONTROL)
    ) {
      return Object.freeze({ status: "accepted", messageId });
    }
    return lost;
  }
  if (status === "refused" || status === "unknown") {
    const reason: unknown = (raw as { reason?: unknown }).reason;
    const words =
      typeof reason === "string" ? reason.replace(DELIVERY_CONTROL, " ").replace(/\s+/g, " ").trim() : "";
    if (!words) {
      return status === "refused" ? deliveryOutcome("refused", `${name} did not send the message.`) : lost;
    }
    return deliveryOutcome(
      status,
      words.length > DELIVERY_REASON_MAX ? `${words.slice(0, DELIVERY_REASON_MAX - 1)}…` : words,
    );
  }
  return lost;
}

/**
 * The provider's comment delivery, reachable before activation (C35, C40).
 * Host checks run before the provider is touched: the link kind must be one
 * of the manifest's Fleet kinds, the message non-blank and bounded, the key
 * bounded. Sending activates the plugin (as a Fleet refresh does), then calls
 * the CURRENT activation's bound `commentDelivery.send` with a frozen copy of
 * the request. A provider that is not ready, binds no delivery, or is
 * replaced before the call is refused with a host-owned reason (nothing was
 * sent). A throw or rejection after the call may have sent: `unknown`, with
 * no provider value kept. The answer is read once (`readCommentDeliveryResult`).
 */
function makeLazyCommentDelivery(
  manifest: PluginManifest,
  integrationId: string,
  entries: PluginEntries,
  kinds: readonly string[],
): ProjectCommentDeliverySource {
  const declared = new Set(kinds);
  const name = humanPluginName(manifest.name, manifest.id);
  return Object.freeze({
    fileOwners: makeLazyFileOwnerDelivery(manifest, integrationId, entries, "fileOwners"),
    roster: makeLazyFileOwnerDelivery(manifest, integrationId, entries, "roster"),
    send: async (input: ProjectCommentDeliveryInput): Promise<ProjectCommentDeliveryResult> => {
      let request: ProjectCommentDeliveryInput;
      try {
        const link = input?.link;
        const message = input?.message;
        const idempotencyKey = input?.idempotencyKey;
        if (!link || typeof link !== "object" || typeof link.kind !== "string" || !declared.has(link.kind)) {
          return deliveryOutcome("refused", `${name} does not deliver comments to this link.`);
        }
        if (typeof message !== "string" || !message.trim() || message.length > COMMENT_MESSAGE_MAX) {
          return deliveryOutcome("refused", "The message is empty or too long.");
        }
        if (typeof idempotencyKey !== "string" || !COMMENT_KEY.test(idempotencyKey)) {
          return deliveryOutcome("refused", "The delivery key is not valid.");
        }
        request = Object.freeze({ link: Object.freeze({ ...link }), message, idempotencyKey,
          ...(input.voiceContext && { voiceContext: input.voiceContext }) });
      } catch {
        return deliveryOutcome("refused", "The delivery request could not be read.");
      }
      try {
        await ensureActivated(manifest, entries);
      } catch {
        return deliveryOutcome("refused", `${name} is not connected.`);
      }
      const activation = getActivation(manifest.id);
      if (activation.status !== "ready") return deliveryOutcome("refused", `${name} is not connected.`);
      const bindings = activation.binds.projectIntegrations;
      const binding = bindings.get(integrationId);
      const live = () =>
        isCurrentActivation(manifest.id, activation) && bindings.get(integrationId) === binding;
      let source: unknown;
      let send: unknown;
      try {
        source = binding?.commentDelivery;
        send = source && typeof source === "object" ? (source as { send?: unknown }).send : undefined;
      } catch {
        return deliveryOutcome("refused", `${name} cannot send comments.`);
      }
      if (typeof send !== "function") return deliveryOutcome("refused", `${name} cannot send comments.`);
      if (!live()) return deliveryOutcome("refused", `${name} was restarted; nothing was sent.`);
      let raw: unknown;
      try {
        raw = await Reflect.apply(send, source, [request]);
      } catch {
        return deliveryOutcome("unknown", `${name} did not confirm the message; it may have been sent.`);
      }
      try {
        return readCommentDeliveryResult(raw, name);
      } catch {
        return deliveryOutcome("unknown", `${name} did not confirm the message; it may have been sent.`);
      }
    },
  });
}

const FILE_OWNER_NODE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const FILE_OWNER_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

function fileOwnerText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max &&
    value === value.trim() && !FILE_OWNER_CONTROL.test(value);
}

function readFileOwnerEndpoint(raw: Partial<ProjectFileOwnerAgent>) {
  const { gatewayUrl, agentId, node } = raw;
  if (!fileOwnerText(gatewayUrl, 512) || !fileOwnerText(agentId, 256)) return null;
  if (node !== null && (typeof node !== "string" || !FILE_OWNER_NODE.test(node))) return null;
  return { gatewayUrl, agentId, node };
}

function fileOwnerEndpointKey(endpoint: Pick<ProjectFileOwnerAgent, "gatewayUrl" | "agentId" | "node">) {
  return JSON.stringify([endpoint.gatewayUrl, endpoint.agentId, endpoint.node]);
}

function readFileOwnerRows(raw: unknown): readonly ProjectFileOwnerAgent[] {
  if (!Array.isArray(raw)) return [];
  const unique = new Map<string, ProjectFileOwnerAgent | null>();
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const endpoint = readFileOwnerEndpoint(row);
    if (!endpoint) continue;
    const key = fileOwnerEndpointKey(endpoint);
    const { label, state, memberKind } = row;
    if (unique.has(key)) {
      // Two roster rows at one endpoint cannot establish one exact target.
      unique.set(key, null);
    } else {
      const validKind = memberKind === "human" || memberKind === "agent" ? memberKind : undefined;
      unique.set(key, fileOwnerText(label, 120) &&
        (state === "online" || state === "offline" || state === "unavailable" || state === "unresolved")
        ? Object.freeze({ ...endpoint, label, state, ...(validKind ? { memberKind: validKind } : {}) })
        : null);
    }
  }
  return Object.freeze(Array.from(unique.values()).filter((row): row is ProjectFileOwnerAgent => row !== null));
}

/** The roster delivery seat under the same declared Fleet provider as linked comment delivery. */
function makeLazyFileOwnerDelivery(
  manifest: PluginManifest,
  integrationId: string,
  entries: PluginEntries,
  seat: "fileOwners" | "roster" = "fileOwners",
): ProjectFileOwnerDeliverySource {
  const name = humanPluginName(manifest.name, manifest.id);
  const failedSources = new WeakSet<ProjectFileOwnerDeliverySource>();
  function capture() {
    try {
      const activation = getActivation(manifest.id);
      if (activation.status !== "ready") return null;
      const bindings = activation.binds.projectIntegrations;
      const binding = bindings.get(integrationId);
      const delivery = binding?.commentDelivery;
      const source = seat === "roster" ? (delivery?.roster ?? delivery?.fileOwners) : delivery?.fileOwners;
      const live = () => isCurrentActivation(manifest.id, activation) &&
        bindings.get(integrationId) === binding;
      return source && typeof source === "object" && live() && !failedSources.has(source)
        ? { source, live }
        : null;
    } catch {
      return null;
    }
  }
  function read(captured: ReturnType<typeof capture>) {
    if (!captured?.live()) return [];
    try {
      const rows = readFileOwnerRows(captured.source.getSnapshot());
      return captured.live() ? rows : [];
    } catch {
      return [];
    }
  }
  return {
    getSnapshot: () => read(capture()),
    refresh: async () => {
      try {
        await ensureActivated(manifest, entries);
        const captured = capture();
        if (captured?.live()) await captured.source.refresh();
      } catch {
        // The roster read and send paths still fail closed.
      }
    },
    subscribe: (listener) => {
      let current: ProjectFileOwnerDeliverySource | undefined;
      let cleanup: (() => void) | undefined;
      function release() {
        current = undefined;
        try {
          cleanup?.();
        } catch {
          // A provider's cleanup failure stays inside the provider.
        }
        cleanup = undefined;
      }
      function bind() {
        const captured = capture();
        if (captured?.source === current) return;
        release();
        current = captured?.source;
        if (captured) {
          try {
            const stop = captured.source.subscribe(() => {
              if (current === captured.source && captured.live()) listener();
            });
            if (current === captured.source && captured.live()) {
              cleanup = typeof stop === "function" ? stop : undefined;
            } else if (typeof stop === "function") stop();
          } catch {
            failedSources.add(captured.source);
          }
        }
        listener();
      }
      const unsubscribeActivation = subscribePluginActivation(manifest.id, bind);
      bind();
      return () => {
        unsubscribeActivation();
        release();
      };
    },
    send: async (input: ProjectFileOwnerDeliveryInput) => {
      let request: ProjectFileOwnerDeliveryInput;
      try {
        const endpoint = readFileOwnerEndpoint(input);
        const { message, idempotencyKey, label } = input;
        if (!endpoint) return deliveryOutcome("refused", "The file owner's address is invalid.");
        if (typeof message !== "string" || !message.trim() || message.length > COMMENT_MESSAGE_MAX) {
          return deliveryOutcome("refused", "The message is empty or too long.");
        }
        if (typeof idempotencyKey !== "string" || !COMMENT_KEY.test(idempotencyKey)) {
          return deliveryOutcome("refused", "The delivery key is not valid.");
        }
        const cleanLabel = fileOwnerText(label, 120) ? label : undefined;
        request = Object.freeze({
          ...endpoint,
          ...(cleanLabel ? { label: cleanLabel } : {}),
          ...(input.voiceContext && { voiceContext: input.voiceContext }),
          message,
          idempotencyKey,
        });
      } catch {
        return deliveryOutcome("refused", "The delivery request could not be read.");
      }
      const captured = capture();
      if (!captured) {
        return deliveryOutcome("refused", `The file owner is no longer available on ${name}.`);
      }
      const endpointKey = fileOwnerEndpointKey(request);
      // L1: the shared file-owner door requires the exact admitted endpoint; never accept
      // a missing endpoint by label alone.
      const matchesRoster = (rows: readonly ProjectFileOwnerAgent[]): boolean =>
        rows.some((row) => fileOwnerEndpointKey(row) === endpointKey);
      if (!matchesRoster(read(captured))) {
        try {
          await captured.source.refresh();
        } catch {
          // Re-read below decides with whatever snapshot is available.
        }
        if (!captured.live() || !matchesRoster(read(captured))) {
          return deliveryOutcome("refused", `The file owner is no longer available on ${name}.`);
        }
      }
      let send: ProjectFileOwnerDeliverySource["send"];
      try {
        send = captured.source.send;
      } catch {
        return deliveryOutcome("refused", `${name} cannot send file comments.`);
      }
      if (typeof send !== "function" || !captured.live()) {
        return deliveryOutcome("refused", `${name} cannot send file comments.`);
      }
      try {
        return readCommentDeliveryResult(await send.call(captured.source, request), name);
      } catch {
        return deliveryOutcome("unknown", `${name} did not confirm the message; it may have been sent.`);
      }
    },
  };
}

function boundProjectFleet(
  pluginId: string,
  integrationId: string,
): ProjectFleetSource | undefined {
  const activation = getActivation(pluginId);
  if (activation.status !== "ready") return undefined;
  return activation.binds.projectIntegrations.get(integrationId)?.fleet;
}

/**
 * The provider's Fleet source, reachable before activation. Not ready means
 * `null` (the host then lists stored labels as unavailable). Reads always go
 * to the CURRENT activation's source; a refresh that resolves after its
 * activation was replaced returns the current source's snapshot instead of
 * the retired one's rows.
 */
function makeLazyProjectFleet(
  manifest: PluginManifest,
  integrationId: string,
  entries: PluginEntries,
): ProjectFleetSource {
  // A bound source whose subscribe threw cannot be trusted to notify: it
  // projects nothing (null) until a later activation binds a new source.
  const failedSources = new WeakSet<ProjectFleetSource>();
  const usable = () => {
    const source = boundProjectFleet(manifest.id, integrationId);
    return source && !failedSources.has(source) ? source : undefined;
  };
  const safeSnapshot = (
    source: ProjectFleetSource | undefined,
    links: Parameters<ProjectFleetSource["getSnapshot"]>[0],
  ) => {
    try {
      return source?.getSnapshot(links) ?? null;
    } catch {
      return null;
    }
  };
  return {
    getSnapshot: (links) => safeSnapshot(usable(), links),
    refresh: async (links) => {
      await ensureActivated(manifest, entries);
      const activation = getActivation(manifest.id);
      const source = usable();
      if (!source) return null;
      const rows = await source.refresh(links);
      if (isCurrentActivation(manifest.id, activation)) return rows;
      return safeSnapshot(usable(), links);
    },
    // Optional read (C35 agent working directories): forwarded only to the
    // CURRENT activation's source; a read that outlived it returns null, so
    // a retired provider's paths never reach the host.
    workdirs: async (links) => {
      await ensureActivated(manifest, entries);
      const activation = getActivation(manifest.id);
      const source = usable();
      const read = source?.workdirs;
      if (typeof read !== "function") return null;
      const rows = await read.call(source, links);
      return isCurrentActivation(manifest.id, activation) ? rows : null;
    },
    subscribe: (listener) => {
      let source: ProjectFleetSource | undefined;
      let unsubscribeSource: () => void = () => undefined;
      const release = () => {
        try {
          unsubscribeSource();
        } catch {
          // A provider's failing cleanup stays inside the provider.
        }
        unsubscribeSource = () => undefined;
      };
      const bindSource = () => {
        const next = boundProjectFleet(manifest.id, integrationId);
        if (next === source) return;
        release();
        source = next;
        if (next) {
          try {
            const unsubscribe = next.subscribe(listener);
            unsubscribeSource = typeof unsubscribe === "function" ? unsubscribe : () => undefined;
          } catch {
            failedSources.add(next);
          }
        }
        listener();
      };
      const unsubscribeActivation = subscribePluginActivation(manifest.id, bindSource);
      bindSource();
      return () => {
        release();
        unsubscribeActivation();
      };
    },
  };
}

function registerManifestPanePickerContributions(
  manifest: PluginManifest,
  entries: PluginEntries,
  Icon: ComponentType<{ className?: string }>,
): void {
  const owner = `plugin:${manifest.id}` as const;
  unregisterPanePickerContributionsByOwner(owner);
  const contributions = manifest.contributes?.panePicker ?? [];
  for (const contribution of contributions) {
    // The logo says which plugin it is. Several entries of one plugin are told apart by their own icons.
    const ownIcon = contribution.icon !== undefined && (manifest.logo === undefined || contributions.length > 1);
    registerPanePickerContribution({
      id: panePickerId(manifest.id, contribution.id),
      owner,
      title: contribution.title,
      ...(contribution.description !== undefined
        ? { description: contribution.description }
        : {}),
      ...(contribution.icon !== undefined ? { icon: contribution.icon } : {}),
      ...(ownIcon ? {} : { Icon }),
      ...(contribution.order !== undefined ? { order: contribution.order } : {}),
      ...(contribution.atFirst === false ? { atFirst: false } : {}),
      ...(contribution.hue !== undefined ? { hue: contribution.hue } : {}),
      ...(contribution.drawing !== undefined ? { drawing: contribution.drawing } : {}),
      ...(contribution.live ? { wake: () => void ensureActivated(manifest, entries) } : {}),
      ...(contribution.category !== undefined
        ? { category: contribution.category }
        : {}),
      ...(contribution.capabilities !== undefined
        ? { capabilities: contribution.capabilities }
        : {}),
      ...(contribution.requiresContext !== undefined
        ? { requiresContext: contribution.requiresContext }
        : {}),
      open: {
        surfaceId: contribution.surfaceId,
        ...(contribution.defaultRegion !== undefined
          ? { defaultRegion: contribution.defaultRegion }
          : {}),
        ...(contribution.defaultPlacement !== undefined
          ? { defaultPlacement: contribution.defaultPlacement }
          : {}),
        ...(contribution.params !== undefined
          ? { params: contribution.params }
          : {}),
        ...(contribution.paneContext !== undefined
          ? { paneContext: contribution.paneContext }
          : {}),
      },
    });
  }
}

// --- the registration pass ------------------------------------------------------
function isBackendOnlyManifest(manifest: PluginManifest): boolean {
  if (manifest.frontend) return false;
  const c = manifest.contributes;
  return !(
    (c?.surfaces?.length ?? 0) > 0 ||
    (c?.rail?.length ?? 0) > 0 ||
    (c?.commands?.length ?? 0) > 0 ||
    (c?.projectIntegrations?.length ?? 0) > 0 ||
    (c?.settings?.length ?? 0) > 0 ||
    (c?.panePicker?.length ?? 0) > 0 ||
    (c?.referenceKinds?.length ?? 0) > 0 ||
    (c?.fileEditors?.length ?? 0) > 0 ||
    (c?.peeks?.length ?? 0) > 0
  );
}

export type RegisterManifestPluginsResult = {
  registered: string[];
  /** Plugins that failed promotion (gate error carried; kernel untouched). */
  failed: { pluginId: string; error: string }[];
};

export type RegisterManifestPluginsOptions = {
  manifests?: LoadedPluginManifest[];
  entries?: PluginEntries;
  logoAssets?: PluginLogoAssets;
};

export function registerManifestPlugins(
  options?: RegisterManifestPluginsOptions,
): RegisterManifestPluginsResult {
  const release = beginRegistryLoading();
  try {
  const loaded =
    options?.manifests ?? loadManifests(bundledManifestSource());
  const entries = options?.entries ?? bundledPluginEntries();
  const logoAssets = options?.logoAssets ?? bundledPluginLogoAssets();
  const result: RegisterManifestPluginsResult = { registered: [], failed: [] };

  for (const item of loaded) {
    if (!item.manifest) {
      console.error(item.error);
      result.failed.push({ pluginId: item.pluginId, error: item.error ?? "" });
      continue;
    }
    const manifest = item.manifest;
    try {
      validateSettingsSurfaceRefs(manifest);
      // Backend-only companion manifests (e.g. MCP agentTools for a built-in UI
      // extension such as lens.action-board) register their tools on the Python
      // backend and must not collide with the already-registered UI extension.
      if (
        isBackendOnlyManifest(manifest) &&
        listRegisteredExtensions().some((ext) => ext.id === manifest.id)
      ) {
        result.registered.push(manifest.id);
        registeredManifests.set(manifest.id, { manifest, entries });
        continue;
      }
      const Icon = resolvePluginLogo(manifest.id, manifest.logo, logoAssets);
      const registeredExtension = registerBundledExtension(
        {
          id: manifest.id,
          name: manifest.name,
          description: manifest.description ?? manifest.name,
          status: "installed",
          Icon,
        },
        (host) => {
          const surfaces = manifest.contributes?.surfaces ?? [];
          for (const surface of surfaces) {
            host.surfaces.register({
              id: surface.id,
              label: surface.label,
              description: manifest.name,
              listed: surface.listed,
              preferredSlot: surface.slot,
              preferredChrome: surface.chrome,
              railBehavior: surface.railBehavior,
              regionClaim: surface.regionClaim,
              companionOf: surface.companionOf,
              restorableParams: surface.restorableParams,
              cardinality: surface.cardinality,
              ...(surface.initialState !== undefined
                ? {
                    instanceState: {
                      create: () =>
                        cloneAndValidateSurfaceState(surface.initialState),
                    },
                  }
                : {}),
              ...(surface.slot === "main"
                ? { headerInset: surface.headerInset }
                : {}),
              ...(surface.presentation !== undefined
                ? { presentation: surface.presentation }
                : {}),
              ...(surface.wholeScreen !== undefined
                ? { wholeScreen: surface.wholeScreen }
                : {}),
              ...(surface.headerRightControls === true
                ? {
                    HeaderRightControls: makeLazySurfaceHeaderRightControls(
                      manifest,
                      surface.id,
                      entries,
                    ),
                  }
                : {}),
              ...(surface.header === "descriptor"
                ? {
                    header: "descriptor" as const,
                    headerFactory: makeLazySurfaceHeader(manifest, surface.id, entries),
                  }
                : {}),
              Render: makeLazySurface(manifest, surface.id, entries),
            });
          }
          const homeSurface = surfaces[0]?.id;
          for (const rail of manifest.contributes?.rail ?? []) {
            host.rail.register({
              id: rail.id,
              label: rail.label,
              placement: rail.placement ?? "section",
              surfaceId: homeSurface ?? rail.id,
              Render: makeLazyRail(manifest, rail.id, entries),
            });
          }
          for (const command of manifest.contributes?.commands ?? []) {
            host.commands.register({
              id: `${manifest.id}:${command.id}`,
              label: command.title ?? humanizeEnumToken(command.id, "Command"),
              run: async () => {
                await ensureActivated(manifest, entries);
                const activation = getActivation(manifest.id);
                if (activation.status !== "ready") return;
                await activation.binds.commands.get(command.id)?.();
              },
            });
          }
          for (const integration of manifest.contributes?.projectIntegrations ?? []) {
            host.projectIntegrations.register(
              makeLazyProjectIntegration(manifest, integration, entries),
            );
          }
          registerManifestPanePickerContributions(manifest, entries, Icon);
        },
        { source: "manifest" },
      );
      const disposeHost = registeredExtension.dispose;
      registeredExtension.dispose = async () => {
        unregisterManifestFileEditors(manifest.id);
        unregisterPanePickerContributionsByOwner(`plugin:${manifest.id}`);
        await deactivateManifestPlugin(manifest.id);
        await disposeHost();
      };
      unregisterManifestFileEditors(manifest.id);
      if (manifest.contributes?.fileEditors?.length && entries[manifest.id]) {
        const disposers = manifest.contributes.fileEditors.map((editor) => {
          const { surface } = editor;
          if (surface !== undefined) return registerFileOpener({
            id: `${manifest.id}:${editor.id}`,
            pluginId: manifest.id,
            title: editor.title,
            extensions: editor.extensions,
            largest: editor.maxEditBytes,
            open(name, read) {
              const withdraw = handFile(manifest.id, surface, name, read);
              const opened = dispatchPluginNavOpenSurface({ extensionId: manifest.id, surfaceId: surface, params: {}, placement: { asTab: true } });
              if (!opened) withdraw();
              return opened;
            },
          });
          return registerFileEditor({
            id: `${manifest.id}:${editor.id}`,
            pluginId: manifest.id,
            title: editor.title,
            extensions: editor.extensions,
            binaryCapable: editor.binaryCapable,
            maxEditBytes: editor.maxEditBytes ?? 0,
            ...(editor.wholeScreen !== undefined
              ? { wholeScreen: editor.wholeScreen }
              : {}),
            Component: makeLazyFileEditor(manifest, editor.id, entries),
          });
        });
        fileEditorDisposers.set(manifest.id, disposers);
      }
      registerManifestSettingsContributions(manifest);
      result.registered.push(manifest.id);
      registeredManifests.set(manifest.id, { manifest, entries });
    } catch (error) {
      // B5/B6 gate throws land here: THIS plugin fails alone + loud.
      const message = error instanceof Error ? error.message : String(error);
      console.error(message);
      result.failed.push({ pluginId: manifest.id, error: message });
    }
  }
  lastRegistrationResult = {
    registered: [
      ...(lastRegistrationResult?.registered.filter(
        (id) => !result.registered.includes(id),
      ) ?? []),
      ...result.registered,
    ],
    failed: [
      ...(lastRegistrationResult?.failed.filter(
        (f) => !result.failed.some((g) => g.pluginId === f.pluginId),
      ) ?? []),
      ...result.failed,
    ],
  };
  installDevProofSeam();
  // Restored terminal panes mount before their lazily-activated plugin
  // registers its provider — and a bare terminal pane never activates a
  // plugin. Hand the terminal registry a hint mapping provider ids
  // (`lens.plugins.<namespace>.<name>`) back to the owning plugin so a
  // pending connect can trigger activation.
  setTerminalProviderActivationHint((providerId) => {
    const prefix = "lens.plugins.";
    if (!providerId.startsWith(prefix)) return;
    const namespace = providerId.slice(prefix.length).split(".")[0];
    for (const { manifest, entries: pluginEntries } of registeredManifests.values()) {
      if (pluginNamespace(manifest.id) === namespace) {
        void ensureActivated(manifest, pluginEntries);
        return;
      }
    }
  });
  return result;
  } finally {
    release();
  }
}

/**
 * Loads and registers manifest plugins asynchronously while holding the
 * workbench registry loading state so missing panes show the quiet placeholder
 * until registration settles (releasing on both success and failure).
 */
export function registerManifestPluginsAsync(
  loadOptions: () => Promise<RegisterManifestPluginsOptions | undefined>,
): Promise<RegisterManifestPluginsResult> {
  return trackRegistryLoading(async () => {
    const options = await loadOptions();
    return registerManifestPlugins(options);
  });
}

/** Test-only: reset activation state between cases. */
export function __resetPluginActivations(): void {
  for (const lifetime of resolverLifetimes.values()) lifetime.revoke();
  resolverLifetimes.clear();
  for (const lifetime of editorPlaneLifetimes.values()) lifetime.retire();
  editorPlaneLifetimes.clear();
  for (const pluginId of [...referenceKindBindings.keys()]) unbindReferenceKinds(pluginId);
  for (const pluginId of [...waitingRequestBindings.keys()]) unbindWaitingRequests(pluginId);
  for (const pluginId of [...paletteItemBindings.keys()]) unbindPaletteItems(pluginId);
  for (const pluginId of [...panePickerBindings.keys()]) unbindPanePicker(pluginId);
  for (const pluginId of [...fileEditorDisposers.keys()]) unregisterManifestFileEditors(pluginId);
  pluginLifecycleWork.clear();
  for (const cleanup of activationCleanups.values()) void cleanup();
  activationCleanups.clear();
  for (const interop of interopHandles.values()) void interop.retire().catch(() => undefined);
  interopHandles.clear();
  activationGenerations.clear();
  activations.clear();
  resetPluginActivationSnapshots();
}

/** Publish a managed UI through the same gate and owner cleanup as a bundled pane. */
export async function mountReviewedPlugin(item: LoadedPluginManifest, plugin: LensPlugin, logo: string) {
  const { pluginId: id, manifest } = item;
  if (!manifest || registeredManifests.has(id) || listRegisteredExtensions().some(ext => ext.id === id))
    throw new Error("Invalid or conflicting plugin: " + id);
  const entries = { [id]: async () => ({ default: plugin }) };
  const result = registerManifestPlugins({
    manifests: [item], entries, logoAssets: { ["../../plugins/" + id + "/assets/logo.svg"]: logo },
  });
  if (!result.registered.includes(id)) throw new Error(result.failed[0]?.error ?? "Plugin registration failed");
  async function release() {
    if (registeredManifests.get(id)?.entries !== entries) return;
    retiredEntries.add(entries);
    registeredManifests.delete(id);
    await unregisterExtension(id);
  }
  await ensureActivated(manifest, entries);
  const state = getActivation(id);
  if (state.status === "error") {
    await release();
    throw new Error(state.error);
  }
  return release;
}
