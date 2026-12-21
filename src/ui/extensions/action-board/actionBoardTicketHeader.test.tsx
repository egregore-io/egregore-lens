// @vitest-environment jsdom
// The ticket in the surface frame (surface header revision 2, screens 1, 3 and 8):
// number, status ring, assignee chip, priority and Edit as the ticket's own
// items; pop out is the frame's control; closing the pop-out puts the ticket
// back in the rail tab it came from.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const openInRail = vi.fn((ref: string, _replacing: string | null) => `task:${ref}`);
vi.mock("@/ui/extensions/host", async (load) => ({
  ...(await load<object>()),
  useOpenTaskTabReplacing: () => openInRail,
}));

import { registerOverlayHostMount } from "@/ui/extensions/host";
import { ticketHeaderDeclaration } from "./actionBoardTicketHeader";
import {
  closeTicketPopupToOrigin,
  isTicketTabKept,
  keepTicketTabOpen,
  openTicketPopup,
  readTicketPopup,
  resetTicketOpenForTest,
  useOpenTicket,
} from "./actionBoardTicketOpen";
import type { ActionItem } from "./actionBoardModel";

beforeEach(() => {
  resetTicketOpenForTest();
  openInRail.mockClear();
});
afterEach(() => {
  cleanup();
  resetTicketOpenForTest();
});

const ticket = {
  id: "t156",
  ref: "T-156",
  title: "Direct chat prompt dispatch latency and busy-agent 30s -32011 hang",
  status: "in_review",
  priority: "urgent",
  assignee: { type: "agent", id: "navigator" },
  egregoreProjectId: "",
} as unknown as ActionItem;

describe("the ticket's header items", () => {
  it("number and status ring as identity; assignee, priority and Edit as items; the title only as the heading", () => {
    const onEdit = vi.fn();
    const decl = ticketHeaderDeclaration({ task: ticket, onEdit });
    expect(decl.identity?.title).toBe("T-156");
    expect(decl.identity?.mark).toBeTruthy();
    expect(decl.link).toBe("T-156");
    const ids = decl.items?.map((item) => item.id);
    // Gate 2 fix 7: the dialog showed the title twice; the header line no longer carries it.
    expect(ids).toEqual(["assignee", "priority", "edit"]);
    expect(decl.items!.some((item) => item.label === ticket.title)).toBe(false);
    const assignee = decl.items!.find((item) => item.id === "assignee")!;
    expect(assignee).toMatchObject({ label: "navigator", display: "chip" });
    expect(decl.items!.find((item) => item.id === "priority")).toMatchObject({ label: "Urgent", tone: "danger" });
    const edit = decl.items!.find((item) => item.id === "edit")!;
    expect(edit.kind).toBe("tool");
    edit.onSelect!();
    expect(onEdit).toHaveBeenCalled();
  });

  it("an unowned ticket says no owner", () => {
    const decl = ticketHeaderDeclaration({ task: { ...ticket, assignee: { type: "user", id: "" } } as ActionItem, onEdit: () => {} });
    expect(decl.items!.find((item) => item.id === "assignee")!.label).toBe("no owner");
  });

  it("pop out is the frame's control: the ticket supplies only what it does", () => {
    const popOut = vi.fn();
    const decl = ticketHeaderDeclaration({ task: ticket, onEdit: () => {}, popOut });
    expect(decl.popOut).toBe(popOut);
    expect(decl.items!.some((item) => /pop out|dock/i.test(item.label))).toBe(false);
  });

  it("adds Dock in right rail as an icon tool only when the pop-up supplies it", () => {
    expect(ticketHeaderDeclaration({ task: ticket, onEdit: () => {} }).items!.some((item) => item.id === "dock")).toBe(false);
    const dock = vi.fn();
    const item = ticketHeaderDeclaration({ task: ticket, onEdit: () => {}, dock }).items!.find((entry) => entry.id === "dock");
    expect(item).toMatchObject({ label: "Dock in right rail", kind: "tool", display: "icon" });
    item!.onSelect!();
    expect(dock).toHaveBeenCalledOnce();
  });

  it("includes Go to Action Board tool item only when goToActionBoard is supplied", () => {
    const withoutBoard = ticketHeaderDeclaration({ task: ticket, onEdit: () => {} });
    expect(withoutBoard.items!.some((item) => item.id === "go-to-board")).toBe(false);

    const goToActionBoard = vi.fn();
    const withBoard = ticketHeaderDeclaration({ task: ticket, onEdit: () => {}, goToActionBoard });
    const goItem = withBoard.items!.find((item) => item.id === "go-to-board");
    expect(goItem).toMatchObject({ label: "Go to Action Board", kind: "tool", display: "text" });
    goItem!.onSelect!();
    expect(goToActionBoard).toHaveBeenCalledOnce();
  });
});

describe("closing the pop-out puts the ticket back where it came from", () => {
  it("from the rail: the rail tab opens again with the ticket", () => {
    registerTicketPopupOverlay();
    const release = registerOverlayHostMount();
    try {
      const origin = { surfaceId: "rail-tab", focus: vi.fn() };
      openTicketPopup(ticket, origin);
      expect(readTicketPopup()).toMatchObject({ taskId: "t156", origin });
      act(() => closeTicketPopupToOrigin(readTicketPopup()!));
      expect(origin.focus).toHaveBeenCalledOnce();
      expect(readTicketPopup()).toBeNull();
    } finally {
      release();
    }
  });

  it("from the board (Ctrl+click): it just closes", () => {
    registerTicketPopupOverlay();
    const release = registerOverlayHostMount();
    try {
      openTicketPopup(ticket);
      act(() => closeTicketPopupToOrigin(readTicketPopup()!));
      expect(openInRail).not.toHaveBeenCalled();
      expect(readTicketPopup()).toBeNull();
    } finally {
      release();
    }
  });
});

describe("keep tab open", () => {
  it("the next ticket opens a new tab instead of replacing a kept one", () => {
    const { result } = renderHookOpen();
    result.current("t156");
    expect(isTicketTabKept("task:T-156")).toBe(false);
    keepTicketTabOpen("task:T-156");
    expect(isTicketTabKept("task:T-156")).toBe(true);
    result.current("t156");
    expect(openInRail).toHaveBeenLastCalledWith("T-156", null);
  });
});

import { renderHook } from "@testing-library/react";
function renderHookOpen() {
  return renderHook(() => useOpenTicket({ items: [ticket] }));
}

// --- The pop-up wears the frame: Dock in right rail and close; Esc returns --

// The ticket body stands in for the real one; like it, it draws the frame's Dock when the pop-up offers one.
vi.mock("./ActionBoardSurface", async () => {
  const { useContext } = await import("react");
  const { TicketFrameControls } = await import("./actionBoardTicketHeader");
  return {
    ActionBoardTicketDetail: ({ taskId }: { taskId: string }) => {
      const frame = useContext(TicketFrameControls);
      return (
        <div data-testid="ticket-body">
          {taskId}
          {frame?.dock ? <button type="button" onClick={frame.dock}>Dock in right rail</button> : null}
        </div>
      );
    },
  };
});

import { OverlayHost } from "@/ui/workbench/overlays/OverlayHost";
import { registerTicketPopupOverlay } from "./ActionBoardTicketPopup";

describe("the pop-up", () => {
  // (C-119) draws "Dock in right rail" on the ticket dialog; it replaces the earlier "no Dock" rule.
  it("has the frame's close and Dock in right rail; close returns it to the rail it came from", async () => {
    registerTicketPopupOverlay();
    render(<OverlayHost />);
    const origin = { surfaceId: "rail-tab", focus: vi.fn() };
    act(() => void openTicketPopup(ticket, origin));
    const dialog = await screen.findByRole("dialog");
    const row = dialog.querySelector<HTMLElement>('[data-surface-frame-row="overlay"]')!;
    expect(row).toBeTruthy();
    expect(within(row).getByText("T-156")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Dock in right rail" })).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: /close/i }));
    expect(origin.focus).toHaveBeenCalledOnce();
    expect(readTicketPopup()).toBeNull();
  });

  it("Dock in right rail returns a pop-up to the rail tab it came from", async () => {
    registerTicketPopupOverlay();
    render(<OverlayHost />);
    const origin = { surfaceId: "rail-tab", focus: vi.fn() };
    act(() => void openTicketPopup(ticket, origin));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Dock in right rail" }));
    expect(origin.focus).toHaveBeenCalledOnce();
    expect(readTicketPopup()).toBeNull();
    expect(openInRail).not.toHaveBeenCalled();
  });

  it("Dock in right rail opens a pop-up with no tab of its own in the board's rail tab", async () => {
    registerTicketPopupOverlay();
    render(<OverlayHost />);
    renderHookOpen();
    act(() => void openTicketPopup(ticket));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Dock in right rail" }));
    expect(openInRail).toHaveBeenLastCalledWith("T-156", null);
    expect(readTicketPopup()).toBeNull();
  });

  it("offers no Dock where there is no rail to dock into", async () => {
    registerTicketPopupOverlay();
    render(<OverlayHost />);
    act(() => void openTicketPopup(ticket));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("button", { name: /dock/i })).toBeNull();
  });

  it("Esc closes it back the same way", async () => {
    registerTicketPopupOverlay();
    render(<OverlayHost />);
    const origin = { surfaceId: "rail-tab", focus: vi.fn() };
    act(() => void openTicketPopup(ticket, origin));
    await screen.findByRole("dialog");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(origin.focus).toHaveBeenCalledOnce();
  });

  it("ignores a held close key reaching the popup until W is pressed again", async () => {
    registerTicketPopupOverlay();
    render(<OverlayHost />);
    const origin = { surfaceId: "rail-tab", focus: vi.fn() };
    act(() => void openTicketPopup(ticket, origin));
    const dialog = await screen.findByRole("dialog");
    const key = { key: "w", ctrlKey: true };
    expect(fireEvent.keyDown(dialog, { ...key, repeat: true })).toBe(false);
    expect(readTicketPopup()?.taskId).toBe(ticket.id);
    fireEvent.keyUp(dialog, key);
    fireEvent.keyDown(dialog, key);
    expect(origin.focus).toHaveBeenCalledOnce();
    expect(readTicketPopup()).toBeNull();
  });
});
