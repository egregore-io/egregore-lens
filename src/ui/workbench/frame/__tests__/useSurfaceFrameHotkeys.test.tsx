// @vitest-environment jsdom
/** The frame's shortcuts come from the same action list as its buttons and menus. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import type { LayoutPort } from "@/ports";
import { createDefaultLayout, createIdFactory, openSurface, restoreRegion, focusSurface } from "@/ui/workbench/protocol";
import { frameActionForKey, runFrameActionOnActiveSurface, useSurfaceFrameHotkeys } from "../useSurfaceFrameHotkeys";

afterEach(cleanup);

const key = (k: string, extra: Partial<KeyboardEvent> = {}) => ({
  key: k,
  code: k === "\\" || k === "|" ? "Backslash" : `Key${k.toUpperCase()}`,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...extra,
});

describe("frameActionForKey", () => {
  it("maps the proposed keys", () => {
    expect(frameActionForKey(key("\\", { ctrlKey: true }), false)).toBe("split-right");
    expect(frameActionForKey(key("|", { ctrlKey: true, shiftKey: true }), false)).toBe("split-down");
    expect(frameActionForKey(key("w", { ctrlKey: true }), false)).toBe("close");
    expect(frameActionForKey(key("k", { ctrlKey: true }), false)).toBe("arm-chord");
    expect(frameActionForKey(key("m", { ctrlKey: true }), true)).toBe("expand");
    expect(frameActionForKey(key("t"), true)).toBe("move-to-main");
    expect(frameActionForKey(key("f"), true)).toBe("pop-out");
    expect(frameActionForKey(key("o"), true)).toBe("pop-out-window");
    expect(frameActionForKey(key("l"), true)).toBe("copy-link");
  });

  it("chord keys do nothing without Ctrl+K first", () => {
    expect(frameActionForKey(key("t"), false)).toBeNull();
    expect(frameActionForKey(key("m", { ctrlKey: true }), false)).toBeNull();
  });
});

function railPort() {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);
  state = openSurface(state, { kind: "files", title: "Files", regionAffinity: "right", placement: "tab" }, ids).state;
  state = restoreRegion(state, "right", ids);
  state = focusSurface(state, state.regions.right.activeSurfaceId!);
  return {
    state,
    maximizeSurface: vi.fn(),
    restoreMaximizedSurface: vi.fn(),
    moveSurface: vi.fn(),
    closeSurface: vi.fn(),
    splitSurface: vi.fn(() => ""),
    floatSurface: vi.fn(),
    openNativeSurfaceWindow: vi.fn(async () => {}),
    closeFloatingSurface: vi.fn(),
    dockFloatingSurface: vi.fn(),
  } as unknown as LayoutPort;
}

describe("runFrameActionOnActiveSurface", () => {
  it("runs the action on the active surface through the frame's list", () => {
    const port = railPort();
    expect(runFrameActionOnActiveSurface(port, "move-to-main")).toBe(true);
    expect(port.moveSurface).toHaveBeenCalledWith(port.state.activeSurfaceId, "main");
    expect(runFrameActionOnActiveSurface(port, "expand")).toBe(true);
    expect(port.maximizeSurface).toHaveBeenCalled();
  });

  it("refuses an action the placement greys (no link to copy here)", () => {
    const port = railPort();
    expect(runFrameActionOnActiveSurface(port, "copy-link")).toBe(false);
  });

  it("is registered on the window where the app registers shortcuts", () => {
    const port = railPort();
    function Host() {
      useSurfaceFrameHotkeys(port);
      return null;
    }
    render(<Host />);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "w", ctrlKey: true }));
    expect(port.closeSurface).toHaveBeenCalledWith(port.state.activeSurfaceId);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "m", ctrlKey: true }));
    expect(port.maximizeSurface).toHaveBeenCalled();
  });
});
