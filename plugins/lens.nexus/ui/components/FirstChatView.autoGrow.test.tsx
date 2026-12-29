// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FirstChatView } from "./FirstChatView";

function baseProps(overrides: Partial<Parameters<typeof FirstChatView>[0]> = {}): Parameters<typeof FirstChatView>[0] {
  return {
    role: null,
    onRole: () => {},
    noModels: "",
    project: "",
    projects: [],
    onProject: () => {},
    creating: false,
    name: "scout",
    kind: "claude",
    choices: ["claude"],
    text: "",
    sent: false,
    busy: false,
    loading: false,
    error: null,
    keepComposer: true,
    onName: () => {},
    onKind: () => {},
    onText: () => {},
    onSend: () => {},
    onAdvanced: () => {},
    onRefresh: () => {},
    ...overrides,
  };
}

describe("FirstChatView auto-grow", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("measures restored multiline drafts on mount, remounts via keepComposer/opening, and preserves pending shrink", () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      if (id >= 1 && id <= rafQueue.length) rafQueue[id - 1] = () => {};
    });

    let measuredScrollHeight = 96;
    const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        return measuredScrollHeight;
      },
    });
    try {
      const multiline = "line 1\nline 2\nline 3";
      const { rerender } = render(<FirstChatView {...baseProps({ text: multiline })} />);
      const box = screen.getByLabelText("Message") as HTMLTextAreaElement;
      expect(box.style.height).toBe("");
      act(() => {
        for (const cb of rafQueue.splice(0)) cb(16);
      });
      expect(box.style.height).toBe("96px");

      // Remount via keepComposer toggle with unchanged text re-measures the new node.
      measuredScrollHeight = 120;
      rerender(<FirstChatView {...baseProps({ text: multiline, keepComposer: false })} />);
      rerender(<FirstChatView {...baseProps({ text: multiline, keepComposer: true })} />);
      const remounted = screen.getByLabelText("Message") as HTMLTextAreaElement;
      act(() => {
        for (const cb of rafQueue.splice(0)) cb(32);
      });
      expect(remounted.style.height).toBe("120px");

      // Clearing multiline text then typing before paint cancels first rAF but still shrinks.
      measuredScrollHeight = 24;
      rerender(<FirstChatView {...baseProps({ text: "" })} />);
      rerender(<FirstChatView {...baseProps({ text: "a" })} />);
      act(() => {
        for (const cb of rafQueue.splice(0)) cb(48);
      });
      expect(remounted.style.height).toBe("24px");
    } finally {
      if (origScrollHeight) Object.defineProperty(HTMLElement.prototype, "scrollHeight", origScrollHeight);
    }
  });
});
