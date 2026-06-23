// @vitest-environment jsdom
import { describe, expect, it, beforeEach } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { usePinnedExtensions } from "./usePinnedExtensions";

describe("usePinnedExtensions", () => {
  beforeEach(() => window.localStorage.clear());

  it("toggles a surface id on and off and persists", () => {
    const { result } = renderHook(() => usePinnedExtensions());
    expect(result.current.isPinned("extension:demo:s1")).toBe(false);
    act(() => result.current.togglePin("extension:demo:s1"));
    expect(result.current.isPinned("extension:demo:s1")).toBe(true);
    expect(
      JSON.parse(window.localStorage.getItem("lens.pinned-extensions") ?? "[]"),
    ).toEqual(["extension:demo:s1"]);
    act(() => result.current.togglePin("extension:demo:s1"));
    expect(result.current.isPinned("extension:demo:s1")).toBe(false);
  });

  it("removePin is a no-op when absent", () => {
    const { result } = renderHook(() => usePinnedExtensions());
    act(() => result.current.removePin("extension:nope:x"));
    expect(result.current.pinned.size).toBe(0);
  });

  it("hydrates from existing localStorage", () => {
    window.localStorage.setItem(
      "lens.pinned-extensions",
      JSON.stringify(["extension:demo:s1"]),
    );
    const { result } = renderHook(() => usePinnedExtensions());
    expect(result.current.isPinned("extension:demo:s1")).toBe(true);
  });
});
