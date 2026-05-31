import type {
  ExtensionHost,
  ExtensionInstaller,
  ExtensionMeta,
  ExtensionPorts,
  ExtensionRailContribution,
  ExtensionSurfaceContribution,
  RegisteredExtension,
} from "@/ports/ExtensionPort";

const extensionRegistry = new Map<string, RegisteredExtension>();

export function registerBundledExtension(
  meta: ExtensionMeta,
  install: ExtensionInstaller,
): RegisteredExtension {
  const rail = new Map<string, ExtensionRailContribution>();
  const surfaces = new Map<string, ExtensionSurfaceContribution>();
  const host: ExtensionHost = {
    meta,
    ports: {},
    rail: {
      get(contributionId) {
        return rail.get(contributionId) ?? null;
      },
      list() {
        return Array.from(rail.values());
      },
      register(contribution) {
        rail.set(contribution.id, contribution);
      },
    },
    surfaces: {
      get(surfaceId) {
        return surfaces.get(surfaceId) ?? null;
      },
      list() {
        return Array.from(surfaces.values());
      },
      register(surface) {
        surfaces.set(surface.id, surface);
      },
    },
    async dispose() {
      rail.clear();
      surfaces.clear();
    },
  };

  install(host);
  const extension: RegisteredExtension = {
    ...meta,
    rail: host.rail.list(),
    surfaces: host.surfaces.list(),
  };
  extensionRegistry.set(meta.id, extension);
  return extension;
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

export function createExtensionPorts(ports: ExtensionPorts): ExtensionPorts {
  return ports;
}
