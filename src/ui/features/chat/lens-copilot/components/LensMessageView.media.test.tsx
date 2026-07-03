// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@/lib/types";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";
import { LensMessageView } from "./LensMessageView";

const { readImageDataUrlMock } = vi.hoisted(() => ({
  readImageDataUrlMock: vi.fn(),
}));

vi.mock("@/stores/userActions", () => ({
  surfaceUserActionError: vi.fn(),
}));

const userMessage: ChatMessage & { kind: "message" } = {
  id: "u1",
  kind: "message",
  role: "user",
  content: "Describe the attached image.",
  timestamp: 1,
  metadata: {
    media_refs: [
      {
        component_id: "media-1",
        id: "media-1",
        label: "diagram.png",
        media_kind: "image",
        mime_type: "image/png",
        path: "/tmp/session/media/blobs/abc123",
        source: "pact",
      },
    ],
  },
};

function viewModel(overrides: Partial<LensChatViewModel> = {}): LensChatViewModel {
  return {
    bootError: null,
    canRewind: true,
    chatId: "chat-1",
    draft: "",
    inFlight: false,
    listRewindSnapshots: async () => [],
    messages: [userMessage],
    ready: true,
    readonly: false,
    readonlyBranchView: null,
    rows: [userMessage],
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

describe("LensMessageView media rows", () => {
  afterEach(() => cleanup());

  beforeEach(() => {
    readImageDataUrlMock.mockReset();
    readImageDataUrlMock.mockResolvedValue("data:image/png;base64,abc123");
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    Object.defineProperty(window, "lensElectron", {
      configurable: true,
      value: {
        convertFileSrc: (path: string) => `lens-file://${path}`,
        readImageDataUrl: readImageDataUrlMock,
      },
    });
  });

  it("renders projected user image refs from chat row metadata", async () => {
    render(<LensMessageView viewModel={viewModel()} />);

    const image = await screen.findByAltText("diagram.png");
    expect(image.className).toContain("lens-chat-user-media-thumb");
    await waitFor(() => {
      expect(readImageDataUrlMock).toHaveBeenCalledWith(
        "/tmp/session/media/blobs/abc123",
        "image/png",
      );
      expect(image.getAttribute("src")).toBe("data:image/png;base64,abc123");
    });
    await waitFor(() => {
      expect(screen.getByText("Describe the attached image.")).toBeTruthy();
    });
  });
});
