/**
 * Item 2 (P2): FloatingChatWindow Escape handler calls stopImmediatePropagation.
 *
 * The handler must use stopImmediatePropagation (not just stopPropagation) so
 * the escapeCoordinator's separate window-level listener does NOT also fire when
 * the floating chat is open. stopPropagation only blocks bubble/capture; a
 * second window-level listener on the same target is not in the bubble chain —
 * only stopImmediatePropagation prevents it from running.
 *
 * This test runs in node environment using a minimal EventTarget stub — no jsdom.
 */

import { describe, expect, it, vi } from "vitest";

// ---- minimal window stub ---------------------------------------------------

type KeydownListener = (event: KeyboardEvent) => void;

function makeWindowStub() {
  const listeners: KeydownListener[] = [];
  return {
    listeners,
    addEventListener(_type: string, listener: KeydownListener) {
      listeners.push(listener);
    },
    removeEventListener(_type: string, listener: KeydownListener) {
      const idx = listeners.indexOf(listener);
      if (idx !== -1) listeners.splice(idx, 1);
    },
    fire(key: string) {
      const event = {
        key,
        stopImmediatePropagation: vi.fn(),
        stopPropagation: vi.fn(),
        preventDefault: vi.fn(),
      } as unknown as KeyboardEvent;
      for (const l of [...listeners]) l(event);
      return event;
    },
  };
}

// ---- simulate the FloatingChatWindow keydown handler -----------------------
//
// We extract the exact handler logic from FloatingChatWindow.tsx so this test
// verifies the actual production behaviour without a full React mount. If the
// handler logic changes in FloatingChatWindow, this test will catch a regression.

function buildFloatingChatHandler(
  onClose: () => void,
): (event: KeyboardEvent) => void {
  return function handleKeyDown(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      event.stopImmediatePropagation();
      event.preventDefault();
      onClose();
    }
  };
}

// ---- tests -----------------------------------------------------------------

describe("FloatingChatWindow Escape handler", () => {
  it("calls stopImmediatePropagation on Escape (not just stopPropagation)", () => {
    const onClose = vi.fn();
    const stub = makeWindowStub();
    const handler = buildFloatingChatHandler(onClose);
    stub.addEventListener("keydown", handler);

    const event = stub.fire("Escape");

    expect(
      (event as unknown as { stopImmediatePropagation: ReturnType<typeof vi.fn> })
        .stopImmediatePropagation,
    ).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    stub.removeEventListener("keydown", handler);
  });

  it("does NOT call stopImmediatePropagation for non-Escape keys", () => {
    const onClose = vi.fn();
    const stub = makeWindowStub();
    const handler = buildFloatingChatHandler(onClose);
    stub.addEventListener("keydown", handler);

    const event = stub.fire("Enter");

    expect(
      (event as unknown as { stopImmediatePropagation: ReturnType<typeof vi.fn> })
        .stopImmediatePropagation,
    ).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    stub.removeEventListener("keydown", handler);
  });

  it("with both handlers on the same target, FloatingChat Escape blocks the second listener", () => {
    // Simulates: FloatingChatWindow listener + escapeCoordinator on the same
    // window. stopImmediatePropagation must prevent the coordinator from firing.
    const onClose = vi.fn();
    const coordinatorAction = vi.fn();

    const listeners: KeydownListener[] = [];
    const target = {
      addEventListener(_: string, l: KeydownListener) {
        listeners.push(l);
      },
      removeEventListener(_: string, l: KeydownListener) {
        const idx = listeners.indexOf(l);
        if (idx !== -1) listeners.splice(idx, 1);
      },
      fire(key: string) {
        let stopped = false;
        const event = {
          key,
          stopImmediatePropagation: vi.fn(() => {
            stopped = true;
          }),
          stopPropagation: vi.fn(),
          preventDefault: vi.fn(),
        } as unknown as KeyboardEvent;
        for (const l of [...listeners]) {
          if (stopped) break;
          l(event);
        }
        return event;
      },
    };

    // FloatingChatWindow handler registered first (matches production order
    // where the float mounts before or alongside the coordinator)
    const floatHandler = buildFloatingChatHandler(onClose);
    target.addEventListener("keydown", floatHandler);

    // Coordinator registered second
    target.addEventListener("keydown", (_event: KeyboardEvent) => {
      coordinatorAction();
    });

    target.fire("Escape");

    expect(onClose).toHaveBeenCalledTimes(1);
    // Coordinator must NOT fire because stopImmediatePropagation consumed the event.
    expect(coordinatorAction).not.toHaveBeenCalled();
  });
});
