import { describe, expect, it } from "vitest";
import { subViewForPage } from "./marketplaceNavState";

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
