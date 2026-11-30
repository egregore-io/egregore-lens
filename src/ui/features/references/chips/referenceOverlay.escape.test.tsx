// @vitest-environment jsdom
// T-594 mounted regression: real ReferenceOverlayRoot (decision/message dialogs)
// and real ActionBoardTicketPopupHost mounted alongside the real window Escape
// coordinator and a registered floating chat dismissal. Verifies:
//   - First Escape closes the newer decision/ticket dialog, leaving the background
//     floating chat open ({ dialogStillOpen: false, floatCloseCalls: 0 });
//   - Second Escape closes the background floating chat;
//   - Host-managed and non-dismissible overlays retain precedence over both;
//   - Local defaultPrevented (editor/popover) and IME Escape leave both open;
//   - Stacked dialogs (decision over ticket popup over float) close strictly one
//     surface per Escape in LIFO order.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetOverlaysForTest,
  openOverlay,
  peekTopModalOverlay,
} from "@/stores/workbench/overlays/overlayStore";
import {
  __resetOverlayRegistryForTest,
  registerOverlay,
} from "@/ui/workbench/overlays/overlayRegistry";
import {
  buildEscapeCoordinator,
  registerFloatingEscapeDismissal,
} from "@/ui/workbench/overlays/escapeCoordinator";
import {
  closeTicketPopup,
  openTicketPopup,
  readTicketPopup,
} from "@/ui/extensions/action-board/actionBoardTicketOpen";

vi.mock("@/ui/extensions/action-board/ActionBoardSurface", () => ({
  ActionBoardTicketDetail: ({ taskId }: { taskId: string }) => (
    <div data-testid="ticket-popup-body">Ticket {taskId}</div>
  ),
}));

vi.mock("@/ui/extensions/projects-dashboard/ProjectNeedsYouPanel", () => ({
  DecisionOverlayCard: ({ decisionRef }: { decisionRef: string }) => (
    <div data-testid="decision-overlay-body">Decision {decisionRef}</div>
  ),
}));

import { ActionBoardTicketPopupHost } from "@/ui/extensions/action-board/ActionBoardTicketPopup";
import {
  openReferenceOverlay,
  readReferenceOverlay,
  ReferenceOverlayRoot,
  resetReferenceOverlayForTests,
} from "./referenceOverlay";

function dispatchEscape(target: EventTarget, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe("ReferenceOverlayRoot + ActionBoardTicketPopupHost Escape precedence over floating chat", () => {
  beforeEach(() => {
    __resetOverlaysForTest();
    resetReferenceOverlayForTests();
    closeTicketPopup();
  });

  afterEach(() => {
    cleanup();
    __resetOverlaysForTest();
    resetReferenceOverlayForTests();
    closeTicketPopup();
    __resetOverlayRegistryForTest();
  });

  it("closes a mounted Decision reference dialog on first Escape and leaves the background float open until second Escape", () => {
    const teardownCoordinator = buildEscapeCoordinator();
    const floatClose = vi.fn();
    const unregisterFloat = registerFloatingEscapeDismissal(floatClose);

    try {
      render(<ReferenceOverlayRoot />);

      act(() => {
        expect(openReferenceOverlay({ kind: "decision", alias: "D-46" })).toBe(true);
      });

      const dialog = screen.getByRole("dialog", { name: "Decision D-46" });
      expect(document.activeElement).toBe(dialog);

      // First Escape: must close the focused Decision dialog, NOT the background float.
      dispatchEscape(dialog);
      expect({
        dialogStillOpen: screen.queryByRole("dialog", { name: "Decision D-46" }) !== null,
        overlayStillOpen: readReferenceOverlay() !== null,
        floatCloseCalls: floatClose.mock.calls.length,
      }).toEqual({
        dialogStillOpen: false,
        overlayStillOpen: false,
        floatCloseCalls: 0,
      });

      // Second Escape: now reaches the background float.
      dispatchEscape(window);
      expect(floatClose).toHaveBeenCalledTimes(1);
    } finally {
      unregisterFloat();
      teardownCoordinator();
    }
  });

  it("closes a mounted Action Board ticket popup on first Escape and leaves the background float open until second Escape", async () => {
    const teardownCoordinator = buildEscapeCoordinator();
    const floatClose = vi.fn();
    const unregisterFloat = registerFloatingEscapeDismissal(floatClose);

    try {
      render(<ActionBoardTicketPopupHost />);

      act(() => {
        expect(openTicketPopup({ id: "task-594", ref: "T-594" })).toBe(true);
      });

      const dialog = await screen.findByRole("dialog", { name: "T-594" });
      expect(document.activeElement).toBe(dialog);

      // First Escape closes the ticket popup only.
      dispatchEscape(dialog);
      expect({
        ticketPopupStillOpen: readTicketPopup() !== null,
        floatCloseCalls: floatClose.mock.calls.length,
      }).toEqual({
        ticketPopupStillOpen: false,
        floatCloseCalls: 0,
      });

      // Second Escape closes the background float.
      dispatchEscape(window);
      expect(floatClose).toHaveBeenCalledTimes(1);
    } finally {
      unregisterFloat();
      teardownCoordinator();
    }
  });

  it("keeps Ctrl/Cmd+W closing the ticket popup without dismissing the background float", async () => {
    const teardownCoordinator = buildEscapeCoordinator();
    const floatClose = vi.fn();
    const unregisterFloat = registerFloatingEscapeDismissal(floatClose);

    try {
      render(<ActionBoardTicketPopupHost />);
      act(() => {
        expect(openTicketPopup({ id: "task-594", ref: "T-594" })).toBe(true);
      });
      const dialog = await screen.findByRole("dialog", { name: "T-594" });

      fireEvent.keyDown(dialog, { key: "w", ctrlKey: true });
      expect(readTicketPopup()).toBeNull();
      expect(floatClose).not.toHaveBeenCalled();
    } finally {
      unregisterFloat();
      teardownCoordinator();
    }
  });

  it("closes stacked Decision dialog -> Ticket popup -> background float strictly one surface per Escape", async () => {
    const teardownCoordinator = buildEscapeCoordinator();
    const floatClose = vi.fn();
    const unregisterFloat = registerFloatingEscapeDismissal(floatClose);

    try {
      render(
        <>
          <ActionBoardTicketPopupHost />
          <ReferenceOverlayRoot />
        </>,
      );

      act(() => {
        expect(openTicketPopup({ id: "task-594", ref: "T-594" })).toBe(true);
      });
      await screen.findByRole("dialog", { name: "T-594" });

      act(() => {
        expect(openReferenceOverlay({ kind: "decision", alias: "D-46" })).toBe(true);
      });
      const decisionDialog = screen.getByRole("dialog", { name: "Decision D-46" });

      // 1st Escape: closes the topmost Decision dialog only.
      dispatchEscape(decisionDialog);
      expect(readReferenceOverlay()).toBeNull();
      expect(readTicketPopup()?.taskId).toBe("task-594");
      expect(floatClose).not.toHaveBeenCalled();

      // 2nd Escape: closes the underlying Ticket popup only.
      dispatchEscape(window);
      expect(readTicketPopup()).toBeNull();
      expect(floatClose).not.toHaveBeenCalled();

      // 3rd Escape: closes the background float.
      dispatchEscape(window);
      expect(floatClose).toHaveBeenCalledTimes(1);
    } finally {
      unregisterFloat();
      teardownCoordinator();
    }
  });

  it("preserves host-managed dismissible and non-dismissible overlay precedence ahead of portaled dialogs and float", () => {
    const teardownCoordinator = buildEscapeCoordinator();
    const floatClose = vi.fn();
    const unregisterFloat = registerFloatingEscapeDismissal(floatClose);
    registerOverlay("create-project", () => null, { escape: false, backdrop: false });
    registerOverlay("command-palette", () => null, { escape: true, backdrop: true });

    try {
      render(<ReferenceOverlayRoot />);
      act(() => {
        expect(openReferenceOverlay({ kind: "decision", alias: "D-46" })).toBe(true);
      });

      // Non-dismissible host modal blocks fall-through to both Decision dialog and float.
      act(() => {
        openOverlay({ kind: "create-project" });
      });
      dispatchEscape(window);
      expect(peekTopModalOverlay()?.ref.kind).toBe("create-project");
      expect(readReferenceOverlay()?.kind).toBe("decision");
      expect(floatClose).not.toHaveBeenCalled();

      // Dismissible host modal on top closes first; Decision dialog and float remain open.
      act(() => {
        __resetOverlaysForTest();
        openOverlay({ kind: "command-palette" });
      });
      dispatchEscape(window);
      expect(peekTopModalOverlay()).toBeNull();
      expect(readReferenceOverlay()?.kind).toBe("decision");
      expect(floatClose).not.toHaveBeenCalled();

      // Next Escape closes Decision dialog; float remains open.
      dispatchEscape(window);
      expect(readReferenceOverlay()).toBeNull();
      expect(floatClose).not.toHaveBeenCalled();

      // Final Escape closes float.
      dispatchEscape(window);
      expect(floatClose).toHaveBeenCalledTimes(1);
    } finally {
      unregisterFloat();
      teardownCoordinator();
    }
  });

  it("preserves local defaultPrevented (editor/popover) and IME composition guards inside a mounted Decision dialog", () => {
    const teardownCoordinator = buildEscapeCoordinator();
    const floatClose = vi.fn();
    const unregisterFloat = registerFloatingEscapeDismissal(floatClose);

    try {
      render(<ReferenceOverlayRoot />);
      act(() => {
        expect(openReferenceOverlay({ kind: "decision", alias: "D-46" })).toBe(true);
      });
      const dialog = screen.getByRole("dialog", { name: "Decision D-46" });

      // Child component (e.g. editor / Radix menu) consumes Escape locally.
      const child = document.createElement("div");
      dialog.appendChild(child);
      const consumeLocal = (event: KeyboardEvent) => event.preventDefault();
      child.addEventListener("keydown", consumeLocal);
      dispatchEscape(child);
      child.removeEventListener("keydown", consumeLocal);

      expect(readReferenceOverlay()?.kind).toBe("decision");
      expect(floatClose).not.toHaveBeenCalled();

      // IME composition Escape leaves both open.
      dispatchEscape(dialog, { isComposing: true });
      expect(readReferenceOverlay()?.kind).toBe("decision");
      expect(floatClose).not.toHaveBeenCalled();

      // Fresh unconsumed Escape closes only the Decision dialog.
      dispatchEscape(dialog);
      expect(readReferenceOverlay()).toBeNull();
      expect(floatClose).not.toHaveBeenCalled();
    } finally {
      unregisterFloat();
      teardownCoordinator();
    }
  });
});
