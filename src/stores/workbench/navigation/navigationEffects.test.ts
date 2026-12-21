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
    openTerminalSurface: vi.fn(),
    closePane: vi.fn(),
    restoreMarketplace: vi.fn(),
    ...over,
  };
}

describe("createNavigationEffects.enterView", () => {
  it("rolls back a refused Editor seat without closing the current pane", () => {
    const openFilesSurface = vi.fn(() => false);
    const deps = stubDeps({ openFilesSurface });
    const { enterView } = createNavigationEffects(deps);
    const rollback = vi.fn();
    enterView({ kind: "files" }, rollback);
    expect(rollback).toHaveBeenCalledOnce();
    expect(deps.closePane).not.toHaveBeenCalled();
    openFilesSurface.mockReturnValueOnce(true);
    enterView({ kind: "files" }, rollback);
    expect(deps.closePane).toHaveBeenCalledOnce();
    expect(rollback).toHaveBeenCalledOnce();
  });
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

  it("realizes a terminal via openTerminalSurface (closes panes first)", () => {
    const deps = stubDeps();
    const terminalBinding = {
      endpoint: {
        providerId: "lens.plugins.nexus.terminal",
        endpointId: "agent:helper",
        title: "helper",
        writable: true,
      },
    };
    createNavigationEffects(deps).enterView({
      kind: "terminal",
      terminalBinding,
      title: "helper terminal",
    } as ViewRef);
    expect(deps.closePane).toHaveBeenCalled();
    expect(deps.openTerminalSurface).toHaveBeenCalledWith({
      terminalBinding,
      title: "helper terminal",
    });
  });

  it("focuses main chat and loads a session", () => {
    const deps = stubDeps();
    createNavigationEffects(deps).enterView({ kind: "session", sessionId: "s1" });
    expect(deps.focusMainChat).toHaveBeenCalledWith("s1");
    expect(deps.loadSession).toHaveBeenCalledWith("s1");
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

  it("carries paneContextBinding from an extension-surface ViewRef into the open effect (C16 nexus-ctx main-path)", () => {
    const deps = stubDeps();
    const ctx = { subject: { kind: "lens.plugins.nexus.thread", id: "t1" } };
    createNavigationEffects(deps).enterView({
      kind: "extension-surface",
      extensionId: "e",
      extensionSurfaceId: "s",
      params: { mode: "thread", target: "t1" },
      paneContextBinding: ctx,
    } as ViewRef);
    expect(deps.openExtensionSurface).toHaveBeenCalledWith(
      expect.objectContaining({ paneContextBinding: ctx }),
    );
  });

  it("opens an extension surface with the dynamic title recorded in history", () => {
    const deps = stubDeps();
    createNavigationEffects(deps).enterView({
      kind: "extension-surface",
      extensionId: "e",
      extensionSurfaceId: "s",
      params: { mode: "thread", target: "core-leads" },
      title: "# core-leads",
    } as ViewRef);
    expect(deps.openExtensionSurface).toHaveBeenCalledWith({
      extensionId: "e",
      extensionSurfaceId: "s",
      params: { mode: "thread", target: "core-leads" },
      title: "# core-leads",
    });
  });

  it("exit still deactivates", () => {
    const deps = stubDeps();
    createNavigationEffects(deps).deactivateView("coding");
    expect(deps.deactivateView).toHaveBeenCalledWith("coding");
  });

  it("throws on an unknown ViewRef kind (assertNever)", () => {
    const deps = stubDeps();
    const { enterView } = createNavigationEffects(deps);
    // @ts-expect-error — deliberately bogus kind to prove the runtime guard
    expect(() => enterView({ kind: "bogus" })).toThrow(/unhandled ViewRef/i);
  });

  it("realizes an app-page ref via openAppPage", () => {
    const deps = stubDeps();
    const { enterView } = createNavigationEffects(deps);
    enterView({ kind: "app-page", page: "extensions" });
    expect(deps.openAppPage).toHaveBeenCalledWith("extensions");
  });
});
