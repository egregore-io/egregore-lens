// @vitest-environment jsdom
// One action opens a ticket (Earl 2026-11-25, v3 and v4): the right rail by
// default, swapping the board's one rail tab; the pop-up on Ctrl or middle
// click, drawn by a mounted host, else the rail; every open publishes the cue.
import { act, renderHook } from "@testing-library/react";
import { openTicketAnywhere, registerOverlay, registerOverlayHostMount } from "@/ui/extensions/host";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const openInRail = vi.fn((ref: string, _replacing: string | null) => `task:${ref}`);
// The host's ticket door is the real one (the board registers its openTicket there).
const door = vi.hoisted(() => {
  let opener: ((id: string, target?: "rail" | "popup", from?: Element | null) => string) | null = null;
  return {
    registerTicketOpener: (next: typeof opener) => { opener = next; return () => undefined; },
    openTicketAnywhere: (id: string, target: "rail" | "popup" = "rail", from: Element | null = null) => (opener ? opener(id, target, from) : "fallback"),
  };
});
vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useOpenTaskTabReplacing: () => openInRail,
  ...door,
}));
const cached = vi.hoisted(() => ({ items: [] as { id: string; ref: string | null }[] }));
vi.mock("./actionBoardStore", () => ({ readActionBoardItems: () => cached.items }));

import {
  openTicket,
  closeTicketPopup,
  readTicketPopup,
  resetTicketOpenForTest,
  subscribeTicketOpenCue,
  ticketTargetOf,
  useOpenTicket,
  type TicketOpenCue,
} from "./actionBoardTicketOpen";

const StubTicketModal = () => null;
const items = [{ id: "a", ref: "T-1" }, { id: "b", ref: "T-2" }, { id: "c", ref: null }];

beforeEach(() => {
  resetTicketOpenForTest();
  registerOverlay("ticket-popup", StubTicketModal, { escape: true, backdrop: true });
  openInRail.mockClear();
});
afterEach(() => resetTicketOpenForTest());

describe("openTicket", () => {
  it("opens in the rail by default and swaps the same tab for the next ticket", () => {
    const opened = vi.fn();
    const { result } = renderHook(() => useOpenTicket({ items, onOpened: opened }));
    expect(result.current("a")).toBe("rail");
    expect(openInRail).toHaveBeenLastCalledWith("T-1", null);
    expect(result.current("b")).toBe("rail");
    expect(openInRail).toHaveBeenLastCalledWith("T-2", "task:T-1");
    expect(opened.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
  });

  it("falls back where the ticket has no ref", () => {
    const fallback = vi.fn();
    const { result } = renderHook(() => useOpenTicket({ items, fallback }));
    expect(result.current("c")).toBe("fallback");
    expect(fallback).toHaveBeenCalledWith("c");
    expect(openInRail).not.toHaveBeenCalled();
  });

  it("opens the pop-up when asked and the centralized host is mounted; with no host, the rail", () => {
    const { result } = renderHook(() => useOpenTicket({ items }));
    expect(result.current("a", "popup")).toBe("rail");
    expect(readTicketPopup()).toBeNull();
    const release = registerOverlayHostMount();
    act(() => void result.current("b", "popup"));
    expect(readTicketPopup()).toEqual({ taskId: "b", taskRef: "T-2", returnFocusTo: null });
    // Back to the rail (Dock, or a plain click): the pop-up closes.
    act(() => void result.current("b"));
    expect(readTicketPopup()).toBeNull();
    release();
  });

  it("refuses popup opens once the centralized OverlayHost unmounts", () => {
    const release = registerOverlayHostMount();
    const { result } = renderHook(() => useOpenTicket({ items }));
    act(() => void result.current("a", "popup"));
    expect(readTicketPopup()).toMatchObject({ taskId: "a", taskRef: "T-1" });
    closeTicketPopup();
    expect(readTicketPopup()).toBeNull();
    release();
    expect(result.current("a", "popup")).toBe("rail");
  });

  it("publishes one cue per open, with the element clicked", () => {
    const cues: TicketOpenCue[] = [];
    const stop = subscribeTicketOpenCue((cue) => cues.push(cue));
    const row = document.createElement("div");
    const { result } = renderHook(() => useOpenTicket({ items }));
    result.current("a", "rail", row);
    expect(cues).toEqual([{ taskId: "a", taskRef: "T-1", target: "rail", from: row, surfaceId: "task:T-1" }]);
    stop();
  });
});

describe("the click's target", () => {
  it("is the pop-up for Ctrl, Cmd or the middle button, else the rail", () => {
    expect(ticketTargetOf({ ctrlKey: false, metaKey: false, button: 0 })).toBe("rail");
    expect(ticketTargetOf({ ctrlKey: true, metaKey: false, button: 0 })).toBe("popup");
    expect(ticketTargetOf({ ctrlKey: false, metaKey: true, button: 0 })).toBe("popup");
    expect(ticketTargetOf({ ctrlKey: false, metaKey: false, button: 1 })).toBe("popup");
  });
});

describe("openTicket(id, target): the one entry point for links and other surfaces", () => {
  beforeEach(() => {
    cached.items = [{ id: "a", ref: "T-1" }, { id: "b", ref: "T-2" }];
  });

  it("opens the pop-up by id or alias where the centralized host can draw it", () => {
    const release = registerOverlayHostMount();
    expect(openTicket("a", "popup")).toBe("popup");
    expect(readTicketPopup()).toMatchObject({ taskId: "a", taskRef: "T-1" });
    expect(openTicket("T-2", "popup")).toBe("popup");
    expect(readTicketPopup()).toMatchObject({ taskId: "b" });
    release();
  });

  it("opens the rail through the door a mounted board registered, swapping its tab", () => {
    const { unmount } = renderHook(() => useOpenTicket({ items: [] }));
    expect(openTicket("a")).toBe("rail");
    expect(openInRail).toHaveBeenLastCalledWith("T-1", null);
    expect(openTicket("T-2", "rail")).toBe("rail");
    expect(openInRail).toHaveBeenLastCalledWith("T-2", "task:T-1");
    unmount();
    // No board mounted: nowhere to open (the caller keeps its own fallback).
    expect(openTicket("a")).toBe("fallback");
  });

  it("is the door every entry point without the board goes through (the dashboard's Actionables)", () => {
    const { unmount } = renderHook(() => useOpenTicket({ items: [] }));
    expect(openTicketAnywhere("a", "rail")).toBe("rail");
    expect(openInRail).toHaveBeenLastCalledWith("T-1", null);
    unmount();
    expect(openTicketAnywhere("a", "rail")).toBe("fallback");
  });

  it("asked for the pop-up with no host, opens the rail; an unknown ticket opens nothing", () => {
    renderHook(() => useOpenTicket({ items: [] }));
    expect(openTicket("a", "popup")).toBe("rail");
    expect(openTicket("T-99", "popup")).toBe("fallback");
  });
});
