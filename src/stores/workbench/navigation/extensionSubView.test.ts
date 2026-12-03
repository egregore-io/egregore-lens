import { afterEach, describe, expect, it, vi } from "vitest";
import {
  extensionSubViewFor,
  registerExtensionSubView,
  requestExtensionSubView,
  resetExtensionSubViewsForTests,
  subscribeExtensionSubViewRequests,
  takeExtensionSubViewRequest,
} from "./extensionSubView";
import { createNavigationEffects, type NavigationEffectDeps } from "./navigationEffects";
import { viewRefKey, type ViewRef } from "./viewRef";

afterEach(() => resetExtensionSubViewsForTests());

const base = {
  kind: "extension-surface" as const,
  extensionId: "lens.projects",
  extensionSurfaceId: "projects-dashboard",
  params: { projectId: "p1" },
};

describe("extension sub-views in navigation (C-005)", () => {
  it("leaves the history key unchanged for the default view and adds the sub-view otherwise", () => {
    const plain: ViewRef = { ...base };
    expect(viewRefKey({ ...base, subView: {} })).toBe(viewRefKey(plain));
    expect(viewRefKey({ ...base, subView: { tab: "nerve-center" } })).not.toBe(viewRefKey(plain));
    expect(viewRefKey({ ...base, subView: { tab: "decisions" } })).not.toBe(
      viewRefKey({ ...base, subView: { tab: "nerve-center" } }),
    );
  });

  it("derives a surface's current sub-view from its adapter, none for its default, nothing after unregister", () => {
    let current: Record<string, string> | null = null;
    const unregister = registerExtensionSubView("cc-main", { get: () => current });
    // A second instance of the same contribution (a split) has its own.
    registerExtensionSubView("cc-split", { get: () => ({ tab: "decisions" }) });
    expect(extensionSubViewFor("cc-main")).toBeNull();
    current = { tab: "threads" };
    expect(extensionSubViewFor("cc-main")).toEqual({ tab: "threads" });
    expect(extensionSubViewFor("cc-split")).toEqual({ tab: "decisions" });
    unregister();
    expect(extensionSubViewFor("cc-main")).toBeNull();
  });

  it("keeps a restore request until the surface whose params match takes it", () => {
    const listener = vi.fn();
    subscribeExtensionSubViewRequests("lens.projects", "projects-dashboard", listener);
    requestExtensionSubView({ ...base, subView: { tab: "nerve-center", page: "plans:x" } });
    expect(listener).toHaveBeenCalledOnce();
    // Another project's surface does not take it.
    expect(takeExtensionSubViewRequest("lens.projects", "projects-dashboard", (p) => p.projectId === "p2")).toBeUndefined();
    expect(takeExtensionSubViewRequest("lens.projects", "projects-dashboard", (p) => p.projectId === "p1")).toEqual({
      subView: { tab: "nerve-center", page: "plans:x" },
    });
    expect(takeExtensionSubViewRequest("lens.projects", "projects-dashboard", () => true)).toBeUndefined();
    // A request naming an exact instance is only that instance's.
    requestExtensionSubView({ ...base, subView: { tab: "threads" }, surfaceId: "cc-b" });
    expect(takeExtensionSubViewRequest("lens.projects", "projects-dashboard", () => true, "cc-a")).toBeUndefined();
    expect(takeExtensionSubViewRequest("lens.projects", "projects-dashboard", () => true, "cc-b")).toEqual({ subView: { tab: "threads" } });
    // A ref without a sub-view asks for the default view.
    requestExtensionSubView({ ...base });
    expect(takeExtensionSubViewRequest("lens.projects", "projects-dashboard", () => true)).toEqual({ subView: null });
  });

  it("hands a realized extension ref's sub-view to the surface (Back/Forward)", () => {
    const requestDep = vi.fn();
    const deps: NavigationEffectDeps = {
      activateView: vi.fn(),
      deactivateView: vi.fn(),
      focusMainChat: vi.fn(),
      loadSession: vi.fn(async () => {}),
      openExtensionSurface: vi.fn(),
      openAppPage: vi.fn(),
      openTerminalSurface: vi.fn(),
      closePane: vi.fn(),
      restoreMarketplace: vi.fn(),
      requestExtensionSubView: requestDep,
    };
    const effects = createNavigationEffects(deps);
    effects.enterView({ ...base, subView: { tab: "decisions" } });
    const entry = { extensionId: base.extensionId, extensionSurfaceId: base.extensionSurfaceId, params: base.params };
    expect(requestDep).toHaveBeenCalledWith({ ...entry, subView: { tab: "decisions" } });
    effects.enterView({ ...base });
    expect(requestDep).toHaveBeenLastCalledWith(entry);
    // The seat navigation realized takes it, not the ref's old (floated or
    // closed) seat.
    (deps.openExtensionSurface as ReturnType<typeof vi.fn>).mockReturnValueOnce("cc-tiled");
    effects.enterView({ ...base, subView: { tab: "threads" }, surfaceId: "cc-float" });
    expect(requestDep).toHaveBeenLastCalledWith({ ...entry, subView: { tab: "threads" }, surfaceId: "cc-tiled" });
  });
});
