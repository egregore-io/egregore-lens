// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@/lib/types";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";
import { LensMessageView } from "./LensMessageView";

const { surfaceUserActionErrorMock } = vi.hoisted(() => ({
  surfaceUserActionErrorMock: vi.fn(),
}));

vi.mock("@/stores/userActions", () => ({
  surfaceUserActionError: surfaceUserActionErrorMock,
}));

const assistantMessage: ChatMessage & { kind: "message" } = {
  id: "a1",
  kind: "message",
  role: "assistant",
  content: "Done",
  timestamp: 1,
};

function viewModel(overrides: Partial<LensChatViewModel> = {}): LensChatViewModel {
  return {
    bootError: null,
    canRewind: true,
    chatId: "chat-1",
    draft: "",
    inFlight: false,
    listRewindSnapshots: async () => [],
    messages: [assistantMessage],
    ready: true,
    readonly: false,
    readonlyBranchView: null,
    rows: [assistantMessage],
    sessionId: "session-1",
    suggestions: [],
    toolCalls: [],
    branchFromMessage: vi.fn(),
    editMessage: vi.fn(),
    inspectAuxiliary: vi.fn(),
    submit: vi.fn(),
    submitText: vi.fn(),
    undoFromMessage: vi.fn(),
    stop: vi.fn(),
    ...overrides,
  };
}

function findUndoButton(): HTMLButtonElement {
  const button = screen.getByLabelText("Undo this turn");
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error("undo button not found");
  }
  return button;
}

function findBranchButton(): HTMLButtonElement {
  const button = Array.from(document.querySelectorAll("button")).find((node) =>
    /branch conversation/i.test(node.getAttribute("title") ?? ""),
  );
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error("branch button not found");
  }
  return button;
}

describe("LensMessageView rewind controls", () => {
  afterEach(() => cleanup());

  beforeEach(() => {
    surfaceUserActionErrorMock.mockReset();
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  });

  it("disables undo when no rewind target is available", async () => {
    render(<LensMessageView viewModel={viewModel()} />);

    await waitFor(() => {
      expect(findUndoButton().disabled).toBe(true);
    });
    expect(findUndoButton().getAttribute("title")).toBe(
      "No rewind target is available for this turn yet",
    );
    expect(findBranchButton().disabled).toBe(false);
  });

  it("surfaces rewind failures through the user-action error helper", async () => {
    const error = new Error("rewind failed");
    const undoFromMessage = vi.fn(async () => {
      throw error;
    });
    render(
      <LensMessageView
        viewModel={viewModel({
          listRewindSnapshots: async () => [
            {
              id: "snapshot-1",
              index: 0,
              message_cycle: 1,
              trigger: "turn",
              turn_id: "turn-1",
            },
          ],
          undoFromMessage,
        })}
      />,
    );

    await waitFor(() => {
      expect(findUndoButton().disabled).toBe(false);
    });
    expect(findUndoButton().getAttribute("title")).toBe(
      "Rewind to the state before this turn ran",
    );
    fireEvent.click(findUndoButton());

    await waitFor(() => {
      expect(surfaceUserActionErrorMock).toHaveBeenCalledWith(
        error,
        expect.objectContaining({
          action: "rewind.undo",
          area: "chat",
        }),
      );
    });
  });
});
