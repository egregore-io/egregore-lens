import { afterEach, describe, expect, it } from "vitest";
import {
  consumePendingMarketplaceRestore,
  setPendingMarketplaceRestore,
} from "./marketplaceRestore";

afterEach(() => {
  // Drain so one test's parked request never leaks into the next.
  consumePendingMarketplaceRestore();
});

describe("pending marketplace restore", () => {
  it("returns null when nothing is parked", () => {
    expect(consumePendingMarketplaceRestore()).toBeNull();
  });

  it("parks a request and hands it back once", () => {
    setPendingMarketplaceRestore({
      tab: "profiles",
      view: { kind: "agent", profileId: "p-1" },
    });
    expect(consumePendingMarketplaceRestore()).toEqual({
      tab: "profiles",
      view: { kind: "agent", profileId: "p-1" },
    });
    // Single-shot: a second consume sees nothing (no replay on a later mount).
    expect(consumePendingMarketplaceRestore()).toBeNull();
  });

  it("keeps only the latest parked request", () => {
    setPendingMarketplaceRestore({ tab: "profiles", view: { kind: "catalog" } });
    setPendingMarketplaceRestore({
      tab: "scaffolds",
      view: { kind: "scaffold-profile", profileId: "p-2" },
    });
    expect(consumePendingMarketplaceRestore()).toEqual({
      tab: "scaffolds",
      view: { kind: "scaffold-profile", profileId: "p-2" },
    });
  });
});
