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
