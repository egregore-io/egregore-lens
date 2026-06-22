/**
 * Header-inset conformance gate tests.
 *
 * Gate rule: a surface that declares preferredSlot:"main" (extension) or
 * defaultPane.slot:"main" (native pane) MUST declare headerInset:"offset"|"under".
 * Non-main surfaces may omit it.
 */
import { describe, expect, it } from "vitest";
import { assertSurfaceDeclaresHeaderInset } from "./conformanceGate";
import type { ExtensionSurfaceContribution } from "@/ports/extensions/ExtensionPort";
import type { PaneContribution } from "@/ui/workbench/protocol";

describe("assertSurfaceDeclaresHeaderInset — extension surface", () => {
  it("throws when preferredSlot is main and headerInset is missing", () => {
    const surface = {
      id: "test-surface",
      label: "Test",
      description: "Test surface",
      preferredChrome: "main" as const,
      preferredSlot: "main" as const,
      Render: () => null,
    } as ExtensionSurfaceContribution;
    expect(() => assertSurfaceDeclaresHeaderInset(surface)).toThrow(
      /surface "test-surface" occupies main but does not declare headerInset/,
    );
  });

  it("does NOT throw when preferredSlot is main and headerInset is offset", () => {
    const surface: ExtensionSurfaceContribution = {
      id: "test-surface",
      label: "Test",
      description: "Test surface",
      preferredChrome: "main" as const,
      preferredSlot: "main" as const,
      headerInset: "offset",
      Render: () => null,
    };
    expect(() => assertSurfaceDeclaresHeaderInset(surface)).not.toThrow();
  });

  it("does NOT throw when preferredSlot is main and headerInset is under", () => {
    const surface: ExtensionSurfaceContribution = {
      id: "test-surface",
      label: "Test",
      description: "Test surface",
      preferredChrome: "main" as const,
      preferredSlot: "main" as const,
      headerInset: "under",
      Render: () => null,
    };
    expect(() => assertSurfaceDeclaresHeaderInset(surface)).not.toThrow();
  });

  it("does NOT throw when preferredSlot is right (non-main)", () => {
    const surface: ExtensionSurfaceContribution = {
      id: "test-surface",
      label: "Test",
      description: "Test surface",
      preferredChrome: "inspector" as const,
      preferredSlot: "right" as const,
      Render: () => null,
    };
    expect(() => assertSurfaceDeclaresHeaderInset(surface)).not.toThrow();
  });

  it("does NOT throw when preferredSlot is left (non-main)", () => {
    const surface: ExtensionSurfaceContribution = {
      id: "test-surface",
      label: "Test",
      description: "Test surface",
      preferredChrome: "rail" as const,
      preferredSlot: "left" as const,
      Render: () => null,
    };
    expect(() => assertSurfaceDeclaresHeaderInset(surface)).not.toThrow();
  });
});

describe("assertSurfaceDeclaresHeaderInset — native PaneContribution", () => {
  it("throws when defaultPane.slot is main and headerInset is missing", () => {
    const contribution = {
      id: "test-pane",
      kind: "native" as const,
      title: "Test",
      defaultPane: { slot: "main" as const },
      Render: () => null,
    } as PaneContribution;
    expect(() => assertSurfaceDeclaresHeaderInset(contribution)).toThrow(
      /surface "test-pane" occupies main but does not declare headerInset/,
    );
  });

  it("does NOT throw when defaultPane.slot is main and headerInset is offset", () => {
    const contribution: PaneContribution = {
      id: "test-pane",
      kind: "native",
      title: "Test",
      defaultPane: { slot: "main" as const },
      headerInset: "offset",
      Render: () => null,
    };
    expect(() => assertSurfaceDeclaresHeaderInset(contribution)).not.toThrow();
  });

  it("does NOT throw when defaultPane is absent (non-main default)", () => {
    const contribution: PaneContribution = {
      id: "test-pane",
      kind: "native",
      title: "Test",
      // No defaultPane — scaffold panes often have no default slot
      Render: () => null,
    };
    expect(() => assertSurfaceDeclaresHeaderInset(contribution)).not.toThrow();
  });

  it("does NOT throw when defaultPane.slot is right", () => {
    const contribution: PaneContribution = {
      id: "test-pane",
      kind: "native",
      title: "Test",
      defaultPane: { slot: "right" as const },
      Render: () => null,
    };
    expect(() => assertSurfaceDeclaresHeaderInset(contribution)).not.toThrow();
  });
});
