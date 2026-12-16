// @vitest-environment jsdom
// The first-boot wizard may lock the app while shown, but the user can ALWAYS
// exit — [x] and Escape both dismiss for the run (Owner, 2026-07-05).
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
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
import { Wizard } from "./Wizard";
import type { NexusUi } from "../runtime";

afterEach(() => {
  cleanup();
  __resetOverlaysForTest();
  __resetOverlayRegistryForTest();
});

function stubUi(): NexusUi {
  return {
    suggestedIdentityName: () => null,
    completeFirstBoot: vi.fn(async () => null),
    store: {
      subscribe: () => () => {},
      getSnapshot: (() => {
        const snapshot = { members: [] };
        return () => snapshot;
      })(),
    },
  } as unknown as NexusUi;
}

describe("Wizard exit paths", () => {
  it("shows the v5 Welcome to Nexus panel and dismisses on Cancel", () => {
    const onDismiss = vi.fn();
    render(<Wizard ui={stubUi()} onDismiss={onDismiss} />);

    expect(screen.getByRole("heading", { name: "Welcome to Nexus" })).toBeTruthy();
    expect(
      screen.getByText(
        "Your name is how agents and teammates see you. Your first sign-in registers your identity.",
      ),
    ).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/Workspace identity|change this later in Admin|operator/);
    expect(screen.getByRole("button", { name: "Continue" }).getAttribute("data-lens-variant")).toBe("primary");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("Set up a passkey opens the passkey page", () => {
    const onSetUpPasskey = vi.fn();
    render(<Wizard ui={stubUi()} onDismiss={vi.fn()} onSetUpPasskey={onSetUpPasskey} />);
    const row = screen.getByTestId("nexus-setup-passkey");
    expect(row.textContent).toContain("Set up a passkey");
    expect(row.textContent).toContain("Pair a phone or browser later");
    fireEvent.click(row);
    expect(onSetUpPasskey).toHaveBeenCalledTimes(1);
  });

  it("dismisses on Escape", () => {
    const onDismiss = vi.fn();
    render(<Wizard ui={stubUi()} onDismiss={onDismiss} />);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("shows no Cancel when no dismiss handler is provided", () => {
    render(<Wizard ui={stubUi()} />);

    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it("dismisses only the sign-in dialog on first Escape when opened over a floating chat, then closes the float on second Escape", () => {
    const teardownCoordinator = buildEscapeCoordinator();
    const floatClose = vi.fn();
    const unregisterFloat = registerFloatingEscapeDismissal(floatClose);
    const onDismiss = vi.fn();

    try {
      const { unmount } = render(<Wizard ui={stubUi()} onDismiss={onDismiss} />);
      const nameInput = screen.getByLabelText("Your name");

      // IME composition Escape leaves both Wizard and float open.
      act(() => {
        nameInput.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
            isComposing: true,
          }),
        );
      });
      expect(onDismiss).not.toHaveBeenCalled();
      expect(floatClose).not.toHaveBeenCalled();

      // First unconsumed Escape in the name field closes ONLY the Wizard.
      act(() => {
        nameInput.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(onDismiss).toHaveBeenCalledTimes(1);
      expect(floatClose).not.toHaveBeenCalled();

      // After Wizard closes/unmounts, the next Escape reaches the floating chat.
      unmount();
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(floatClose).toHaveBeenCalledTimes(1);
    } finally {
      unregisterFloat();
      teardownCoordinator();
    }
  });

  it("yields to a host-managed non-dismissible or dismissible overlay ahead of the sign-in dialog", () => {
    const teardownCoordinator = buildEscapeCoordinator();
    const floatClose = vi.fn();
    const unregisterFloat = registerFloatingEscapeDismissal(floatClose);
    const onDismiss = vi.fn();
    registerOverlay("create-project", () => null, { escape: false, backdrop: false });
    registerOverlay("command-palette", () => null, { escape: true, backdrop: true });

    try {
      render(<Wizard ui={stubUi()} onDismiss={onDismiss} />);
      const nameInput = screen.getByLabelText("Your name");

      // Non-dismissible managed overlay blocks Wizard and float.
      act(() => {
        openOverlay({ kind: "create-project" });
      });
      act(() => {
        nameInput.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(peekTopModalOverlay()?.ref.kind).toBe("create-project");
      expect(onDismiss).not.toHaveBeenCalled();
      expect(floatClose).not.toHaveBeenCalled();

      // Dismissible managed overlay closes first; Wizard and float stay open.
      act(() => {
        __resetOverlaysForTest();
        openOverlay({ kind: "command-palette" });
      });
      act(() => {
        nameInput.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(peekTopModalOverlay()).toBeNull();
      expect(onDismiss).not.toHaveBeenCalled();
      expect(floatClose).not.toHaveBeenCalled();

      // Next Escape dismisses Wizard only.
      act(() => {
        nameInput.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(onDismiss).toHaveBeenCalledTimes(1);
      expect(floatClose).not.toHaveBeenCalled();
    } finally {
      unregisterFloat();
      teardownCoordinator();
    }
  });
});
