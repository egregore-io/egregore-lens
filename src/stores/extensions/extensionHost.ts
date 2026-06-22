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
  RegisteredExtension,
  WindowPort,
} from "@/ports";
import {
  registerWorkbenchView,
  unregisterWorkbenchView,
} from "@/ui/workbench/protocol";
import { assertSurfaceDeclaresHeaderInset } from "@/ui/workbench/contracts/conformanceGate";

const extensionRegistry = new Map<string, RegisteredExtension>();

export function registerBundledExtension(
  meta: ExtensionMeta,
  install: ExtensionInstaller,
): RegisteredExtension {
  const chips = createCapabilityRegistry<ExtensionChipContribution>();
  const commands = createCapabilityRegistry<ExtensionCommandContribution>();
  const dashboardWidgets =
    createCapabilityRegistry<ProjectDashboardWidgetContribution>();
  const dockItems = createCapabilityRegistry<ExtensionDockItemContribution>();
  const modals = createCapabilityRegistry<ExtensionModalContribution>();
  const rail = createCapabilityRegistry<ExtensionRailContribution>();
  const surfaces = createCapabilityRegistry<ExtensionSurfaceContribution>();
  const toasts = createCapabilityRegistry<ExtensionToastContribution>();
  const views = createCapabilityRegistry<ExtensionViewContribution>();
  // Wrap the raw surface registry with the headerInset conformance gate so the
  // gate fires at registration time (same as assertWorkbenchViewHasExit).
  const surfacesRegistry: ExtensionCapabilityRegistry<ExtensionSurfaceContribution> =
    {
      get: (id) => surfaces.registry.get(id),
      list: () => surfaces.registry.list(),
      register: (contribution) => {
        assertSurfaceDeclaresHeaderInset(contribution);
        surfaces.registry.register(contribution);
      },
    };
  const host: ExtensionHost = {
    chips: chips.registry,
    commands: commands.registry,
    dashboardWidgets: dashboardWidgets.registry,
    dockItems: dockItems.registry,
    meta,
    modals: modals.registry,
    ports: {},
    rail: rail.registry,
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
      rail.clear();
      surfaces.clear();
      toasts.clear();
      views.clear();
      extensionRegistry.delete(meta.id);
    },
  };

  install(host);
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
    rail: host.rail.list(),
    surfaces: host.surfaces.list(),
    toasts: host.toasts.list(),
    views: host.views.list(),
    dispose: host.dispose,
  };
  extensionRegistry.set(meta.id, extension);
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
  extensionRegistry.delete(extensionId);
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
  return listRegisteredExtensions().flatMap((extension) =>
    extension.surfaces.map((surface) => ({ extension, surface })),
  );
}

export function listRegisteredExtensionRailContributions(): Array<{
  extension: RegisteredExtension;
  rail: ExtensionRailContribution;
}> {
  return listRegisteredExtensions().flatMap((extension) =>
    extension.rail.map((rail) => ({ extension, rail })),
  );
}

export function listRegisteredProjectDashboardWidgets(): Array<{
  extension: RegisteredExtension;
  widget: ProjectDashboardWidgetContribution;
}> {
  return listRegisteredExtensions().flatMap((extension) =>
    extension.dashboardWidgets.map((widget) => ({ extension, widget })),
  );
}

export function createExtensionPorts(ports: ExtensionPorts): ExtensionPorts {
  return ports;
}

function createCapabilityRegistry<TContribution extends { id: string }>(): {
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
        items.set(contribution.id, contribution);
      },
    },
  };
}
