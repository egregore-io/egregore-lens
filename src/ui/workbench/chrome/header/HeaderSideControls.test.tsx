// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { HeaderSideControls } from "./HeaderSideControls";

const baseProps = {
  freezeSideHeader: false,
  isSideHeaderClosing: false,
  onToggleSide: () => {},
  onToggleSideMaximized: () => {},
  sideHeaderMinWidth: "16rem",
  sideHeaderWidth: "var(--lens-header-side-width)",
  sideIsMaximized: false,
};

describe("HeaderSideControls a11y", () => {
  afterEach(() => {
    cleanup();
  });

  it("does NOT aria-hide the closed slot (the Show-side-panel toggle stays focusable)", () => {
    render(<HeaderSideControls {...baseProps} sideOpen={false} />);

    const toggle = screen.getByRole("button", { name: /show side panel/i });
    expect(toggle).toBeTruthy();

    // The slot container must not be aria-hidden while it holds a focusable
    // control (closed state renders the Show-side-panel toggle).
    const slot = toggle.closest(".lens-header-side-slot")!;
    expect(slot.getAttribute("aria-hidden")).not.toBe("true");
  });

  it("does not aria-hide the open slot either", () => {
    render(<HeaderSideControls {...baseProps} sideOpen={true} />);

    const hide = screen.getByRole("button", { name: /hide side panel/i });
    const slot = hide.closest(".lens-header-side-slot")!;
    expect(slot.getAttribute("aria-hidden")).not.toBe("true");
  });
});
