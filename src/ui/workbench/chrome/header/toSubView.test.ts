import { describe, expect, it } from "vitest";
import { subViewForPage, toSubView } from "./useNavigationRecording";

describe("toSubView", () => {
  it("catalog → {kind:'catalog'}", () => {
    expect(toSubView({ kind: "catalog" })).toEqual({ kind: "catalog" });
  });

  it("auxiliaries → {kind:'auxiliaries'}", () => {
    expect(toSubView({ kind: "auxiliaries" })).toEqual({ kind: "auxiliaries" });
  });

  it("agent-current → {kind:'agent-current'}", () => {
    expect(toSubView({ kind: "agent-current" })).toEqual({ kind: "agent-current" });
  });

  it("agent with profileId → {kind:'agent', profileId}", () => {
    expect(toSubView({ kind: "agent", profileId: "p-1" })).toEqual({
      kind: "agent",
      profileId: "p-1",
    });
  });

  it("scaffold-profile with profileId → {kind:'scaffold-profile', profileId}", () => {
    expect(toSubView({ kind: "scaffold-profile", profileId: "p-2" })).toEqual({
      kind: "scaffold-profile",
      profileId: "p-2",
    });
  });

  it("scaffold-config with profileId + scaffoldId → {kind:'scaffold-config', ...}", () => {
    expect(
      toSubView({ kind: "scaffold-config", profileId: "p-3", scaffoldId: "sc-1" }),
    ).toEqual({ kind: "scaffold-config", profileId: "p-3", scaffoldId: "sc-1" });
  });

  it("agent-draft → null (not restorable, has non-serialisable draft state)", () => {
    expect(toSubView({ kind: "agent-draft" })).toBeNull();
  });

  it("unknown kind → null", () => {
    expect(toSubView({ kind: "something-new" })).toBeNull();
  });

  it("null view → null", () => {
    expect(toSubView(null)).toBeNull();
  });

  it("agent missing profileId → null", () => {
    // profileId is required for agent; missing it is not restorable
    expect(toSubView({ kind: "agent" })).toBeNull();
  });

  it("scaffold-config missing scaffoldId → null", () => {
    expect(toSubView({ kind: "scaffold-config", profileId: "p-4" })).toBeNull();
  });
});

describe("subViewForPage", () => {
  it("applies a stored sub-view when its page is active", () => {
    expect(
      subViewForPage(
        { page: "profiles", sub: { kind: "agent", profileId: "p-1" } },
        "profiles",
      ),
    ).toEqual({ kind: "agent", profileId: "p-1" });
  });

  it("rejects a stored sub-view left over from a DIFFERENT page (the race)", () => {
    // Switched profiles → scaffolds; the profiles sub-view is still in state for
    // one render. The guard must drop it so the recorder can't append a bogus
    // cross-page entry.
    expect(
      subViewForPage(
        { page: "profiles", sub: { kind: "agent", profileId: "p-1" } },
        "scaffolds",
      ),
    ).toBeNull();
  });

  it("returns null for a non-marketplace active page", () => {
    expect(
      subViewForPage(
        { page: "scaffolds", sub: { kind: "catalog" } },
        "agents",
      ),
    ).toBeNull();
  });

  it("returns null when nothing is stored", () => {
    expect(subViewForPage(null, "profiles")).toBeNull();
  });
});
