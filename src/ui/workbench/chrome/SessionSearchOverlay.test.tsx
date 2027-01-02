// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import React from "react";
import type { SessionMeta } from "@/ports";

const mockTo = vi.fn();
const closeMock = vi.fn();
const sessions = Array.from({ length: 25 }, (_, index) => ({
  id: `session-${index + 1}`,
  title: index === 24 ? "Very old architecture notes" : `Session ${index + 1}`,
  provider: index === 24 ? "opencode-go:deepseek-v4-pro" : "test",
  scaffolds: [],
  created_at: index,
  updated_at: index,
  is_current: false,
  archived_at: index === 24 ? 123 : null,
})) satisfies SessionMeta[];
const stableArchivePort = {
  listSessions: async () => sessions,
};

vi.mock("@/stores/session/sessionArchive", () => ({
  useSessionArchivePort: () => stableArchivePort,
}));

vi.mock("@/stores/workbench/navigation/NavigationProvider", () => ({
  useNavigation: () => ({
    to: mockTo,
  }),
}));

vi.mock("@/ui/design/primitives", () => ({
  Input: React.forwardRef<
    HTMLInputElement,
    React.InputHTMLAttributes<HTMLInputElement>
  >((props, ref) =>
    React.createElement("input", {
      ...props,
      ref,
      "data-testid": "session-search-input",
    }),
  ),
}));

import { SessionSearchOverlay } from "./SessionSearchOverlay";

const overlayRef = { kind: "session-search" as const };

beforeEach(() => {
  vi.clearAllMocks();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    fn(0);
    return 0;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
});

afterEach(() => {
  cleanup();
});

describe("SessionSearchOverlay", () => {
  it("searches the full session list instead of the 20-item command palette slice", async () => {
    render(
      <SessionSearchOverlay overlayRef={overlayRef} close={closeMock} />,
    );

    fireEvent.change(screen.getByTestId("session-search-input"), {
      target: { value: "architecture" },
    });

    expect(await screen.findByText("Very old architecture notes")).toBeTruthy();
    expect(screen.getByText("Archived")).toBeTruthy();
  });

  it("opens the selected session through canonical navigation and closes", async () => {
    render(
      <SessionSearchOverlay overlayRef={overlayRef} close={closeMock} />,
    );

    fireEvent.change(screen.getByTestId("session-search-input"), {
      target: { value: "architecture" },
    });
    const result = await screen.findByText("Very old architecture notes");
    fireEvent.click(result.closest("button")!);

    await waitFor(() =>
      expect(mockTo).toHaveBeenCalledWith({
        kind: "session",
        sessionId: "session-25",
      }),
    );
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  it("supports combobox/listbox roles, Home/End, empty ArrowDown, and IME Enter guard", async () => {
    render(
      <SessionSearchOverlay overlayRef={overlayRef} close={closeMock} />,
    );
    const input = screen.getByRole("combobox", { name: "Search conversations" });
    const listbox = screen.getByRole("listbox", { name: "Matching conversations" });
    expect(input.getAttribute("aria-controls")).toBe(listbox.id);

    const options = await screen.findAllByRole("option");
    expect(options.length).toBeGreaterThanOrEqual(2);
    for (const option of options) {
      expect(option.tabIndex).toBe(-1);
    }

    fireEvent.keyDown(input, { key: "End" });
    expect(options[options.length - 1]!.getAttribute("aria-selected")).toBe("true");

    // Modified Home/End and composing navigation stay with the input.
    const shiftHome = new KeyboardEvent("keydown", { key: "Home", shiftKey: true, cancelable: true, bubbles: true });
    fireEvent(input, shiftHome);
    expect(shiftHome.defaultPrevented).toBe(false);
    expect(options[options.length - 1]!.getAttribute("aria-selected")).toBe("true");

    const composingHome = new KeyboardEvent("keydown", { key: "Home", isComposing: true, keyCode: 229, cancelable: true, bubbles: true });
    fireEvent(input, composingHome);
    expect(composingHome.defaultPrevented).toBe(false);
    expect(options[options.length - 1]!.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(input, { key: "Home" });
    expect(options[0]!.getAttribute("aria-selected")).toBe("true");

    const shiftEnd = new KeyboardEvent("keydown", { key: "End", shiftKey: true, cancelable: true, bubbles: true });
    fireEvent(input, shiftEnd);
    expect(shiftEnd.defaultPrevented).toBe(false);
    expect(options[0]!.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(input, { key: "Enter", isComposing: true, keyCode: 229 });
    expect(mockTo).not.toHaveBeenCalled();
    expect(closeMock).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "no-match-xyz-999" } });
    await screen.findByText("No matching conversations.");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.change(input, { target: { value: "architecture" } });
    const matched = await screen.findAllByRole("option");
    expect(matched[0]!.getAttribute("aria-selected")).toBe("true");
  });
});
