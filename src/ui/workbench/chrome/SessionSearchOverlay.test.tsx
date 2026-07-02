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
});
