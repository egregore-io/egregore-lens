/**
 * Task 5 negative tests — conformance gate (throwing enforcement).
 *
 * Spec: docs/superpowers/specs/2026-06-21-contract-escapability-enforcement-design.md Pillar 3
 * Plan: docs/superpowers/plans/2026-06-21-contract-escapability-enforcement.md Task 5
 *
 * Criterion: exit is required on exclusive region claim (regionClaim:"exclusive") OR
 * takeover view — NOT on closePolicy:"locked" by itself (the root main chat is legitimately
 * locked + non-exclusive and must NOT require an exit).
 *
 * These tests are written RED-FIRST so they fail before the implementation and pass after.
 */
import { describe, expect, it, afterEach } from "vitest";
import {
  registerWorkbenchView,
  unregisterWorkbenchView,
} from "@/ui/workbench/protocol";
import type { WorkbenchViewDefinition } from "@/ui/workbench/protocol";
import {
  assertExclusiveInputHasExit,
  assertWorkbenchViewHasExit,
} from "./conformanceGate";
import type { SurfaceOpenInput } from "../protocol/tiling";
import type { RegionExit } from "../protocol/tiling";

// ---------------------------------------------------------------------------
// Helper exit values
// ---------------------------------------------------------------------------
const exitDeactivate: RegionExit = { kind: "deactivate-view", viewId: "test-view" };
const exitCloseSurface: RegionExit = { kind: "close-surface", surfaceId: "surf-1" };

// ---------------------------------------------------------------------------
// 1. Dynamic exclusive openSurface without exit must throw
// ---------------------------------------------------------------------------
describe("assertExclusiveInputHasExit — dynamic layout.openSurface gate", () => {
  it("throws when regionClaim:'exclusive' is set without an exit", () => {
    const input: SurfaceOpenInput = {
      kind: "extension",
      regionClaim: "exclusive",
    };
    expect(() => assertExclusiveInputHasExit(input)).toThrow(
      /exclusive.*exit/i,
    );
  });

  it("does NOT throw when regionClaim:'exclusive' has a valid exit", () => {
    const input: SurfaceOpenInput = {
      kind: "extension",
      regionClaim: "exclusive",
      exit: exitCloseSurface,
    };
    expect(() => assertExclusiveInputHasExit(input)).not.toThrow();
  });

  it("does NOT throw for a shared surface without exit", () => {
    const input: SurfaceOpenInput = {
      kind: "extension",
      regionClaim: "shared",
    };
    expect(() => assertExclusiveInputHasExit(input)).not.toThrow();
  });

  it("does NOT throw for a surface with no regionClaim (defaults to shared)", () => {
    const input: SurfaceOpenInput = { kind: "chat" };
    expect(() => assertExclusiveInputHasExit(input)).not.toThrow();
  });

  it("does NOT throw for a locked surface (closePolicy:'locked') without exit — locked alone is not a trap criterion", () => {
    const input: SurfaceOpenInput = {
      kind: "chat",
      closePolicy: "locked",
    };
    expect(() => assertExclusiveInputHasExit(input)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 2. registerWorkbenchView — takeover view without exit must throw
// ---------------------------------------------------------------------------
describe("assertWorkbenchViewHasExit — registerWorkbenchView gate", () => {
  afterEach(() => {
    // Clean up any test views registered so registry stays clean
    unregisterWorkbenchView("test-takeover-view");
    unregisterWorkbenchView("test-takeover-view-good");
  });

  it("throws when a takeover view composition has no exit", () => {
    // Cast to bypass the type gate — we want the runtime gate to throw, and
    // the @ts-expect-error below documents that omitting exit is a type error too.
    const badComposition = {
      // No exit here — this is the bad case the runtime gate must catch
      surfaces: [
        {
          surfaceId: "test-surf",
          kind: "extension" as const,
          title: "Test",
          regionAffinity: "main" as const,
          regionClaim: "exclusive" as const,
          exit: exitDeactivate,
        },
      ],
    };
    const view = {
      id: "test-takeover-view",
      title: "Test Takeover",
      composition: badComposition,
    } as unknown as WorkbenchViewDefinition;
    expect(() => assertWorkbenchViewHasExit(view)).toThrow(/exit.*required.*takeover/i);
  });

  it("does NOT throw when a takeover view composition has a valid exit", () => {
    const view: WorkbenchViewDefinition = {
      id: "test-takeover-view-good",
      title: "Test Takeover Good",
      composition: {
        exit: exitDeactivate,
        surfaces: [],
      },
    };
    expect(() => assertWorkbenchViewHasExit(view)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 3. home exit on a takeover-owned region must throw
// ---------------------------------------------------------------------------
describe("home exit on takeover-owned region", () => {
  it("throws when a home exit is applied to a surface that is companionOf a takeover (takeover-unsafe)", () => {
    const input: SurfaceOpenInput = {
      kind: "extension",
      regionClaim: "exclusive",
      companionOf: { extensionId: "lens.projects", extensionSurfaceId: "project-coding" },
      exit: { kind: "home", target: { kind: "page", title: "Projects" } },
    };
    expect(() => assertExclusiveInputHasExit(input)).toThrow(/home.*takeover/i);
  });

  it("does NOT throw when a non-companion exclusive surface uses a home exit (non-takeover context)", () => {
    const input: SurfaceOpenInput = {
      kind: "page",
      regionClaim: "exclusive",
      // No companionOf — this is a non-takeover exclusive surface
      exit: { kind: "home", target: { kind: "page", title: "Projects" } },
    };
    // home is valid on non-takeover exclusive surfaces
    expect(() => assertExclusiveInputHasExit(input)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 4. host.views.register (via extensionHost) — extension takeover view without exit throws
//    This covers the c_extension_view_gate: extension views are forwarded into
//    registerWorkbenchView, so an extension-defined takeover without exit must also throw.
// ---------------------------------------------------------------------------
describe("registerWorkbenchView — rejects a view with exclusive surface but missing view-level exit", () => {
  afterEach(() => {
    unregisterWorkbenchView("ext-no-exit");
  });

  it("throws when the view has an exclusive surface seed but no view-level exit", () => {
    const badComposition = {
      // No exit on composition — the gate must reject this
      surfaces: [
        {
          surfaceId: "ext-surf",
          kind: "extension" as const,
          title: "Ext Surf",
          regionAffinity: "main" as const,
          regionClaim: "exclusive" as const,
          exit: exitDeactivate,
        },
      ],
    };
    const view = {
      id: "ext-no-exit",
      title: "Ext No Exit",
      composition: badComposition,
    } as unknown as WorkbenchViewDefinition;
    // registerWorkbenchView must call the gate and throw
    expect(() => registerWorkbenchView(view)).toThrow(/exit.*required.*takeover/i);
  });
});
