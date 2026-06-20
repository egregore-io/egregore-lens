import { describe, expect, it, vi } from "vitest";
import {
  resolveRegionExit,
  defaultExit,
  type RegionExit,
  type RegionExitPorts,
  type RegionClaimContext,
} from "./regionExit";
import type { SurfaceOpenInput } from "../protocol/tiling";

type MockedPorts = {
  [K in keyof RegionExitPorts]: RegionExitPorts[K] & ReturnType<typeof vi.fn>;
};

function makePorts(): MockedPorts {
  return {
    deactivateView: vi.fn() as RegionExitPorts["deactivateView"] & ReturnType<typeof vi.fn>,
    closeSurface: vi.fn() as RegionExitPorts["closeSurface"] & ReturnType<typeof vi.fn>,
    replaceRegionSurface: vi.fn() as RegionExitPorts["replaceRegionSurface"] & ReturnType<typeof vi.fn>,
    openSurface: vi.fn() as RegionExitPorts["openSurface"] & ReturnType<typeof vi.fn>,
  };
}

const chatHome: SurfaceOpenInput = { kind: "chat", title: "Home" };

describe("resolveRegionExit", () => {
  it("deactivate-view calls deactivateView with the viewId", () => {
    const ports = makePorts();
    const exit: RegionExit = { kind: "deactivate-view", viewId: "coding" };
    const handler = resolveRegionExit(exit, ports);
    handler();
    expect(ports.deactivateView).toHaveBeenCalledOnce();
    expect(ports.deactivateView).toHaveBeenCalledWith("coding");
    expect(ports.closeSurface).not.toHaveBeenCalled();
    expect(ports.replaceRegionSurface).not.toHaveBeenCalled();
    expect(ports.openSurface).not.toHaveBeenCalled();
  });

  it("close-surface calls closeSurface with the surfaceId", () => {
    const ports = makePorts();
    const exit: RegionExit = { kind: "close-surface", surfaceId: "surf-abc" };
    const handler = resolveRegionExit(exit, ports);
    handler();
    expect(ports.closeSurface).toHaveBeenCalledOnce();
    expect(ports.closeSurface).toHaveBeenCalledWith("surf-abc");
    expect(ports.deactivateView).not.toHaveBeenCalled();
    expect(ports.replaceRegionSurface).not.toHaveBeenCalled();
    expect(ports.openSurface).not.toHaveBeenCalled();
  });

  it("restore-base calls replaceRegionSurface with regionId and base", () => {
    const ports = makePorts();
    const exit: RegionExit = {
      kind: "restore-base",
      regionId: "main",
      base: chatHome,
    };
    const handler = resolveRegionExit(exit, ports);
    handler();
    expect(ports.replaceRegionSurface).toHaveBeenCalledOnce();
    expect(ports.replaceRegionSurface).toHaveBeenCalledWith("main", chatHome);
    expect(ports.deactivateView).not.toHaveBeenCalled();
    expect(ports.closeSurface).not.toHaveBeenCalled();
    expect(ports.openSurface).not.toHaveBeenCalled();
  });

  it("home calls openSurface with the target", () => {
    const ports = makePorts();
    const target: SurfaceOpenInput = { kind: "page", title: "Projects" };
    const exit: RegionExit = { kind: "home", target };
    const handler = resolveRegionExit(exit, ports);
    handler();
    expect(ports.openSurface).toHaveBeenCalledOnce();
    expect(ports.openSurface).toHaveBeenCalledWith(target);
    expect(ports.deactivateView).not.toHaveBeenCalled();
    expect(ports.closeSurface).not.toHaveBeenCalled();
    expect(ports.replaceRegionSurface).not.toHaveBeenCalled();
  });

  it("resolveRegionExit returns a callable thunk (not invoked on construction)", () => {
    const ports = makePorts();
    const exit: RegionExit = { kind: "deactivate-view", viewId: "settings" };
    resolveRegionExit(exit, ports);
    // No port was called yet — the thunk must be invoked explicitly
    expect(ports.deactivateView).not.toHaveBeenCalled();
  });
});

describe("restore-base guard", () => {
  it("restore-base with empty regionId string throws", () => {
    const ports = makePorts();
    const exit: RegionExit = {
      kind: "restore-base",
      // @ts-expect-error intentional bad value for the runtime guard test
      regionId: "",
      base: chatHome,
    };
    expect(() => resolveRegionExit(exit, ports)()).toThrow();
  });

  it("restore-base with missing base throws", () => {
    const ports = makePorts();
    const exit = {
      kind: "restore-base" as const,
      regionId: "main" as const,
      // base deliberately omitted to test the runtime guard
      base: undefined as unknown as SurfaceOpenInput,
    };
    expect(() => resolveRegionExit(exit, ports)()).toThrow();
  });
});

describe("defaultExit", () => {
  it("returns deactivate-view for a takeover view context", () => {
    const ctx: RegionClaimContext = {
      claimKind: "takeover-view",
      viewId: "coding",
    };
    const exit = defaultExit(ctx);
    expect(exit.kind).toBe("deactivate-view");
    if (exit.kind === "deactivate-view") {
      expect(exit.viewId).toBe("coding");
    }
  });

  it("returns deactivate-view for a takeover-owned rail context", () => {
    const ctx: RegionClaimContext = {
      claimKind: "takeover-owned-rail",
      viewId: "settings",
    };
    const exit = defaultExit(ctx);
    expect(exit.kind).toBe("deactivate-view");
    if (exit.kind === "deactivate-view") {
      expect(exit.viewId).toBe("settings");
    }
  });

  it("returns restore-base for an exclusive main surface (non-takeover)", () => {
    const ctx: RegionClaimContext = {
      claimKind: "exclusive-main",
      regionId: "main",
      base: chatHome,
    };
    const exit = defaultExit(ctx);
    expect(exit.kind).toBe("restore-base");
    if (exit.kind === "restore-base") {
      expect(exit.regionId).toBe("main");
      expect(exit.base).toBe(chatHome);
    }
  });

  it("returns home for a non-takeover scoped rail context", () => {
    const target: SurfaceOpenInput = { kind: "page", title: "Projects" };
    const ctx: RegionClaimContext = {
      claimKind: "scoped-rail",
      target,
    };
    const exit = defaultExit(ctx);
    expect(exit.kind).toBe("home");
    if (exit.kind === "home") {
      expect(exit.target).toBe(target);
    }
  });
});
