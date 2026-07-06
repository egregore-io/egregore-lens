import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getOverlay,
  registerOverlay,
  __resetOverlayRegistryForTest,
} from "./overlayRegistry";
import type { OverlayRenderProps } from "./overlayRegistry";

beforeEach(() => {
  __resetOverlayRegistryForTest();
});

describe("registerOverlay / getOverlay", () => {
  it("returns null for an unregistered kind", () => {
    expect(getOverlay("command-palette")).toBeNull();
  });

  it("returns the registered component after registration", () => {
    const FakeComponent = vi.fn((_props: OverlayRenderProps<"command-palette">) => null);
    registerOverlay("command-palette", FakeComponent);
    expect(getOverlay("command-palette")).toBe(FakeComponent);
  });

  it("returns null for a different kind when only one is registered", () => {
    const FakeComponent = vi.fn((_props: OverlayRenderProps<"command-palette">) => null);
    registerOverlay("command-palette", FakeComponent);
    expect(getOverlay("create-project")).toBeNull();
  });

  it("allows registering and retrieving multiple kinds independently", () => {
    const PaletteComp = vi.fn((_props: OverlayRenderProps<"command-palette">) => null);
    const ProjectComp = vi.fn((_props: OverlayRenderProps<"create-project">) => null);
    registerOverlay("command-palette", PaletteComp);
    registerOverlay("create-project", ProjectComp);
    expect(getOverlay("command-palette")).toBe(PaletteComp);
    expect(getOverlay("create-project")).toBe(ProjectComp);
  });

  it("allows idempotent registration of the same component for the same kind", () => {
    const Comp1 = vi.fn((_props: OverlayRenderProps<"command-palette">) => null);
    registerOverlay("command-palette", Comp1);
    registerOverlay("command-palette", Comp1);
    expect(getOverlay("command-palette")).toBe(Comp1);
  });

  it("rejects a different component for an already registered kind", () => {
    const Comp1 = vi.fn((_props: OverlayRenderProps<"command-palette">) => null);
    const Comp2 = vi.fn((_props: OverlayRenderProps<"command-palette">) => null);
    registerOverlay("command-palette", Comp1);
    expect(() => registerOverlay("command-palette", Comp2)).toThrow(
      /\[overlay-gate\].*"command-palette".*different component/s,
    );
    expect(getOverlay("command-palette")).toBe(Comp1);
  });
});
