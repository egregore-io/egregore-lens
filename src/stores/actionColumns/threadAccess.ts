import type { BoardThreadSource } from "./threadLifecycle";
import { LensStoreError } from "@/threads/storage/transport";

type Registry = {
  manifest(id: string): { id: string; uses?: readonly string[] } | undefined;
  extension(id: string): object | null | undefined;
  disabled(id: string): boolean;
  revision(): number;
};

// Board is a built-in extension with a backend-only companion manifest.
// The companion never goes through UI activation.
export function bindBoardThreads(source: BoardThreadSource, registry: Registry): BoardThreadSource {
  const id = "lens.action-board";
  const manifest = registry.manifest(id);
  const extension = registry.extension(id);
  const revision = registry.revision();
  const current = () => manifest?.id === id && manifest.uses?.includes("threads")
    && extension && registry.extension(id) === extension && !registry.disabled(id)
    && registry.manifest(id) === manifest && registry.revision() === revision;
  if (!current()) throw new LensStoreError("forbidden", "Board discussions unavailable");
  return {
    actionItems: source.actionItems,
    generation: () => current() ? source.generation() : null,
  };
}

export async function installedBoardThreads(source: BoardThreadSource) {
  const [plugins, extensions] = await Promise.all([
    import("@/plugin/registerManifestPlugins"), import("@/stores/extensions/extensionHost"),
  ]);
  return bindBoardThreads(source, {
    manifest: plugins.getRegisteredPluginManifest,
    extension: extensions.getRegisteredExtension,
    disabled: extensions.registeredExtensionIsDisabled,
    revision: extensions.registeredExtensionsRevision,
  });
}
