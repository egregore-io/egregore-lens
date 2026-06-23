import { describe, expect, it } from "vitest";
import {
  surfaceOpenInputFromInstance,
  type SurfaceInstance,
  type SurfaceOpenInput,
} from "./tiling";
import {
  registerPaneContribution,
  getPaneContribution,
  type PaneContribution,
} from "./paneContributions";
import {
  createDefaultLayout,
  createIdFactory,
  openSurface,
  restoreRegion,
} from "./layoutReducer";
import { defaultDetachableForKind } from "@/ui/workbench/surfaces/surfacePaneIds";
import type { SurfaceKind } from "@/ui/workbench/protocol";

// ---------------------------------------------------------------------------
// Tests for the `detachable` declaration on surface shapes.
//
// Test approach: propagation + inline registry.
//
// Why NOT import src/ui/scaffolds/index.ts:
//   That module imports React components (ChatSurface, ExplorerSurface, …) and
//   SVG icons (lucide-react) which all use JSX/browser APIs — they fail in the
//   node test environment without a full mock tree. The scaffolds are tested
//   end-to-end by the conformance gate at boot; here we pin the PROTOCOL
//   contract instead.
//
// Two behavioral tests:
//   1. Propagation: `surfaceOpenInputFromInstance` copies `detachable` from
//      a SurfaceInstance back into a SurfaceOpenInput (protocol round-trip).
//   2. Registry contract: contributions registered WITH detachable:true are
//      returned correctly by getPaneContribution; one without is falsy.
// ---------------------------------------------------------------------------

describe("surfaceDetachable: protocol round-trip propagation", () => {
  it("surfaceOpenInputFromInstance copies detachable: true from the instance", () => {
    const instance: SurfaceInstance = {
      id: "s-1",
      kind: "chat",
      title: "Chat",
      closePolicy: "close-leaf",
      regionAffinity: "main",
      detachable: true,
    };
    const input = surfaceOpenInputFromInstance(instance);
    expect(input.detachable).toBe(true);
  });

  it("surfaceOpenInputFromInstance copies detachable: false from the instance", () => {
    const instance: SurfaceInstance = {
      id: "s-2",
      kind: "page",
      title: "Page",
      closePolicy: "close-leaf",
      regionAffinity: "main",
      detachable: false,
    };
    const input = surfaceOpenInputFromInstance(instance);
    expect(input.detachable).toBe(false);
  });

  it("surfaceOpenInputFromInstance omits detachable when it is undefined", () => {
    const instance: SurfaceInstance = {
      id: "s-3",
      kind: "settings",
      title: "Settings",
      closePolicy: "close-leaf",
      regionAffinity: "main",
    };
    const input = surfaceOpenInputFromInstance(instance);
    expect("detachable" in input).toBe(false);
  });
});

describe("surfaceDetachable: PaneContribution.detachable field", () => {
  it("a contribution registered with detachable: true is readable via getPaneContribution", () => {
    const stub: PaneContribution = {
      id: "test-detachable-eligible",
      kind: "native",
      title: "Test Eligible",
      detachable: true,
      Render: () => null,
    };
    registerPaneContribution(stub);
    expect(getPaneContribution("test-detachable-eligible")?.detachable).toBe(true);
  });

  it("a contribution registered WITHOUT detachable is falsy via getPaneContribution", () => {
    const stub: PaneContribution = {
      id: "test-detachable-ineligible",
      kind: "native",
      title: "Test Ineligible",
      Render: () => null,
    };
    registerPaneContribution(stub);
    const contrib = getPaneContribution("test-detachable-ineligible");
    expect(contrib?.detachable).toBeFalsy();
  });
});

describe("surfaceDetachable: SurfaceOpenInput carries detachable", () => {
  it("SurfaceOpenInput accepts detachable: true without type error", () => {
    const input: SurfaceOpenInput = {
      kind: "chat",
      detachable: true,
    };
    expect(input.detachable).toBe(true);
  });

  it("SurfaceOpenInput accepts detachable: false without type error", () => {
    const input: SurfaceOpenInput = {
      kind: "page",
      detachable: false,
    };
    expect(input.detachable).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Instance-level tests: materializeSurface must set detachable from kind when
// the input does not carry it explicitly.
//
// These guard against the regression where detachable was only propagated when
// SurfaceOpenInput carried it explicitly — meaning boot-path and default-region
// surfaces (chat, explorer, shell) materialised with detachable === undefined,
// hiding the Detach button on every surface except those opened via
// paneNavigation's "main" slot path.
// ---------------------------------------------------------------------------
describe("surfaceDetachable: instance-level detachable via kind default", () => {
  it("createDefaultLayout root main chat instance is detachable", () => {
    const ids = createIdFactory();
    const state = createDefaultLayout(ids);
    const chatSurface = Object.values(state.surfaces).find(
      (s) => s.kind === "chat",
    );
    expect(chatSurface).toBeDefined();
    expect(chatSurface!.detachable).toBe(true);
  });

  it("default-region explorer (restoreRegion right) instance is detachable", () => {
    const ids = createIdFactory();
    const state = createDefaultLayout(ids);
    const withRight = restoreRegion(state, "right", ids);
    const explorerSurface = Object.values(withRight.surfaces).find(
      (s) => s.kind === "explorer",
    );
    expect(explorerSurface).toBeDefined();
    expect(explorerSurface!.detachable).toBe(true);
  });

  it("openSurface({ kind: 'explorer', regionAffinity: 'right' }) produces a detachable instance", () => {
    const ids = createIdFactory();
    const base = createDefaultLayout(ids);
    const { state } = openSurface(
      base,
      { kind: "explorer", regionAffinity: "right", placement: "tab" },
      ids,
    );
    const explorerSurface = Object.values(state.surfaces).find(
      (s) => s.kind === "explorer",
    );
    expect(explorerSurface).toBeDefined();
    expect(explorerSurface!.detachable).toBe(true);
  });

  it("openSurface({ kind: 'shell', regionAffinity: 'bottom' }) produces a detachable instance", () => {
    const ids = createIdFactory();
    const base = createDefaultLayout(ids);
    const { state } = openSurface(
      base,
      { kind: "shell", regionAffinity: "bottom", placement: "tab" },
      ids,
    );
    const shellSurface = Object.values(state.surfaces).find(
      (s) => s.kind === "shell",
    );
    expect(shellSurface).toBeDefined();
    expect(shellSurface!.detachable).toBe(true);
  });

  it("ineligible kind 'page' does NOT get detachable: true from kind default", () => {
    const ids = createIdFactory();
    const base = createDefaultLayout(ids);
    const { state } = openSurface(
      base,
      { kind: "page", regionAffinity: "main", params: { contributionId: "agents" } },
      ids,
    );
    const pageSurface = Object.values(state.surfaces).find(
      (s) => s.kind === "page",
    );
    expect(pageSurface).toBeDefined();
    expect(pageSurface!.detachable).toBeFalsy();
  });
});

// ---------------------------------------------------------------------------
// defaultDetachableForKind: exact round-trip parity with the former
// `surfaceSupportsNativeWindow` heuristic. A kind is detachable only if it
// round-trips through its pane contribution id, so the native window can
// reconstruct the surface from `?pane=<id>` alone.
//
// Regression guard: an earlier hand-written switch returned `true` for
// `token-timeline`, but that kind borrows `events`' `internal_notes`
// contribution (token-timeline → internal_notes → events ≠ token-timeline),
// so detaching it would open the wrong pane. The instance-level tests above
// only exercised chat/explorer/shell/page, so they missed it — these pin the
// full eligible/ineligible split directly at the function.
// ---------------------------------------------------------------------------
describe("defaultDetachableForKind: round-trip parity", () => {
  // Each owns a pane contribution no other kind borrows → round-trips.
  const ELIGIBLE: SurfaceKind[] = [
    "chat",
    "explorer",
    "context",
    "shell",
    "events",
    "tool-detail",
    "auxiliary",
    "settings",
    "picker",
  ];
  // token-timeline + page resolve back to a different kind (events / chat);
  // extension's identity rides in params, not the kind.
  const INELIGIBLE: SurfaceKind[] = ["token-timeline", "page", "extension"];

  it.each(ELIGIBLE)("kind '%s' is detachable by default", (kind) => {
    expect(defaultDetachableForKind(kind)).toBe(true);
  });

  it.each(INELIGIBLE)("kind '%s' is NOT detachable by default", (kind) => {
    expect(defaultDetachableForKind(kind)).toBe(false);
  });

  it("token-timeline specifically is not detachable (it shares events' internal_notes contribution)", () => {
    expect(defaultDetachableForKind("token-timeline")).toBe(false);
  });
});
