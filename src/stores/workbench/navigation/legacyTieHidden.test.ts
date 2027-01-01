import { describe, expect, it, vi } from "vitest";

// Installed release builds compile the one switch off.
vi.mock("@/lib/buildFeatures", () => ({
  egregoreChatEnabled: false,
  paneSplittingEnabled: true,
}));

import { isAppPaneContributionId } from "@/ui/workbench/protocol/appPanes";
import type { SurfaceInstance } from "@/ui/workbench/protocol/tiling";
import { surfaceForDisplay, WORKSPACE_TITLE } from "@/ui/workbench/surfaces/surfaceForDisplay";
import { resolveContextExplorerSource } from "@/ui/features/context-explorer/contextSource";
import { createNavigationEffects, type NavigationEffectDeps } from "./navigationEffects";
import type { ViewRef } from "./viewRef";

function stubDeps(): NavigationEffectDeps {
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
  };
}

function surface(
  over: Partial<SurfaceInstance> & Pick<SurfaceInstance, "id" | "kind">,
): SurfaceInstance {
  return {
    title: "Saved",
    closePolicy: "close-leaf",
    regionAffinity: "main",
    ...over,
  };
}

describe("old Egregore screens hidden when the switch is off", () => {
  it("recognises only the Plugins app page", () => {
    expect(isAppPaneContributionId("extensions")).toBe(true);
    expect(isAppPaneContributionId("agents")).toBe(false);
    expect(isAppPaneContributionId("profiles")).toBe(false);
    expect(isAppPaneContributionId("scaffolds")).toBe(false);
  });

  it("refuses to restore the old agent library pages from navigation", () => {
    const deps = stubDeps();
    const effects = createNavigationEffects(deps);
    effects.enterView({
      kind: "marketplace",
      page: "profiles",
      subView: { kind: "catalog" },
    } as ViewRef);
    effects.enterView({ kind: "app-page", page: "agents" } as ViewRef);
    effects.enterView({ kind: "app-page", page: "profiles" } as ViewRef);
    effects.enterView({ kind: "app-page", page: "scaffolds" } as ViewRef);
    expect(deps.openAppPage).not.toHaveBeenCalled();
    expect(deps.restoreMarketplace).not.toHaveBeenCalled();

    effects.enterView({ kind: "app-page", page: "extensions" } as ViewRef);
    expect(deps.openAppPage).toHaveBeenCalledWith("extensions");
  });

  it("keeps Nexus extension surfaces reachable", () => {
    const deps = stubDeps();
    createNavigationEffects(deps).enterView({
      kind: "extension-surface",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-agents",
      params: {},
    });
    expect(deps.openExtensionSurface).toHaveBeenCalledWith({
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-agents",
      params: {},
    });
  });

  it("shows a workspace fallback for restored legacy pages in foreground and background, keeping Plugins and Nexus", () => {
    const saved = [
      surface({ id: "s_agents", kind: "page", title: "Agents", regionAffinity: "main", params: { contributionId: "agents" } }),
      surface({ id: "s_profiles", kind: "page", title: "Profiles", regionAffinity: "right", params: { contributionId: "profiles" } }),
      surface({ id: "s_scaffolds", kind: "page", title: "Scaffolds", regionAffinity: "bottom", params: { contributionId: "scaffolds" } }),
      surface({ id: "s_chat", kind: "chat", title: "Chat", regionAffinity: "main" }),
    ];
    for (const original of saved) {
      const shown = surfaceForDisplay(original);
      expect(shown).not.toBe(original);
      expect(shown.id).toBe(original.id);
      expect(shown.kind).toBe("page");
      expect(shown.title).toBe(WORKSPACE_TITLE);
      expect(shown.params?.contributionId).toBe("workspace");
      expect(shown.regionAffinity).toBe(original.regionAffinity);
      expect(shown.closePolicy).toBe(original.closePolicy);
      // The saved layout keeps its own page data for when it is shown again.
      expect(original.params?.contributionId).not.toBe("workspace");
      expect(original.title).not.toBe(WORKSPACE_TITLE);
    }

    const plugins = surface({ id: "s_plugins", kind: "page", title: "Plugins", params: { contributionId: "extensions" } });
    expect(surfaceForDisplay(plugins)).toBe(plugins);
    const nexus = surface({
      id: "s_nexus",
      kind: "extension",
      title: "Agents",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-agents",
    });
    expect(surfaceForDisplay(nexus)).toBe(nexus);
  });

  it("ignores a stored legacy context source and falls back to Analytics", () => {
    expect(resolveContextExplorerSource("egregore")).toBe("analytics");
    expect(resolveContextExplorerSource("analytics")).toBe("analytics");
    expect(resolveContextExplorerSource(null)).toBe("analytics");
  });
});
