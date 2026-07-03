// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";
import { LensChatInput } from "./LensChatInput";

const {
  mockCompressImageForAttachment,
  mockCompressedBlob,
  mockCreateObjectURL,
  mockListProviders,
  mockRevokeObjectURL,
  mockSubmit,
  mockWriteImageAttachment,
} = vi.hoisted(() => ({
  mockCompressImageForAttachment: vi.fn(),
  mockCompressedBlob: { current: null as Blob | null },
  mockCreateObjectURL: vi.fn(),
  mockListProviders: vi.fn(),
  mockRevokeObjectURL: vi.fn(),
  mockSubmit: vi.fn(),
  mockWriteImageAttachment: vi.fn(),
}));

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({
    listProviders: mockListProviders,
  }),
}));

vi.mock("@/runtime", () => ({
  useLensRuntimeOptional: () => ({
    windows: {
      writeImageAttachment: mockWriteImageAttachment,
    },
    providers: { list: mockListProviders },
  }),
  useLensRuntime: () => ({
    windows: {
      getPathForFile: vi.fn(),
      writeImageAttachment: mockWriteImageAttachment,
    },
  }),
}));

vi.mock("@/stores/userActions", () => ({
  surfaceUserActionError: vi.fn(),
}));

vi.mock("@/ui/features/chat/attachments/imageCompression", () => ({
  compressImageForAttachment: mockCompressImageForAttachment,
}));

function viewModel(overrides: Partial<LensChatViewModel> = {}): LensChatViewModel {
  return {
    activeProvider: "opencode:claude-haiku-4-5",
    bootError: null,
  customAddOns: [],
    canRewind: true,
    chatId: "chat-1",
    draft: "",
    inFlight: false,
    listRewindSnapshots: async () => [],
    messages: [],
    mode: "stream",
    ready: true,
    readonly: false,
    readonlyBranchView: null,
    rows: [],
    sessionId: "session-1",
    suggestions: [],
    toolCalls: [],
    branchFromMessage: vi.fn(),
    editMessage: vi.fn(),
    inspectAuxiliary: vi.fn(),
    submit: mockSubmit,
    submitText: vi.fn(),
    undoFromMessage: vi.fn(),
    stop: vi.fn(),
    ...overrides,
  };
}

describe("LensChatInput image attachments", () => {
  afterEach(() => cleanup());

  beforeEach(() => {
    vi.clearAllMocks();
    mockListProviders.mockResolvedValue({
      groups: [
        {
          id: "opencode",
          label: "OpenCode",
          models: [
            {
              id: "opencode:claude-haiku-4-5",
              name: "Claude Haiku 4.5",
              attachment: true,
            },
          ],
        },
      ],
    });
    mockSubmit.mockResolvedValue(undefined);
    mockWriteImageAttachment.mockResolvedValue("/tmp/lens-image-attachments/copilot.jpg");
    mockCompressedBlob.current = new Blob(["compressed"], { type: "image/jpeg" });
    mockCompressImageForAttachment.mockResolvedValue({
      blob: mockCompressedBlob.current,
      bytes: mockCompressedBlob.current.size,
      compressed: true,
      height: 784,
      mimeType: "image/jpeg",
      name: "copilot.jpg",
      originalBytes: 3,
      originalHeight: 1000,
      originalMimeType: "image/png",
      originalWidth: 1000,
      width: 784,
    });
    mockCreateObjectURL.mockReturnValue("blob:lens-copilot-preview");
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: mockCreateObjectURL,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: mockRevokeObjectURL,
    });
  });

  it("attaches and submits an image through the contract submit seam", async () => {
    render(<LensChatInput viewModel={viewModel()} />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Add content" }).title).toBe(
        "Attach an image (PNG, JPEG, WebP, or GIF)",
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Add content" }));
    const file = new File(["cat"], "copilot.png", {
      type: "image/png",
    });
    fireEvent.change(screen.getByLabelText("Choose image attachment"), {
      target: {
        files: [file],
      },
    });

    expect(await screen.findByText("copilot.png")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Message Egregore"), {
      target: { value: "Describe this" },
    });
    fireEvent.submit(screen.getByRole("form", { name: "Copilot chat input" }));

    await waitFor(() => {
      expect(mockSubmit).toHaveBeenCalledWith({
        text: "Describe this",
        mode: "stream",
        attachments: [
          {
            path: "/tmp/lens-image-attachments/copilot.jpg",
            media_kind: "image",
            mime_type: "image/jpeg",
            label: "copilot.png",
          },
        ],
      });
    });
  });
});
