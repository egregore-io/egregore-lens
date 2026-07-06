import { beforeEach, describe, expect, it } from "vitest";
import {
  clearSettingsContributionsForTest,
  getSettingsContributionByRoute,
  listSettingsContributions,
  registerSettingsContribution,
} from "./settingsContribution";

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
