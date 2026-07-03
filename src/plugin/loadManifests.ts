/**
 * P1-2/P1-7 — bundled manifest loading: read every `plugins/<id>/lens-plugin.json`
 * at BUILD time (vite glob), promote Raw → validated PluginManifest through the
 * gate, and hand the surface plane a declarative list it can render BEFORE any
 * plugin code loads.
 *
 * WAVE-2 SEAM (deliberate, liv-flagged): the glob is one `ManifestSource`
 * implementation. Runtime/marketplace installs provide another source later —
 * the loader shape does not change.
 *
 * Every rejection follows the gate error contract:
 *   `[plugin-gate] <id>: <locus> <violation>. <EXACT FIX>.`
 */
import {
  PLUGIN_ID_PATTERN,
  pluginNamespace,
  type PluginManifest,
  type RawPluginManifest,
} from "./manifest";
import { isCapability } from "./capabilities";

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
  return `[plugin-gate] ${pluginId}: ${locus} ${violation}. ${fix}.`;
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
    // pass (beatrice's pre-merge audit — the fail-alone invariant applies to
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
  const fail = (locus: string, violation: string, fix: string) => ({
    pluginId: folder,
    folder,
    manifest: null,
    error: gateError(folder, locus, violation, fix),
  });

  if (typeof raw !== "object" || raw === null) {
    return fail("lens-plugin.json", "is not a JSON object", "Fix the manifest file");
  }
  const m = raw as RawPluginManifest;
  if (typeof m.id !== "string" || !PLUGIN_ID_PATTERN.test(m.id)) {
    return fail(
      "lens-plugin.json#id",
      `"${String(m.id)}" is not a valid plugin id`,
      'Use reverse-DNS lowercase, e.g. "lens.nexus"',
    );
  }
  if (m.id !== folder) {
    return fail(
      "lens-plugin.json#id",
      `plugin folder "${folder}" must match the manifest id "${m.id}"`,
      `Rename the folder to "${m.id}"`,
    );
  }
  if (typeof m.name !== "string" || !m.name) {
    return fail("lens-plugin.json#name", "missing name", "Add a display name");
  }
  if (typeof m.version !== "string" || !m.version) {
    return fail("lens-plugin.json#version", "missing version", "Add a semver version");
  }
  if (m.capabilities !== undefined && !Array.isArray(m.capabilities)) {
    return fail(
      "lens-plugin.json#capabilities",
      "capabilities must be an array",
      "Use a JSON array of capability strings",
    );
  }
  for (const capability of m.capabilities ?? []) {
    if (!isCapability(capability)) {
      return fail(
        "lens-plugin.json#capabilities",
        `unknown capability "${capability}"`,
        "Use a capability from the contract's closed set (contract §5)",
      );
    }
  }
  if (m.contributes !== undefined && (typeof m.contributes !== "object" || m.contributes === null || Array.isArray(m.contributes))) {
    return fail(
      "lens-plugin.json#contributes",
      "contributes must be an object",
      "Use { surfaces: [...], rail: [...], commands: [...] }",
    );
  }
  for (const plane of ["surfaces", "rail", "commands"] as const) {
    const value = m.contributes?.[plane];
    if (value !== undefined && !Array.isArray(value)) {
      return fail(
        `lens-plugin.json#contributes.${plane}`,
        `contributes.${plane} must be an array`,
        "Use a JSON array of contribution objects",
      );
    }
  }
  if (m.sidecars !== undefined && !Array.isArray(m.sidecars)) {
    return fail(
      "lens-plugin.json#sidecars",
      "sidecars must be an array",
      "Use a JSON array of sidecar declarations",
    );
  }
  const surfaces = m.contributes?.surfaces ?? [];
  const seenSurfaceIds = new Set<string>();
  for (const [index, surface] of surfaces.entries()) {
    const locus = `lens-plugin.json#contributes.surfaces[${index}]`;
    if (!surface.id) {
      return fail(locus, "surface without an id", "Add an id");
    }
    if (seenSurfaceIds.has(surface.id)) {
      return fail(
        locus,
        `duplicate surface id "${surface.id}"`,
        "Contribution ids must be unique within a plugin",
      );
    }
    seenSurfaceIds.add(surface.id);
    const slot = surface.slot ?? "main";
    if (
      slot === "main" &&
      surface.headerInset !== "offset" &&
      surface.headerInset !== "under"
    ) {
      return fail(
        locus,
        `surface "${surface.id}" declares slot "main" without headerInset`,
        'Add "headerInset": "offset" | "under"',
      );
    }
    if (slot !== "main" && surface.headerInset !== undefined) {
      return fail(
        locus,
        `surface "${surface.id}" declares headerInset outside the main slot`,
        'headerInset is only valid for main surfaces. Remove "headerInset"',
      );
    }
  }
  if ((m.sidecars?.length ?? 0) > 0 && !(m.capabilities ?? []).includes("sidecar")) {
    return fail(
      "lens-plugin.json#sidecars",
      "sidecars declared without the sidecar capability",
      'Add "sidecar" to capabilities',
    );
  }
  // Namespace derivation must not throw past this point.
  pluginNamespace(m.id);
  return {
    pluginId: m.id,
    folder,
    manifest: m as PluginManifest,
    error: null,
  };
}
