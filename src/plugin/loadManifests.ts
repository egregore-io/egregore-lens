/**
 * P1-2/P1-7 — bundled manifest loading: read every `plugins/<id>/lens-plugin.json`
 * at BUILD time (vite glob), promote Raw → validated PluginManifest through the
 * gate, and hand the surface plane a declarative list it can render BEFORE any
 * plugin code loads.
 *
 * WAVE-2 SEAM (deliberate, editor-flagged): the glob is one `ManifestSource`
 * implementation. Runtime/marketplace installs provide another source later —
 * the loader shape does not change.
 *
 * Every rejection follows the gate error contract:
 *   `[plugin-gate] <id>: <locus> <violation>. <EXACT FIX>.`
 */
import {
  formatPluginGateError,
  validateRawPluginManifest,
  type PluginManifest,
} from "./manifest";

export type ManifestSource = () => readonly { folder: string; raw: unknown }[];

export type LoadedPluginManifest = {
  pluginId: string;
  folder: string;
  manifest: PluginManifest | null;
  /** Gate error text when the manifest failed promotion (fail alone, loud). */
  error: string | null;
};

function gateError(
  pluginId: string,
  locus: string,
  violation: string,
  fix: string,
): string {
  return formatPluginGateError({ pluginId, locus, violation, fix });
}

/** Wave-1 source: build-time glob over the bundled plugins folder. */
export function bundledManifestSource(): ManifestSource {
  const files = import.meta.glob("../../plugins/*/lens-plugin.json", {
    eager: true,
    import: "default",
  }) as Record<string, unknown>;
  return () =>
    Object.entries(files).map(([path, raw]) => ({
      folder: path.split("/").at(-2) ?? path,
      raw,
    }));
}

export function loadManifests(source: ManifestSource): LoadedPluginManifest[] {
  const loaded: LoadedPluginManifest[] = [];
  for (const { folder, raw } of source()) {
    // Fail ALONE: a promotion crash on one manifest must never abort the
    // pass (reviewer's pre-merge audit — the fail-alone invariant applies to
    // the loader itself, not just to registration).
    try {
      loaded.push(promoteManifest(folder, raw));
    } catch (error) {
      loaded.push({
        pluginId: folder,
        folder,
        manifest: null,
        error: gateError(
          folder,
          "lens-plugin.json",
          `manifest promotion crashed (${error instanceof Error ? error.message : String(error)})`,
          "Fix the manifest to match the schema in plugin-contracts-v1",
        ),
      });
    }
  }
  return loaded;
}

/** Raw JSON → validated manifest; every failure carries its exact fix. */
export function promoteManifest(
  folder: string,
  raw: unknown,
): LoadedPluginManifest {
  const result = validateRawPluginManifest(folder, raw);
  if (result.error) {
    return {
      pluginId: result.error.pluginId,
      folder,
      manifest: null,
      error: formatPluginGateError(result.error),
    };
  }
  return {
    pluginId: result.manifest.id,
    folder,
    manifest: result.manifest as PluginManifest,
    error: null,
  };
}
