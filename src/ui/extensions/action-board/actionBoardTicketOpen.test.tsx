// @vitest-environment jsdom
// One action opens a ticket (revision 3 and revision 4): the right rail by
// default, swapping the board's one rail tab; the pop-up on Ctrl or middle
// click, drawn by a mounted host, else the rail; every open publishes the cue.
import { act, renderHook } from "@testing-library/react";
import { openTicketAnywhere, registerOverlay, registerOverlayHostMount } from "@/ui/extensions/host";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const openInRail = vi.fn((ref: string, _replacing: string | null) => `task:${ref}`);
// The workbench layout: a double-click's pop-up returns to the rail tab through it.
const layout = vi.hoisted(() => ({ focusSurface: (_id: string): void => undefined }));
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
  useLayoutPortOptional: () => layout,
  ...door,
}));
const cached = vi.hoisted(() => ({ items: [] as { id: string; ref: string | null }[] }));
vi.mock("./actionBoardStore", () => ({ readActionBoardItems: () => cached.items }));

import { fireEvent, render } from "@testing-library/react";
import {
  isRepeatTicketClick,
  openTicketOnDoubleClick,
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
  layout.focusSurface = vi.fn<(id: string) => void>();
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

  it("preserves nested popup context but resets it for a fresh Board activation", () => {
    const release = registerOverlayHostMount();
    const { result } = renderHook(() => useOpenTicket({ items }));
    const modal = document.createElement("div");
    modal.className = "lens-ticket-popup";
    const chip = modal.appendChild(document.createElement("button"));
    try {
      expect(openTicket("a", "popup")).toBe("popup");
      expect(openTicket("b", "popup", chip)).toBe("popup");
      expect(readTicketPopup()?.outsideBoard).toBe(true);
      expect(openTicket("a", "popup", null, "board")).toBe("popup");
      expect(readTicketPopup()?.outsideBoard).toBeFalsy();
      expect(openTicket("b", "popup")).toBe("popup");
      expect(result.current("a", "popup")).toBe("popup");
      expect(readTicketPopup()?.outsideBoard).toBeFalsy();
      expect(openTicket("b", "popup", chip)).toBe("popup");
      expect(readTicketPopup()?.outsideBoard).toBeFalsy();
      expect(openTicket("a", "popup")).toBe("popup");
      expect(readTicketPopup()?.outsideBoard).toBe(true);
    } finally {
      release();
    }
  });

  it("opens the rail through the door a mounted board registered, swapping its tab", () => {
    const { unmount } = renderHook(() => useOpenTicket({ items: [] }));
    expect(openTicket("a")).toBe("rail");
    expect(openInRail).toHaveBeenLastCalledWith("T-1", null, undefined, true);
    expect(openTicket("T-2", "rail")).toBe("rail");
    expect(openInRail).toHaveBeenLastCalledWith("T-2", "task:T-1", undefined, true);
    unmount();
    // No board mounted: nowhere to open (the caller keeps its own fallback).
    expect(openTicket("a")).toBe("fallback");
  });

  it("is the door every entry point without the board goes through (the dashboard's Actionables)", () => {
    const { unmount } = renderHook(() => useOpenTicket({ items: [] }));
    expect(openTicketAnywhere("a", "rail")).toBe("rail");
    expect(openInRail).toHaveBeenLastCalledWith("T-1", null, undefined, true);
    unmount();
    expect(openTicketAnywhere("a", "rail")).toBe("fallback");
  });

  it("asked for the pop-up with no host, opens the rail; an unknown ticket opens nothing", () => {
    renderHook(() => useOpenTicket({ items: [] }));
    expect(openTicket("a", "popup")).toBe("rail");
    expect(openTicket("T-99", "popup")).toBe("fallback");
  });
});

describe("double-click (v27, C-118): click opens the rail tab, double-click the dialog", () => {
  it("a double-click opens the pop-up with the rail tab the click opened as its origin", () => {
    const release = registerOverlayHostMount();
    const { result } = renderHook(() => useOpenTicket({ items }));
    const row = document.createElement("div");
    const onOpen = (id: string, target: "rail" | "popup", from: Element | null) => void result.current(id, target, from);
    act(() => onOpen("a", "rail", row));
    act(() => openTicketOnDoubleClick("a", onOpen, row));
    const opened = readTicketPopup();
    expect(opened).toMatchObject({ taskId: "a", taskRef: "T-1", origin: { surfaceId: "task:T-1" } });
    // Closing goes back to that rail tab.
    opened!.origin!.focus();
    expect(layout.focusSurface).toHaveBeenCalledWith("task:T-1");
    release();
  });

  it("a double-click on a ticket the rail does not show opens the plain pop-up", () => {
    const release = registerOverlayHostMount();
    const { result } = renderHook(() => useOpenTicket({ items }));
    act(() => void result.current("a"));
    act(() => openTicketOnDoubleClick("b", (id, target, from) => void result.current(id, target, from), null));
    expect(readTicketPopup()).toMatchObject({ taskId: "b" });
    expect(readTicketPopup()?.origin).toBeUndefined();
    release();
  });

  it("the second click of a double-click opens nothing again", () => {
    expect(isRepeatTicketClick({ detail: 1 })).toBe(false);
    expect(isRepeatTicketClick({ detail: 2 })).toBe(true);
  });

  it("a Board card: click opens the rail, double-click the dialog; the repeat click is ignored", async () => {
    const { BoardTicketCard } = await import("./ActionBoardTicketCard");
    const onOpen = vi.fn();
    const item = { id: "a", ref: "T-1", title: "One", description: "", priority: "none", labels: [], assignee: { type: "user", id: "" },
      status: "todo", egregoreProjectId: "", createdAt: 1, updatedAt: 1, metadata: {} } as never;
    const signals = { needsYou: () => null, stale: () => false } as never;
    const { container } = render(
      <BoardTicketCard item={item} subtasks={[]} signals={signals} discussion={null} now={2} selected={false} dragProps={{}} onOpen={onOpen} />,
    );
    const card = container.querySelector<HTMLElement>("[data-ticket='a']")!;
    fireEvent.click(card, { detail: 1 });
    fireEvent.click(card, { detail: 2 });
    fireEvent.doubleClick(card);
    expect(onOpen.mock.calls.map(([id, target]) => [id, target])).toEqual([["a", "rail"], ["a", "popup"]]);
  });
});
