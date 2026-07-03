/**
 * P1-6 conformance gate — uniqueness invariants. TDD RED-FIRST: these fail
 * until the gate mechanizes B5 (within-plugin contribution-id uniqueness) +
 * B6 (plugin namespace / last-segment uniqueness).
 *
 * Source: internal/design/plugin-contracts-v1.md §6 (single-renderer /
 * single-source) + internal/plans/p1-6-entry-points.md (B5/B6). The error
 * contract is contract §6: `[plugin-gate] <id>: <locus> <violation>. <fix>.`
 */
import { afterEach, describe, expect, it } from "vitest";
import type { ComponentType } from "react";
import type { ExtensionHost, ExtensionMeta } from "@/ports";
import { registerBundledExtension, unregisterExtension } from "@/stores/extensions/extensionHost";

const Icon: ComponentType<{ className?: string }> = () => null;
const meta = (id: string): ExtensionMeta => ({
  id,
  name: "Test",
  description: "unit test extension",
  status: "installed",
  Icon,
});

const INSTALLED = [
  "lens.dup",
  "lens.alpha",
  "other.alpha",
  "lens.gamma",
  "lens.raildup",
];

afterEach(async () => {
  for (const id of INSTALLED) {
    await unregisterExtension(id);
  }
});

// ---------------------------------------------------------------------------
// B5 — within-plugin contribution-id uniqueness (invariant #6)
// ---------------------------------------------------------------------------
describe("B5 — within-plugin contribution-id uniqueness", () => {
  it("throws when a plugin registers two surfaces with the same id", () => {
    const install = (host: ExtensionHost) => {
      host.surfaces.register({
        id: "dup",
        label: "A",
        description: "first",
        preferredChrome: "main",
        preferredSlot: "main",
        headerInset: "offset",
        Render: () => null,
      });
      host.surfaces.register({
        id: "dup",
        label: "B",
        description: "second",
        preferredChrome: "main",
        preferredSlot: "main",
        headerInset: "offset",
        Render: () => null,
      });
    };
    expect(() => registerBundledExtension(meta("lens.dup"), install)).toThrow(
      /\[plugin-gate\] lens\.dup: surfaces\.register\("dup"\).*unique within a plugin/s,
    );
  });

  it("throws when a plugin registers two rail contributions with the same id", () => {
    const install = (host: ExtensionHost) => {
      host.rail.register({ id: "section", label: "A", surfaceId: "a", Render: () => null });
      host.rail.register({ id: "section", label: "B", surfaceId: "b", Render: () => null });
    };
    expect(() => registerBundledExtension(meta("lens.raildup"), install)).toThrow(
      /\[plugin-gate\] lens\.raildup: rail\.register\("section"\).*unique within a plugin/s,
    );
  });
});

// ---------------------------------------------------------------------------
// B6 — plugin namespace (id last-segment) uniqueness (invariant #6, namespace)
// ---------------------------------------------------------------------------
describe("B6 — plugin namespace (last-segment) uniqueness", () => {
  it("throws when two plugins' ids share the last segment (namespace collision)", () => {
    registerBundledExtension(meta("lens.alpha"), (host) => {
      host.surfaces.register({
        id: "main",
        label: "Alpha",
        description: "first plugin",
        preferredChrome: "main",
        preferredSlot: "main",
        headerInset: "offset",
        Render: () => null,
      });
    });
    expect(() =>
      registerBundledExtension(meta("other.alpha"), (host) => {
        host.surfaces.register({
          id: "main",
          label: "Other Alpha",
          description: "colliding plugin",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          Render: () => null,
        });
      }),
    ).toThrow(
      /\[plugin-gate\] other\.alpha: manifest namespace "alpha".*owned by plugin "lens\.alpha"/s,
    );
  });

  it("does NOT throw when the same plugin id re-registers (HMR / update)", () => {
    const install = (host: ExtensionHost) => {
      host.surfaces.register({
        id: "main",
        label: "Gamma",
        description: "same id re-install",
        preferredChrome: "main",
        preferredSlot: "main",
        headerInset: "offset",
        Render: () => null,
      });
    };
    registerBundledExtension(meta("lens.gamma"), install);
    expect(() => registerBundledExtension(meta("lens.gamma"), install)).not.toThrow();
  });
});
