// @vitest-environment jsdom
// Step 6: One centralized modal host (OverlayHost) + escapeCoordinator.
// Proves all 4 previously separate modal/portal systems (OverlayHost palettes,
// Action Board ticket pop-up, Reference overlays, and Overview Decision pop-up)
// share ONE portal host, ONE LIFO Escape stack, ONE backdrop dismissal handler,
// and centralized trigger focus restoration.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __getStackForTest,
  __resetOverlaysForTest,
  closeOverlayKind,
  isOverlayHostMounted,
  openOverlay,
  peekTopModalOverlay,
} from "@/stores/workbench/overlays/overlayStore";
import {
  __resetOverlayRegistryForTest,
  registerOverlay,
  type OverlayRenderProps,
} from "./overlayRegistry";
import { registerFloatingEscapeDismissal } from "./escapeCoordinator";
import { OverlayHost } from "./OverlayHost";

function makeDialogComponent<K extends "command-palette" | "ticket-popup" | "reference-overlay" | "overview-decision">(
  label: string,
  extra?: (props: OverlayRenderProps<K>) => React.ReactNode,
) {
  return function TestModal(props: OverlayRenderProps<K>) {
    return (
      <div role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}>
        <button type="button" onClick={() => props.close()}>
          Close {label}
        </button>
        <button type="button" onClick={() => props.close({ restoreFocus: false })}>
          Navigate {label}
        </button>
        {extra?.(props)}
      </div>
    );
  };
}

describe("single centralized modal host (OverlayHost)", () => {
  beforeEach(() => {
    __resetOverlaysForTest();
    __resetOverlayRegistryForTest();
    registerOverlay("command-palette", makeDialogComponent("Command palette"), { escape: true, backdrop: true });
    registerOverlay(
      "ticket-popup",
      makeDialogComponent("Ticket T-639"),
      { escape: true, backdrop: true },
      { bandClassName: "lens-ticket-popup-layer" },
    );
    registerOverlay(
      "reference-overlay",
      makeDialogComponent("Decision D-99"),
      { escape: true, backdrop: true },
      { bandClassName: "lens-refoverlay-layer" },
    );
    registerOverlay(
      "overview-decision",
      makeDialogComponent("Overview D-45"),
      { escape: true, backdrop: true },
      { bandClassName: "lens-dialog-frame-overlay", bandPlacement: "center" },
    );
  });

  afterEach(() => {
    cleanup();
    __resetOverlaysForTest();
    __resetOverlayRegistryForTest();
  });

  it("tracks host mount state and dismisses all consolidated modal kinds in strict LIFO order before floating windows", () => {
    expect(isOverlayHostMounted()).toBe(false);
    const floatClose = vi.fn();
    const unregisterFloat = registerFloatingEscapeDismissal(floatClose);
    const triggerA = document.createElement("button");
    triggerA.textContent = "Trigger A";
    document.body.appendChild(triggerA);
    triggerA.focus();

    try {
      render(<OverlayHost />);
      expect(isOverlayHostMounted()).toBe(true);

      act(() => {
        openOverlay({ kind: "overview-decision", decisionId: "d45", version: 1 }, { returnFocusTo: triggerA });
        openOverlay({ kind: "ticket-popup", taskId: "t639", taskRef: "T-639", version: 1 });
        openOverlay({ kind: "reference-overlay", seq: 1 });
        openOverlay({ kind: "command-palette" });
      });

      expect(__getStackForTest().map((inst) => inst.ref.kind)).toEqual([
        "overview-decision",
        "ticket-popup",
        "reference-overlay",
        "command-palette",
      ]);
      expect(__getStackForTest().every((inst) => inst.band === "modal")).toBe(true);

      // Every kind renders inside its centralized OverlayHost band with the expected scrim class.
      expect(document.querySelectorAll(".lens-overlay-band")).toHaveLength(4);
      expect(document.querySelectorAll(".lens-ticket-popup-layer")).toHaveLength(1);
      expect(document.querySelectorAll(".lens-refoverlay-layer")).toHaveLength(1);
      expect(document.querySelectorAll(".lens-dialog-frame-overlay")).toHaveLength(1);

      // 1st Esc: closes Command palette
      fireEvent.keyDown(window, { key: "Escape" });
      expect(peekTopModalOverlay()?.ref.kind).toBe("reference-overlay");
      expect(floatClose).not.toHaveBeenCalled();

      // 2nd Esc: closes Decision reference overlay
      fireEvent.keyDown(window, { key: "Escape" });
      expect(peekTopModalOverlay()?.ref.kind).toBe("ticket-popup");
      expect(floatClose).not.toHaveBeenCalled();

      // 3rd Esc: closes Ticket pop-up
      fireEvent.keyDown(window, { key: "Escape" });
      expect(peekTopModalOverlay()?.ref.kind).toBe("overview-decision");
      expect(floatClose).not.toHaveBeenCalled();

      // 4th Esc: closes Overview decision pop-up and restores focus to Trigger A
      fireEvent.keyDown(window, { key: "Escape" });
      expect(peekTopModalOverlay()).toBeNull();
      expect(document.activeElement).toBe(triggerA);
      expect(floatClose).not.toHaveBeenCalled();

      // 5th Esc: now reaches the background floating window
      fireEvent.keyDown(window, { key: "Escape" });
      expect(floatClose).toHaveBeenCalledTimes(1);
    } finally {
      unregisterFloat();
      triggerA.remove();
    }
    cleanup();
    expect(isOverlayHostMounted()).toBe(false);
  });

  it("takes a large pop-up off the screen in the press and apart only once the window is quiet", () => {
    vi.useFakeTimers();
    let quiet: (() => void) | undefined;
    vi.stubGlobal("requestIdleCallback", (run: () => void) => { quiet = run; return 1; });
    vi.stubGlobal("cancelIdleCallback", vi.fn());
    try {
      const Ticket = makeDialogComponent<"ticket-popup">("Large ticket");
      __resetOverlayRegistryForTest();
      registerOverlay("ticket-popup", Ticket, { escape: true, backdrop: true }, { takenApartLater: true });
      render(<><button type="button">Row</button><OverlayHost /></>);
      const row = screen.getByText("Row");
      row.focus();
      const open = () => act(() => void openOverlay({ kind: "ticket-popup", taskId: "t1", taskRef: "T-1", version: 1 }));
      const bands = () => [...document.querySelectorAll<HTMLElement>("[data-overlay-id]")];

      open();
      fireEvent.pointerDown(bands()[0]!);
      expect(bands()).toHaveLength(1);
      expect(bands()[0]!.style.display).toBe("none");
      expect(document.activeElement).toBe(row);
      act(() => void vi.advanceTimersByTime(300));
      act(() => quiet!());
      expect(bands()).toHaveLength(0);

      // The next one never shares the window with the one before it, and a jump elsewhere leaves nothing behind.
      open();
      fireEvent.pointerDown(bands()[0]!);
      open();
      expect(bands().map((band) => band.style.display)).toEqual([""]);
      act(() => closeOverlayKind("ticket-popup", { restoreFocus: false }));
      expect(bands()).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("centralizes scrim backdrop dismissal and suppresses focus restore when closing for navigation", () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Opener";
    document.body.appendChild(trigger);
    trigger.focus();

    try {
      render(<OverlayHost />);

      act(() => {
        openOverlay({ kind: "ticket-popup", taskId: "t639", taskRef: "T-639", version: 1 }, { returnFocusTo: trigger });
      });

      const dialog = screen.getByRole("dialog", { name: "Ticket T-639" });
      const scrim = dialog.closest<HTMLElement>(".lens-ticket-popup-layer")!;
      expect(scrim.classList.contains("lens-overlay-band")).toBe(true);

      // Clicking inside the dialog must NOT dismiss it.
      fireEvent.mouseDown(dialog);
      fireEvent.pointerDown(dialog);
      expect(screen.getByRole("dialog", { name: "Ticket T-639" })).toBeTruthy();

      // Clicking the scrim dismisses it and restores focus to trigger.
      fireEvent.pointerDown(scrim);
      expect(screen.queryByRole("dialog", { name: "Ticket T-639" })).toBeNull();
      expect(document.activeElement).toBe(trigger);

      // Reopen and close with { restoreFocus: false } (navigation path): must NOT restore focus to trigger.
      const elsewhere = document.createElement("button");
      elsewhere.textContent = "Elsewhere";
      document.body.appendChild(elsewhere);
      act(() => {
        openOverlay({ kind: "ticket-popup", taskId: "t639", taskRef: "T-639", version: 2 }, { returnFocusTo: trigger });
      });
      elsewhere.focus();
      fireEvent.click(screen.getByRole("button", { name: "Navigate Ticket T-639" }));
      expect(screen.queryByRole("dialog", { name: "Ticket T-639" })).toBeNull();
      expect(document.activeElement).not.toBe(trigger);
      elsewhere.remove();
    } finally {
      closeOverlayKind("ticket-popup", { skipOnClose: true, restoreFocus: false });
      trigger.remove();
    }
  });

  it("replaces a singleton modal in place without duplicating its band and moves it to top of stack", () => {
    render(<OverlayHost />);
    const onCloseFirst = vi.fn();
    const onCloseSecond = vi.fn();

    act(() => {
      openOverlay(
        { kind: "ticket-popup", taskId: "t1", taskRef: "T-1", version: 1 },
        { replace: true, onClose: onCloseFirst },
      );
      openOverlay({ kind: "command-palette" });
      openOverlay(
        { kind: "ticket-popup", taskId: "t2", taskRef: "T-2", version: 2 },
        { replace: true, onClose: onCloseSecond },
      );
    });

    expect(__getStackForTest().map((inst) => inst.ref.kind)).toEqual([
      "command-palette",
      "ticket-popup",
    ]);
    expect(document.querySelectorAll(".lens-ticket-popup-layer")).toHaveLength(1);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseSecond).toHaveBeenCalledTimes(1);
    expect(onCloseFirst).not.toHaveBeenCalled();
    expect(peekTopModalOverlay()?.ref.kind).toBe("command-palette");
  });

  it("raises a replaced mounted singleton's DOM band above a later modal and fences background scrim clicks", () => {
    render(<OverlayHost />);
    act(() => {
      openOverlay({ kind: "ticket-popup", taskId: "t1", taskRef: "T-1", version: 1 });
    });
    act(() => {
      openOverlay({ kind: "command-palette" });
    });
    const order = () =>
      Array.from(document.querySelectorAll<HTMLElement>("[data-overlay-kind]")).map(
        (el) => el.dataset.overlayKind,
      );
    expect(order()).toEqual(["ticket-popup", "command-palette"]);

    // Clicking the background ticket-popup scrim while command-palette is on top must NOT dismiss it.
    const backgroundBand = document.querySelector<HTMLElement>('[data-overlay-kind="ticket-popup"]')!;
    expect(backgroundBand.dataset.overlayTop).toBe("false");
    fireEvent.mouseDown(backgroundBand);
    fireEvent.pointerDown(backgroundBand);
    expect(order()).toEqual(["ticket-popup", "command-palette"]);

    // Replacing the mounted ticket singleton moves BOTH store top AND DOM paint order to top.
    act(() => {
      openOverlay(
        { kind: "ticket-popup", taskId: "t2", taskRef: "T-2", version: 2 },
        { replace: true },
      );
    });
    expect(peekTopModalOverlay()?.ref.kind).toBe("ticket-popup");
    expect(order()).toEqual(["command-palette", "ticket-popup"]);
    expect(document.querySelector<HTMLElement>('[data-overlay-kind="ticket-popup"]')?.dataset.overlayTop).toBe("true");
    expect(document.querySelector<HTMLElement>('[data-overlay-kind="command-palette"]')?.dataset.overlayTop).toBe("false");

    // Clicking the now-background command-palette scrim must NOT dismiss it; Escape closes ticket-popup first.
    fireEvent.pointerDown(document.querySelector<HTMLElement>('[data-overlay-kind="command-palette"]')!);
    expect(order()).toEqual(["command-palette", "ticket-popup"]);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(order()).toEqual(["command-palette"]);
  });

  it("removes all three legacy modal createPortal hosts and ReferenceOverlayRoot from source", () => {
    const root = process.cwd();
    const ticketPopupSrc = readFileSync(resolve(root, "src/ui/extensions/action-board/ActionBoardTicketPopup.tsx"), "utf8");
    const refOverlaySrc = readFileSync(resolve(root, "src/ui/features/references/chips/referenceOverlay.tsx"), "utf8");
    const overviewSrc = readFileSync(resolve(root, "src/ui/extensions/projects-dashboard/OverviewActionables.tsx"), "utf8");
    const shellSrc = readFileSync(resolve(root, "src/ui/workbench/chrome/WorkbenchShell.tsx"), "utf8");

    expect(ticketPopupSrc).not.toMatch(/\bcreatePortal\s*\(/);
    expect(ticketPopupSrc).not.toContain('from "react-dom"');
    expect(ticketPopupSrc).not.toMatch(/\bfunction\s+ActionBoardTicketPopupHost\b/);
    expect(refOverlaySrc).not.toMatch(/\bcreatePortal\s*\(/);
    expect(refOverlaySrc).not.toContain('from "react-dom"');
    expect(refOverlaySrc).not.toMatch(/\bfunction\s+ReferenceOverlayRoot\b/);
    expect(overviewSrc).not.toMatch(/\bcreatePortal\s*\(/);
    expect(overviewSrc).not.toContain('from "react-dom"');
    expect(shellSrc).not.toContain("ReferenceOverlayRoot");
  });
});
