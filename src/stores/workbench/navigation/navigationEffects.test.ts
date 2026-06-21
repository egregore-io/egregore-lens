import { describe, expect, it, vi } from "vitest";
import { createNavigationEffects, type NavigationEffectDeps } from "./navigationEffects";
import type { ViewRef } from "./viewRef";

function stubDeps(over: Partial<NavigationEffectDeps> = {}): NavigationEffectDeps {
  return {
    activateView: vi.fn(),
    deactivateView: vi.fn(),
    focusMainChat: vi.fn(),
    loadSession: vi.fn(async () => {}),
    openExtensionSurface: vi.fn(),
    openAppPage: vi.fn(),
    closePane: vi.fn(),
    setRestoringView: vi.fn(),
    restoreMarketplace: vi.fn(),
    ...over,
  };
}

describe("createNavigationEffects.enterView", () => {
  it("ACTIVATES a takeover with its params (does NOT deactivate)", () => {
    const deps = stubDeps();
    const effects = createNavigationEffects(deps);
    const ref: ViewRef = {
      kind: "takeover",
      viewDefId: "coding",
      params: { projectId: "p1", sessionId: "s1" },
    };
    effects.enterView(ref);
    expect(deps.activateView).toHaveBeenCalledWith("coding", { projectId: "p1", sessionId: "s1" });
    expect(deps.deactivateView).not.toHaveBeenCalled();
  });

  it("focuses main chat for a session", () => {
    const deps = stubDeps();
    createNavigationEffects(deps).enterView({ kind: "session", sessionId: "s1" });
    expect(deps.setRestoringView).toHaveBeenCalledWith({ kind: "session", sessionId: "s1" });
    expect(deps.focusMainChat).toHaveBeenCalled();
    expect(deps.loadSession).toHaveBeenCalledWith("s1");
  });

  it("marks the restoring view for EVERY kind (general suppression), not just sessions", () => {
    const takeover: ViewRef = { kind: "takeover", viewDefId: "settings", params: {} };
    const deps = stubDeps();
    createNavigationEffects(deps).enterView(takeover);
    expect(deps.setRestoringView).toHaveBeenCalledWith(takeover);
    const page: ViewRef = { kind: "app-page", page: "agents" };
    const deps2 = stubDeps();
    createNavigationEffects(deps2).enterView(page);
    expect(deps2.setRestoringView).toHaveBeenCalledWith(page);
  });

  it("opens an extension surface", () => {
    const deps = stubDeps();
    createNavigationEffects(deps).enterView({
      kind: "extension-surface",
      extensionId: "e",
      extensionSurfaceId: "s",
      params: { a: 1 },
    });
    expect(deps.openExtensionSurface).toHaveBeenCalledWith({
      extensionId: "e",
      extensionSurfaceId: "s",
      params: { a: 1 },
    });
  });

  it("exit still deactivates", () => {
    const deps = stubDeps();
    createNavigationEffects(deps).deactivateView("coding");
    expect(deps.deactivateView).toHaveBeenCalledWith("coding");
  });
});
