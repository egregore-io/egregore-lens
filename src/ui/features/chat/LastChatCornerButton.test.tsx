// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  isPanelDragActive,
  setFloatingDragActive,
  setPanelDragActive,
} from "@/ui/workbench/routing/panelDragSignals";
import { LastChatCornerButton } from "./LastChatCornerButton";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  while (isPanelDragActive()) setPanelDragActive(false, "vertical");
  setFloatingDragActive(false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("LastChatCornerButton", () => {
  it("stays hidden until the pointer approaches the bottom-right corner and opens on click", () => {
    const onOpen = vi.fn();
    const { container } = render(
      <div style={{ width: 1000, height: 800 }}>
        <LastChatCornerButton chatTitle="rover" onOpen={onOpen} />
      </div>,
    );

    const wrapper = container.firstElementChild as HTMLElement;
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 800,
      width: 1000,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const button = screen.getByTestId("last-chat-corner-button");
    expect(button.getAttribute("data-visible")).toBe("false");

    // Moving far from the corner keeps it hidden.
    fireEvent.pointerMove(window, { clientX: 200, clientY: 200 });
    expect(button.getAttribute("data-visible")).toBe("false");

    // Approaching the bottom-right corner reveals it.
    fireEvent.pointerMove(window, { clientX: 950, clientY: 760 });
    expect(button.getAttribute("data-visible")).toBe("true");
    expect(button.textContent).toContain("rover");

    fireEvent.click(button);
    expect(onOpen).toHaveBeenCalledTimes(1);

    // Moving back away hides it again.
    fireEvent.pointerMove(window, { clientX: 400, clientY: 400 });
    expect(button.getAttribute("data-visible")).toBe("false");
  });

  it("stays hidden while the floating chat card is already open", () => {
    render(
      <div>
        <LastChatCornerButton chatTitle="rover" hidden onOpen={vi.fn()} />
      </div>,
    );

    const button = screen.getByTestId("last-chat-corner-button");
    fireEvent.pointerMove(window, { clientX: 990, clientY: 790 });
    expect(button.getAttribute("data-visible")).toBe("false");
  });

  it("caches container rect across pointermoves and pauses during active drags", () => {
    const { container } = render(
      <div style={{ width: 1000, height: 800 }}>
        <LastChatCornerButton chatTitle="rover" onOpen={vi.fn()} />
      </div>,
    );
    const wrapper = container.firstElementChild as HTMLElement;
    const rectSpy = vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 800,
      width: 1000,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const button = screen.getByTestId("last-chat-corner-button");
    fireEvent.pointerMove(window, { clientX: 200, clientY: 200 });
    fireEvent.pointerMove(window, { clientX: 300, clientY: 300 });
    fireEvent.pointerMove(window, { clientX: 950, clientY: 760 });
    // Cached after the first non-zero measurement — zero repeated reflows per pixel.
    expect(rectSpy).toHaveBeenCalledTimes(1);
    expect(button.getAttribute("data-visible")).toBe("true");

    // While a panel or floating drag is active, global pointermove skips proximity work.
    setPanelDragActive(true, "vertical");
    fireEvent.pointerMove(window, { clientX: 100, clientY: 100 });
    expect(button.getAttribute("data-visible")).toBe("true");
    setPanelDragActive(false, "vertical");

    setFloatingDragActive(true);
    fireEvent.pointerMove(window, { clientX: 100, clientY: 100 });
    expect(button.getAttribute("data-visible")).toBe("true");
    setFloatingDragActive(false);

    fireEvent.pointerMove(window, { clientX: 100, clientY: 100 });
    expect(button.getAttribute("data-visible")).toBe("false");
  });
});
