// @vitest-environment jsdom
import { describe, expect, it, beforeEach } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { Blocks } from "lucide-react";
import {
  DEFAULT_PINNED_EXTENSION_SURFACE_IDS,
  usePinnedExtensions,
} from "./usePinnedExtensions";
import { partitionRailSurfaces } from "./railSurfacePartition";
import type { ProjectRailSurfaceEntry } from "./projectRailSlots";

function entry(id: string, ownerId: string, surfaceId: string): ProjectRailSurfaceEntry {
  return {
    Icon: Blocks,
    id,
    label: surfaceId,
    ownerId,
    ownerKind: "extension",
    surfaceId,
  };
}

describe("usePinnedExtensions", () => {
  beforeEach(() => window.localStorage.clear());

  it("pins only Projects Center, Action Board, and Nexus by default; other plugins stay unpinned", () => {
    const { result } = renderHook(() => usePinnedExtensions());
    expect([...result.current.pinned]).toEqual([...DEFAULT_PINNED_EXTENSION_SURFACE_IDS]);
    expect(result.current.isPinned("extension:lens.projects:projects-dashboard")).toBe(true);
    expect(result.current.isPinned("extension:lens.action-board:action-board")).toBe(true);
    expect(result.current.isPinned("extension:lens.nexus:nexus")).toBe(true);
    expect(result.current.isPinned("extension:lens.video:video")).toBe(false);
    expect(result.current.isPinned("extension:demo:s1")).toBe(false);

    const surfaces = [
      entry("extension:lens.projects:projects-dashboard", "lens.projects", "projects-dashboard"),
      entry("extension:lens.action-board:action-board", "lens.action-board", "action-board"),
      entry("extension:lens.nexus:nexus", "lens.nexus", "nexus"),
      entry("extension:lens.video:video", "lens.video", "video"),
      entry("extension:demo:s1", "demo", "s1"),
    ];
    const { pinnedSurfaces, groupedSurfaces } = partitionRailSurfaces(
      surfaces,
      result.current.isPinned,
    );
    expect(pinnedSurfaces.map((s) => s.id)).toEqual([
      "extension:lens.projects:projects-dashboard",
      "extension:lens.action-board:action-board",
      "extension:lens.nexus:nexus",
    ]);
    expect(groupedSurfaces.map((s) => s.id)).toEqual([
      "extension:lens.video:video",
      "extension:demo:s1",
    ]);
  });

  it("toggles a plugin surface on and off and persists across reloads", () => {
    const { result, unmount } = renderHook(() => usePinnedExtensions());
    expect(result.current.isPinned("extension:lens.video:video")).toBe(false);
    act(() => result.current.togglePin("extension:lens.video:video"));
    expect(result.current.isPinned("extension:lens.video:video")).toBe(true);
    const saved = JSON.parse(
      window.localStorage.getItem("lens.pinned-extensions") ?? "[]",
    ) as string[];
    expect(saved).toContain("extension:lens.video:video");

    unmount();
    const { result: reloaded } = renderHook(() => usePinnedExtensions());
    expect(reloaded.current.isPinned("extension:lens.video:video")).toBe(true);

    act(() => reloaded.current.togglePin("extension:lens.video:video"));
    expect(reloaded.current.isPinned("extension:lens.video:video")).toBe(false);
  });

  it("respects an explicitly persisted empty pin list without re-seeding defaults", () => {
    window.localStorage.setItem("lens.pinned-extensions", JSON.stringify([]));
    const { result } = renderHook(() => usePinnedExtensions());
    expect(result.current.pinned.size).toBe(0);
    expect(result.current.isPinned("extension:lens.projects:projects-dashboard")).toBe(false);
  });

  it("removePin is a no-op when absent", () => {
    const { result } = renderHook(() => usePinnedExtensions());
    const initialSize = result.current.pinned.size;
    act(() => result.current.removePin("extension:nope:x"));
    expect(result.current.pinned.size).toBe(initialSize);
  });

  it("hydrates from existing localStorage", () => {
    window.localStorage.setItem(
      "lens.pinned-extensions",
      JSON.stringify(["extension:demo:s1"]),
    );
    const { result } = renderHook(() => usePinnedExtensions());
    expect(result.current.isPinned("extension:demo:s1")).toBe(true);
    expect(result.current.isPinned("extension:lens.nexus:nexus")).toBe(false);
  });

  it("migrates legacy default-seeded storage once: drops Video, keeps core + user pins, and respects later user re-pin", () => {
    window.localStorage.setItem(
      "lens.pinned-extensions",
      JSON.stringify([
        "extension:lens.projects:projects-dashboard",
        "extension:lens.action-board:action-board",
        "extension:lens.nexus:nexus",
        "extension:lens.video:video",
        "extension:demo:s1",
      ]),
    );

    const { result, unmount } = renderHook(() => usePinnedExtensions());
    expect(result.current.isPinned("extension:lens.projects:projects-dashboard")).toBe(true);
    expect(result.current.isPinned("extension:lens.action-board:action-board")).toBe(true);
    expect(result.current.isPinned("extension:lens.nexus:nexus")).toBe(true);
    expect(result.current.isPinned("extension:demo:s1")).toBe(true);
    expect(result.current.isPinned("extension:lens.video:video")).toBe(false);
    expect(window.localStorage.getItem("lens.pinned-extensions.version")).toBe("2");

    // Once migrated, if the user explicitly pins Video themselves, it persists across reload.
    act(() => result.current.togglePin("extension:lens.video:video"));
    expect(result.current.isPinned("extension:lens.video:video")).toBe(true);
    unmount();

    const { result: reloaded } = renderHook(() => usePinnedExtensions());
    expect(reloaded.current.isPinned("extension:lens.video:video")).toBe(true);
    expect(reloaded.current.isPinned("extension:demo:s1")).toBe(true);
  });

  it("migrates legacy storage containing only a non-core bundled pin back to the 3 core defaults", () => {
    window.localStorage.setItem(
      "lens.pinned-extensions",
      JSON.stringify(["extension:lens.video:video"]),
    );

    const { result } = renderHook(() => usePinnedExtensions());
    expect([...result.current.pinned]).toEqual([...DEFAULT_PINNED_EXTENSION_SURFACE_IDS]);
    expect(result.current.isPinned("extension:lens.video:video")).toBe(false);
    expect(window.localStorage.getItem("lens.pinned-extensions.version")).toBe("2");
  });
});
