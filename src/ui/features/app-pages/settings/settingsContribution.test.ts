import { beforeEach, describe, expect, it } from "vitest";
import {
  clearSettingsContributionsForTest,
  getSettingsContributionByRoute,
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
