/**
 * P1-1 — @lens/plugin contract types. Type-level TDD: the frozen contract's
 * own §1 nexus manifest sample MUST typecheck as `PluginManifest` (positive),
 * and the violations the contract calls impossible-to-express MUST be type
 * errors (`@ts-expect-error`). Runtime asserts cover the frozen constants the
 * gate (P1-6) will validate against.
 *
 * Source: internal/design/plugin-contracts-v1.md §1/§2/§5.
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  PLUGIN_CAPABILITIES,
  PLUGIN_ID_PATTERN,
  isCapability,
  isFixedCapability,
  isPluginOpenCapability,
  pluginNamespace,
  PluginInteropError,
} from "@lens/plugin";
import type {
  Capability,
  LensPlugin,
  MainPluginSurfaceContribution,
  OtherPluginSurfaceContribution,
  PluginManifest,
  RawPluginManifest,
  PluginPanePickerContribution,
  PluginSettingContribution,
  PluginInteropAPI,
  PluginInteropErrorCode,
} from "@lens/plugin";

it("public interop review is navigation-only and errors remain forward-compatible", () => {
  expectTypeOf<Parameters<PluginInteropAPI["reviewAccess"]>[0]>().toEqualTypeOf<{ pluginId: string }>();
  expectTypeOf<ReturnType<PluginInteropAPI["reviewAccess"]>>().toEqualTypeOf<Promise<void>>();
  const known: PluginInteropErrorCode = "transport_failed";
  // @ts-expect-error future host codes are not falsely advertised as known
  const unknown: PluginInteropErrorCode = "future_host_error";
  expect(new PluginInteropError(known, true).outcomeUnknown).toBe(true);
  expect(new PluginInteropError(unknown).code).toBe("future_host_error");
});

// ---------------------------------------------------------------------------
// 1. The contract's own §1 nexus manifest sample fits PluginManifest (positive)
// ---------------------------------------------------------------------------
describe("PluginManifest — nexus §1 sample typechecks", () => {
  const nexus: PluginManifest = {
    id: "lens.nexus",
    name: "Nexus",
    version: "0.1.0",
    description: "The nexus bus: channels, agents, sessions, notifications.",
    kernel: ">=1 <2",
    contributes: {
      surfaces: [
        {
          id: "nexus",
          label: "Nexus",
          slot: "main",
          chrome: "main",
          headerInset: "offset",
          restorableParams: ["view"],
        },
        {
          id: "nexus-conversation",
          label: "Nexus",
          slot: "main",
          chrome: "main",
          headerInset: "offset",
          listed: false,
          restorableParams: ["mode", "target"],
        },
        {
          id: "nexus-pane",
          label: "Nexus",
          slot: "right",
          chrome: "inspector",
          listed: false,
          regionClaim: "exclusive",
          companionOf: "nexus",
        },
      ],
      rail: [{ id: "nexus-section", placement: "section", label: "Nexus" }],
      commands: [{ id: "open-dashboard", title: "Nexus: Open dashboard" }],
      panePicker: [
        {
          id: "open-pane",
          title: "Open Nexus pane",
          surfaceId: "nexus-pane",
          defaultRegion: "right",
          defaultPlacement: "tab",
          params: { source: "contract" },
        },
      ],
    },
    capabilities: ["storage", "events:session", "network:localhost", "sidecar"],
    frontend: { entry: "ui" },
    backend: { kind: "python", module: "lens_nexus.backend" },
    sidecars: [
      {
        id: "gateway",
        command: ["nexus", "daemon"],
        health: { kind: "http", url: "/api/v1/capabilities" },
        restart: "backoff",
      },
    ],
    activation: ["onSurface:nexus", "onRail:nexus-section", "onBoot:sidecars"],
  };

  it("compiles and carries the nexus id", () => {
    expectTypeOf(nexus).toMatchTypeOf<PluginManifest>();
    expect(nexus.id).toBe("lens.nexus");
    expect(nexus.capabilities).toContain("storage");
  });

  it("a non-main surface carries no headerInset (discriminated union)", () => {
    const pane = nexus.contributes.surfaces?.[2];
    expect(pane?.slot).toBe("right");
    expect(pane?.headerInset).toBeUndefined();
  });

  it("pane picker contributions type as openable plugin surfaces", () => {
    const picker = nexus.contributes.panePicker?.[0];
    expectTypeOf(picker).toMatchTypeOf<PluginPanePickerContribution | undefined>();
    expect(picker?.surfaceId).toBe("nexus-pane");
  });
});

// ---------------------------------------------------------------------------
// 2. Impossible-to-express violations are TYPE ERRORS (negative)
// ---------------------------------------------------------------------------
describe("PluginManifest — inexpressible violations are type errors", () => {
  it("rejects a main surface without headerInset", () => {
    // @ts-expect-error main-slot surfaces MUST declare headerInset (invariant #4/#5)
    const bad: MainPluginSurfaceContribution = { id: "x", label: "X", slot: "main", chrome: "main" };
    expect(bad.slot).toBe("main");
  });

  it("rejects a non-main surface WITH headerInset", () => {
    // @ts-expect-error headerInset is forbidden on non-main surfaces
    const bad: OtherPluginSurfaceContribution = { id: "x", label: "X", slot: "right", chrome: "rail", headerInset: "offset" };
    expect(bad.slot).toBe("right");
  });

  it("rejects an unknown capability string", () => {
    // @ts-expect-error capabilities is a closed union — "nope" is not in v1
    const bad: Capability = "nope";
    expect(bad as string).toBe("nope");
  });

  it("rejects a capabilities array with an unknown capability", () => {
    // @ts-expect-error manifest capabilities must be from the closed Capability set
    const badCaps: readonly Capability[] = ["storage", "definitely-not-a-capability"];
    expect(badCaps).toContain("storage");
  });

  it("rejects an invalid pane picker placement", () => {
    const bad: PluginPanePickerContribution = {
      id: "bad",
      title: "Bad",
      surfaceId: "nexus-pane",
      // @ts-expect-error pane picker placement is a closed contract
      defaultPlacement: "window",
    };
    expect(bad.id).toBe("bad");
  });
});

// ---------------------------------------------------------------------------
// 3. RawPluginManifest allows what the gate later rejects (raw → validated)
// ---------------------------------------------------------------------------
describe("RawPluginManifest — loose JSON shape pre-gate", () => {
  it("accepts a main surface WITHOUT headerInset (gate rejects this later)", () => {
    const raw: RawPluginManifest = {
      id: "lens.sloppy",
      name: "Sloppy",
      version: "0.1.0",
      contributes: {
        surfaces: [
          { id: "sloppy", label: "Sloppy", slot: "main", chrome: "main" },
        ],
      },
      capabilities: ["storage"],
    };
    // This is exactly the fixture the P1-6 gate must reject at registration.
    expect(raw.contributes?.surfaces?.[0]?.headerInset).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 4. Frozen constants + helpers the gate validates against
// ---------------------------------------------------------------------------
describe("frozen constants", () => {
  it("PLUGIN_ID_PATTERN matches dotted lowercase ids and rejects bare/local ones", () => {
    expect(PLUGIN_ID_PATTERN.test("lens.nexus")).toBe(true);
    expect(PLUGIN_ID_PATTERN.test("lens.action.board")).toBe(true);
    expect(PLUGIN_ID_PATTERN.test("nexus")).toBe(false); // bare — must have >=2 segments
    expect(PLUGIN_ID_PATTERN.test("Lens.Nexus")).toBe(false); // uppercase rejected
  });

  it("pluginNamespace returns the last dotted segment (the wire namespace)", () => {
    expect(pluginNamespace("lens.nexus")).toBe("nexus");
    expect(pluginNamespace("lens.action.board")).toBe("board");
  });

  it("PLUGIN_CAPABILITIES is the closed v1 fixed set", () => {
    expect(PLUGIN_CAPABILITIES).toContain("storage");
    expect(PLUGIN_CAPABILITIES).toContain("kernel:sessions:read");
    expect(PLUGIN_CAPABILITIES).not.toContain("nope");
    expect(PLUGIN_CAPABILITIES).not.toContain("plugin:foo:open"); // templated — separate
  });

  it("isCapability accepts fixed + templated open, rejects unknown", () => {
    expect(isFixedCapability("events:turn")).toBe(true);
    expect(isFixedCapability("nope")).toBe(false);
    expect(isPluginOpenCapability("plugin:lens.nexus:open")).toBe(true);
    expect(isPluginOpenCapability("plugin:nexus:open")).toBe(false); // bare id rejected
    expect(isCapability("events:fleet")).toBe(true);
    expect(isCapability("events:session-stream")).toBe(true);
    expect(isCapability("plugin:lens.nexus:open")).toBe(true);
    expect(isCapability("nope")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 5. LensPlugin activate/deactivate compiles against ctx
// ---------------------------------------------------------------------------
describe("LensPlugin", () => {
  it("a minimal plugin compiles against the ctx contract", () => {
    const plugin: LensPlugin = {
      activate(ctx) {
        ctx.surfaces.bind("nexus", () => null);
        ctx.commands.bind("open-dashboard", () => ctx.nav.openSurface("nexus"));
      },
    };
    expect(typeof plugin.activate).toBe("function");
  });

  it("a plugin can bind manifest-declared header-right controls through ctx", () => {
    const plugin: LensPlugin = {
      activate(ctx) {
        ctx.surfaces.bind("nexus", () => null, {
          HeaderRightControls: ({ pane }) => {
            expect(pane.params).toBeDefined();
            return null;
          },
        });
      },
    };
    expect(typeof plugin.activate).toBe("function");
  });

  it("plugin settings contributions expose route, rail, and data-boundary fields", () => {
    const settings: PluginSettingContribution = {
      id: "settings",
      title: "Plugin settings",
      category: "plugin",
      surfaceId: "settings-pane",
      dataBoundary: "plugin",
      rail: { label: "Plugin settings", order: 50 },
    };

    expectTypeOf(settings).toMatchTypeOf<PluginSettingContribution>();
    expect(settings.dataBoundary).toBe("plugin");
  });
});
