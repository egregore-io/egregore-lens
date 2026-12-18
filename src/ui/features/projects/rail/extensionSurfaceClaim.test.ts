import { describe, it, expect, vi } from "vitest";
import { surfaceContributionIsExclusive, runRailSurfaceOpen } from "./extensionSurfaceClaim";

describe("surfaceContributionIsExclusive", () => {
  it("is true when the contribution declares regionClaim:'exclusive'", () => {
    expect(surfaceContributionIsExclusive({ regionClaim: "exclusive" })).toBe(true);
  });
  it("is false for a shared contribution", () => {
    expect(surfaceContributionIsExclusive({ regionClaim: "shared" })).toBe(false);
  });
  it("is false when the claim is absent or the surface is missing", () => {
    expect(surfaceContributionIsExclusive({})).toBe(false);
    expect(surfaceContributionIsExclusive(null)).toBe(false);
    expect(surfaceContributionIsExclusive(undefined)).toBe(false);
  });
});

describe("runRailSurfaceOpen — open then conditional close", () => {
  it("opens and SKIPS closePage for an exclusive surface (openSurface already replaced main)", () => {
    const openExtensionSurface = vi.fn(() => "pane-1");
    const closePage = vi.fn();
    const paneId = runRailSurfaceOpen({ isExclusive: true, openExtensionSurface, closePage });
    expect(openExtensionSurface).toHaveBeenCalledOnce();
    expect(closePage).not.toHaveBeenCalled();
    expect(paneId).toBe("pane-1");
  });
  it("opens and CALLS closePage once for a non-exclusive surface", () => {
    const openExtensionSurface = vi.fn(() => "pane-2");
    const closePage = vi.fn();
    const paneId = runRailSurfaceOpen({ isExclusive: false, openExtensionSurface, closePage });
    expect(openExtensionSurface).toHaveBeenCalledOnce();
    expect(closePage).toHaveBeenCalledOnce();
    expect(paneId).toBe("pane-2");
  });
  it("SKIPS closePage when a non-exclusive open is refused (returns null)", () => {
    const openExtensionSurface = vi.fn(() => null);
    const closePage = vi.fn();
    const paneId = runRailSurfaceOpen({ isExclusive: false, openExtensionSurface, closePage });
    expect(openExtensionSurface).toHaveBeenCalledOnce();
    expect(closePage).not.toHaveBeenCalled();
    expect(paneId).toBeNull();
  });
  it("SKIPS closePage when an exclusive open is refused (returns null)", () => {
    const openExtensionSurface = vi.fn(() => null);
    const closePage = vi.fn();
    const paneId = runRailSurfaceOpen({ isExclusive: true, openExtensionSurface, closePage });
    expect(openExtensionSurface).toHaveBeenCalledOnce();
    expect(closePage).not.toHaveBeenCalled();
    expect(paneId).toBeNull();
  });
});
