import { beforeEach, describe, expect, it } from "vitest";
import {
  clearSettingsContributionsForTest,
  getSettingsContributionByRoute,
  groupSettingsContributions,
  isIndentedSettingsContribution,
  isSettingsContributionEligible,
  listSettingsContributions,
  registerSettingsContribution,
  settingsPaneContext,
} from "./settingsContribution";
import type { PaneContextSnapshot } from "@/ui/workbench/protocol/paneContextBinding";

describe("settings contributions", () => {
  beforeEach(() => clearSettingsContributionsForTest());

  it("registers settings pages with left-rail metadata and data boundary", () => {
    registerSettingsContribution({
      id: "core.appearance",
      owner: "core",
      title: "Appearance",
      category: "core",
      route: { pageId: "appearance" },
      rail: { label: "Appearance", icon: "Palette", order: 10 },
      dataBoundary: { kind: "local" },
      render: { componentId: "appearance" },
    });

    expect(listSettingsContributions()).toEqual([
      expect.objectContaining({
        id: "core.appearance",
        rail: expect.objectContaining({ label: "Appearance" }),
        dataBoundary: { kind: "local" },
      }),
    ]);
  });

  it("resolves a settings route to a contribution", () => {
    registerSettingsContribution({
      id: "core.archived",
      owner: "core",
      title: "Archived chats",
      category: "history",
      route: { pageId: "archived" },
      rail: { label: "Archived chats", icon: "Archive", order: 30 },
      dataBoundary: { kind: "runtime" },
      render: { componentId: "archived" },
    });

    expect(getSettingsContributionByRoute({ pageId: "archived" })?.id).toBe(
      "core.archived",
    );
  });

  it("fails loud on duplicate settings contribution ids", () => {
    registerSettingsContribution({
      id: "core.appearance",
      owner: "core",
      title: "Appearance",
      category: "core",
      route: { pageId: "appearance" },
      rail: { label: "Appearance" },
      dataBoundary: { kind: "local" },
      render: { componentId: "appearance" },
    });

    expect(() =>
      registerSettingsContribution({
        id: "core.appearance",
        owner: "core",
        title: "Appearance again",
        category: "core",
        route: { pageId: "appearance-2" },
        rail: { label: "Appearance again" },
        dataBoundary: { kind: "local" },
        render: { componentId: "appearance" },
      }),
    ).toThrow(/already registered/i);
  });

  it("orders indented child contributions immediately beneath their parent", () => {
    registerSettingsContribution({
      id: "core.appearance",
      owner: "core",
      title: "Appearance",
      category: "core",
      route: { pageId: "appearance" },
      rail: { label: "Appearance", order: 10 },
      dataBoundary: { kind: "local" },
      render: { componentId: "appearance" },
    });
    const nexus = registerSettingsContribution({
      id: "plugin:lens.nexus:settings",
      owner: "plugin:lens.nexus",
      title: "Nexus",
      category: "Plugins",
      route: { pageId: "plugin:lens.nexus:settings" },
      rail: { label: "Nexus", order: 20 },
      dataBoundary: { kind: "plugin" },
      render: { surfaceId: "extension:lens.nexus:nexus-settings" },
    });
    const providers = registerSettingsContribution({
      id: "plugin:lens.nexus:providers",
      owner: "plugin:lens.nexus",
      title: "Provider Management",
      category: "Plugins",
      route: { pageId: "plugin:lens.nexus:providers" },
      rail: {
        label: "Provider Management",
        order: 90,
        parentId: "plugin:lens.nexus:settings",
      },
      dataBoundary: { kind: "plugin" },
      render: { surfaceId: "extension:lens.nexus:nexus-providers" },
    });
    const machines = registerSettingsContribution({
      id: "plugin:lens.nexus:machines-devices",
      owner: "plugin:lens.nexus",
      title: "Machines and Devices",
      category: "Plugins",
      route: { pageId: "plugin:lens.nexus:machines-devices" },
      rail: {
        label: "Machines and Devices",
        order: 95,
        parentId: "plugin:lens.nexus:settings",
      },
      dataBoundary: { kind: "plugin" },
      render: { surfaceId: "extension:lens.nexus:nexus-machines-devices" },
    });
    registerSettingsContribution({
      id: "core.browser",
      owner: "core",
      title: "Browser",
      category: "core",
      route: { pageId: "browser" },
      rail: { label: "Browser", order: 30 },
      dataBoundary: { kind: "local" },
      render: { componentId: "browser" },
    });

    const all = listSettingsContributions();
    const lensGroup = groupSettingsContributions(all).find((g) => g.id === "lens");
    expect(lensGroup?.items.map((item) => item.id)).toEqual([
      "core.appearance",
      "plugin:lens.nexus:settings",
      "plugin:lens.nexus:providers",
      "plugin:lens.nexus:machines-devices",
      "core.browser",
    ]);
    expect(isIndentedSettingsContribution(nexus, all)).toBe(false);
    expect(isIndentedSettingsContribution(providers, all)).toBe(true);
    expect(isIndentedSettingsContribution(machines, all)).toBe(true);
  });
});

describe("settings contribution context (C16 T10)", () => {
  beforeEach(() => clearSettingsContributionsForTest());

  const snapWith: PaneContextSnapshot = {
    sourcePaneId: "p1",
    paneContextBinding: { subject: { kind: "lens.thread", id: "t1" } },
  };
  const snapNone: PaneContextSnapshot = { sourcePaneId: "p2" };

  function contextualAppearance() {
    return registerSettingsContribution({
      id: "core.appearance",
      owner: "core",
      title: "Appearance",
      category: "core",
      requiresContext: { subjectKinds: ["lens.thread"] },
      paneContext: { source: "active" },
      route: { pageId: "appearance" },
      rail: { label: "Appearance", order: 10 },
      dataBoundary: { kind: "local" },
      render: { componentId: "appearance" },
    });
  }

  it("isSettingsContributionEligible honours requiresContext against the snapshot", () => {
    const c = contextualAppearance();
    expect(isSettingsContributionEligible(c, snapWith)).toBe(true);
    expect(isSettingsContributionEligible(c, snapNone)).toBe(false);
  });

  it("settingsPaneContext materializes annotation context from the snapshot", () => {
    const c = contextualAppearance();
    expect(settingsPaneContext(c, snapWith)).toEqual({ subject: { kind: "lens.thread", id: "t1" } });
  });

  it("settingsPaneContext FAILS LOUD when requiresContext is unmet by the snapshot (§2.5 rule 2)", () => {
    const c = contextualAppearance();
    expect(() => settingsPaneContext(c, snapNone)).toThrow();
  });

  it("A5: route is invariant to active context while annotation context varies", () => {
    const c = contextualAppearance();
    const ctxA = settingsPaneContext(c, { sourcePaneId: "pa", paneContextBinding: { subject: { kind: "lens.thread", id: "A" } } });
    const ctxB = settingsPaneContext(c, { sourcePaneId: "pb", paneContextBinding: { subject: { kind: "lens.thread", id: "B" } } });
    expect(ctxA?.subject.id).toBe("A");
    expect(ctxB?.subject.id).toBe("B");
    // route selection stays contribution-owned, NOT derived from context (A5).
    expect(getSettingsContributionByRoute({ pageId: "appearance" })!.route).toEqual({ pageId: "appearance" });
  });
});
