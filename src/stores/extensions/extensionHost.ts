import { createElement } from "react";
import type {
  ExtensionCapabilityRegistry,
  ExtensionChipContribution,
  ExtensionCommandContribution,
  ExtensionDockItemContribution,
  ExtensionHost,
  ExtensionInstaller,
  ExtensionMeta,
  ExtensionModalContribution,
  ExtensionPorts,
  ExtensionRailContribution,
  ExtensionSurfaceContribution,
  ExtensionToastContribution,
  ExtensionViewContribution,
  ProjectDashboardWidgetContribution,
  ProjectIntegrationContribution,
  RegisteredExtension,
  WindowPort,
} from "@/ports";
import {
  registerWorkbenchView,
  unregisterWorkbenchView,
} from "@/ui/workbench/protocol";
import {
  assertPluginCommandIdNamespaced,
  assertPluginMainSurfaceManifestBacked,
  assertContributionIdUnique,
  assertSurfaceHeaderControlsDrawable,
  assertPluginNamespaceUnique,
  assertSurfaceDeclaresHeaderInset,
} from "@/ui/workbench/contracts/conformanceGate";
import { registerWorkspaceTicketsView } from "@/plugin/workspaceTicketsDoor";
import { registerRailPageFacts } from "@/plugin/railPageDoor";
import {
  registerPanePickerContribution,
  unregisterPanePickerContributionsByOwner,
} from "@/ui/workbench/protocol/panePickerContribution";
import { registerPanePickerSource } from "@/ui/workbench/protocol/panePickerSource";
import { BundledMark, hasBundledMark } from "@/ui/features/app-pages/frame/BundledMark";
import { registerSettingsContribution } from "@/ui/features/app-pages/settings/settingsContribution";
import { assertSurfaceHeaderDeclaration } from "./surfaceHeaderDescriptor";

const extensionRegistry = new Map<string, RegisteredExtension>();
const disabledExtensionIds = new Set<string>();
const extensionRegistryListeners = new Set<() => void>();
let extensionRegistryRevision = 0;

function publishExtensionRegistry(): void {
  extensionRegistryRevision += 1;
  for (const listener of extensionRegistryListeners) listener();
}

export function subscribeRegisteredExtensions(listener: () => void): () => void {
  extensionRegistryListeners.add(listener);
  return () => void extensionRegistryListeners.delete(listener);
}

export function registeredExtensionsRevision(): number {
  return extensionRegistryRevision;
}

export function registeredExtensionIsDisabled(extensionId: string): boolean {
  return disabledExtensionIds.has(extensionId);
}

export function setRegisteredExtensionDisabled(
  extensionId: string,
  disabled: boolean,
): void {
  const changed = disabled
    ? !disabledExtensionIds.has(extensionId)
    : disabledExtensionIds.has(extensionId);
  if (!changed) return;
  if (disabled) disabledExtensionIds.add(extensionId);
  else disabledExtensionIds.delete(extensionId);
  publishExtensionRegistry();
}

export function syncDisabledExtensions(disabledIds: Iterable<string>): void {
  const next = new Set(disabledIds);
  if (
    next.size === disabledExtensionIds.size &&
    [...next].every((id) => disabledExtensionIds.has(id))
  ) {
    return;
  }
  disabledExtensionIds.clear();
  for (const id of next) disabledExtensionIds.add(id);
  publishExtensionRegistry();
}

const LEGACY_NON_MANIFEST_EXTENSION_IDS = new Set([
  "lens.action-board",
  "lens.projects",
]);

export type ExtensionRegistrationSource = "direct" | "manifest" | "legacy-builtin";

export type RegisterBundledExtensionOptions = {
  source?: ExtensionRegistrationSource;
};

/**
 * P1-6 B6 — manifest namespace (plugin-id last segment) → owning plugin id.
 * The last segment IS the global backend command namespace, so it must be
 * globally unique across installed plugins. Same-id re-registration (HMR /
 * update) is allowed; a DIFFERENT plugin claiming an owned namespace throws at
 * registration via assertPluginNamespaceUnique.
 */
const namespaceOwners = new Map<string, string>();

export function registerBundledExtension(
  meta: ExtensionMeta,
  install: ExtensionInstaller,
  options: RegisterBundledExtensionOptions = {},
): RegisteredExtension {
  disabledExtensionIds.delete(meta.id);
  const registrationSource = options.source ?? "direct";
  const isManifestBacked = registrationSource === "manifest";
  const isGrandfatheredLegacy =
    registrationSource === "legacy-builtin" &&
    LEGACY_NON_MANIFEST_EXTENSION_IDS.has(meta.id);
  // P1-6 B6 — reserve the manifest namespace (id last segment); throw if a
  // DIFFERENT plugin already owns it. Same-id re-install (HMR/update) is allowed.
  const namespace = meta.id.includes(".")
    ? (meta.id.split(".").pop() as string)
    : meta.id;
  assertPluginNamespaceUnique(meta.id, namespace, namespaceOwners.get(namespace));
  namespaceOwners.set(namespace, meta.id);

  const chips = createCapabilityRegistry<ExtensionChipContribution>(meta.id, "chips");
  const commands = createCapabilityRegistry<ExtensionCommandContribution>(meta.id, "commands");
  const dashboardWidgets =
    createCapabilityRegistry<ProjectDashboardWidgetContribution>(meta.id, "dashboardWidgets");
  const dockItems = createCapabilityRegistry<ExtensionDockItemContribution>(meta.id, "dockItems");
  const modals = createCapabilityRegistry<ExtensionModalContribution>(meta.id, "modals");
  const projectIntegrations =
    createCapabilityRegistry<ProjectIntegrationContribution>(meta.id, "projectIntegrations");
  const rail = createCapabilityRegistry<ExtensionRailContribution>(meta.id, "rail");
  const surfaces = createCapabilityRegistry<ExtensionSurfaceContribution>(meta.id, "surfaces");
  const toasts = createCapabilityRegistry<ExtensionToastContribution>(meta.id, "toasts");
  const views = createCapabilityRegistry<ExtensionViewContribution>(meta.id, "views");
  // Wrap the raw surface registry with the headerInset conformance gate so the
  // gate fires at registration time (same as assertWorkbenchViewHasExit).
  const surfacesRegistry: ExtensionCapabilityRegistry<ExtensionSurfaceContribution> =
    {
      get: (id) => surfaces.registry.get(id),
      list: () => surfaces.registry.list(),
      register: (contribution) => {
        if (contribution.preferredSlot === "main") {
          assertPluginMainSurfaceManifestBacked(
            meta.id,
            contribution.id,
            isManifestBacked,
            isGrandfatheredLegacy,
          );
        }
        assertSurfaceDeclaresHeaderInset(contribution);
        assertSurfaceHeaderControlsDrawable(contribution);
        assertSurfaceHeaderDeclaration(meta.id, contribution);
        surfaces.registry.register(contribution);
      },
    };
  const commandsRegistry: ExtensionCapabilityRegistry<ExtensionCommandContribution> =
    {
      get: (id) => commands.registry.get(id),
      list: () => commands.registry.list(),
      register: (contribution) => {
        assertPluginCommandIdNamespaced(meta.id, contribution.id);
        commands.registry.register(contribution);
      },
    };
  const paneOwner = `plugin:${meta.id}` as const;
  const paneIcon = hasBundledMark(meta.id) ? () => createElement(BundledMark, { id: meta.id }) : meta.Icon;
  const paneSources: Array<() => void> = [];
  unregisterPanePickerContributionsByOwner(paneOwner);
  const host: ExtensionHost = {
    chips: chips.registry,
    commands: commandsRegistry,
    dashboardWidgets: dashboardWidgets.registry,
    dockItems: dockItems.registry,
    meta,
    modals: modals.registry,
    ports: {},
    projectIntegrations: projectIntegrations.registry,
    rail: rail.registry,
    registerSettings: registerSettingsContribution,
    registerWorkspaceTicketsView,
    registerRailPageFacts: (surfaceId, source) => registerRailPageFacts(`extension:${meta.id}:${surfaceId}`, source),
    registerPanePicker: (entry, source) => {
      const { id } = registerPanePickerContribution({ Icon: paneIcon, ...entry, id: `${paneOwner}:${entry.id}`, owner: paneOwner });
      if (source) paneSources.push(registerPanePickerSource(id, source));
    },
    surfaces: surfacesRegistry,
    toasts: toasts.registry,
    views: views.registry,
  async dispose() {
    for (const view of host.views.list()) {
      unregisterWorkbenchView(extensionViewId(meta.id, view.id));
    }
    chips.clear();
    commands.clear();
    dashboardWidgets.clear();
    dockItems.clear();
    modals.clear();
    projectIntegrations.clear();
    rail.clear();
    surfaces.clear();
    toasts.clear();
    views.clear();
    for (const stop of paneSources.splice(0)) stop();
    // A successor of the same id brought its own.
    if (extensionRegistry.get(meta.id)?.dispose === host.dispose) unregisterPanePickerContributionsByOwner(paneOwner);
    if (namespaceOwners.get(namespace) === meta.id) {
      namespaceOwners.delete(namespace);
    }
    if (extensionRegistry.delete(meta.id)) publishExtensionRegistry();
  },
  };

  try {
    install(host);
  } catch (err) {
    // A failed install (e.g. a B5 dup-id throw) must leave no residue: undo the
    // namespace reservation made at the top of registerBundledExtension.
    if (namespaceOwners.get(namespace) === meta.id) {
      namespaceOwners.delete(namespace);
    }
    throw err;
  }
  for (const view of host.views.list()) {
    registerWorkbenchView({
      ...view,
      id: extensionViewId(meta.id, view.id),
    });
  }
  const extension: RegisteredExtension = {
    ...meta,
    chips: host.chips.list(),
    commands: host.commands.list(),
    dashboardWidgets: host.dashboardWidgets.list(),
    dockItems: host.dockItems.list(),
    modals: host.modals.list(),
    projectIntegrations: host.projectIntegrations.list(),
    rail: host.rail.list(),
    surfaces: host.surfaces.list(),
    toasts: host.toasts.list(),
    views: host.views.list(),
    dispose: host.dispose,
  };
  extensionRegistry.set(meta.id, extension);
  publishExtensionRegistry();
  return extension;
}

function extensionViewId(extensionId: string, viewId: string): string {
  return `extension:${extensionId}:${viewId}`;
}

export async function unregisterExtension(
  extensionId: string,
  windows?: WindowPort,
): Promise<void> {
  const extension = extensionRegistry.get(extensionId);
  if (windows) {
    const panes = Object.values(windows.slots)
      .flat()
      .filter((pane) => pane.extensionId === extensionId);
    for (const pane of panes) windows.closePane(pane.id);
  }
  await extension?.dispose();
  if (extensionRegistry.delete(extensionId)) publishExtensionRegistry();
}

export function getRegisteredExtension(
  extensionId: string,
): RegisteredExtension | null {
  return extensionRegistry.get(extensionId) ?? null;
}

export function getRegisteredExtensionSurface(
  extensionId: string,
  surfaceId: string,
): {
  extension: RegisteredExtension;
  surface: ExtensionSurfaceContribution;
} | null {
  const extension = getRegisteredExtension(extensionId);
  const surface = extension?.surfaces.find((item) => item.id === surfaceId);
  return extension && surface ? { extension, surface } : null;
}

export function listRegisteredExtensions(): RegisteredExtension[] {
  return Array.from(extensionRegistry.values());
}

export function listRegisteredExtensionSurfaces(): Array<{
  extension: RegisteredExtension;
  surface: ExtensionSurfaceContribution;
}> {
  return listRegisteredExtensions()
    .filter((extension) => !registeredExtensionIsDisabled(extension.id))
    .flatMap((extension) =>
      extension.surfaces.map((surface) => ({ extension, surface })),
    );
}

export function listRegisteredExtensionRailContributions(): Array<{
  extension: RegisteredExtension;
  rail: ExtensionRailContribution;
}> {
  return listRegisteredExtensions()
    .filter((extension) => !registeredExtensionIsDisabled(extension.id))
    .flatMap((extension) =>
      extension.rail.map((rail) => ({ extension, rail })),
    );
}

/** What is registered for one place, in an order that no load order changes. */
export function listRegisteredChips(place: NonNullable<ExtensionChipContribution["place"]>): Array<{
  extension: RegisteredExtension;
  chip: ExtensionChipContribution;
}> {
  return listRegisteredExtensions()
    .filter((extension) => !registeredExtensionIsDisabled(extension.id))
    .flatMap((extension) => extension.chips
      .filter((chip) => chip.place === place)
      .map((chip) => ({ extension, chip })))
    .sort((left, right) => (left.chip.order ?? Number.MAX_SAFE_INTEGER) - (right.chip.order ?? Number.MAX_SAFE_INTEGER) ||
      (left.extension.id + "/" + left.chip.id < right.extension.id + "/" + right.chip.id ? -1 : 1));
}

export function listRegisteredProjectDashboardWidgets(): Array<{
  extension: RegisteredExtension;
  widget: ProjectDashboardWidgetContribution;
}> {
  return listRegisteredExtensions()
    .filter((extension) => !registeredExtensionIsDisabled(extension.id))
    .flatMap((extension) =>
      extension.dashboardWidgets.map((widget) => ({ extension, widget })),
    );
}

export function listRegisteredProjectIntegrations(): Array<{
  extension: RegisteredExtension;
  integration: ProjectIntegrationContribution;
}> {
  return listRegisteredExtensions()
    .filter((extension) => !registeredExtensionIsDisabled(extension.id))
    .flatMap((extension) =>
      extension.projectIntegrations.map((integration) => ({ extension, integration })),
    );
}

export function createExtensionPorts(ports: ExtensionPorts): ExtensionPorts {
  return ports;
}

function createCapabilityRegistry<TContribution extends { id: string }>(
  pluginId: string,
  plane: string,
): {
  clear(): void;
  registry: ExtensionCapabilityRegistry<TContribution>;
} {
  const items = new Map<string, TContribution>();
  return {
    clear() {
      items.clear();
    },
    registry: {
      get(contributionId) {
        return items.get(contributionId) ?? null;
      },
      list() {
        return Array.from(items.values());
      },
      register(contribution) {
        // P1-6 B5 — within-plugin contribution-id uniqueness (invariant #6).
        assertContributionIdUnique(pluginId, plane, contribution.id, items.has(contribution.id));
        items.set(contribution.id, contribution);
      },
    },
  };
}
