import { describe, expect, it } from "vitest";
import { appPageViewRef } from "./appPageViewRef";

describe("appPageViewRef", () => {
  it("maps extensions to app-page kind", () => {
    expect(appPageViewRef("extensions")).toEqual({ kind: "app-page", page: "extensions" });
  });

  it("maps agents to app-page kind", () => {
    expect(appPageViewRef("agents")).toEqual({ kind: "app-page", page: "agents" });
  });

  it("maps profiles to marketplace kind with catalog subView", () => {
    expect(appPageViewRef("profiles")).toEqual({
      kind: "marketplace",
      page: "profiles",
      subView: { kind: "catalog" },
    });
  });

  it("maps scaffolds to marketplace kind with catalog subView", () => {
    expect(appPageViewRef("scaffolds")).toEqual({
      kind: "marketplace",
      page: "scaffolds",
      subView: { kind: "catalog" },
    });
  });
});
