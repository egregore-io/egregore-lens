// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const {
  chatState,
  mockCreateObjectURL,
  mockGetPathForFile,
  mockListProviders,
  mockRevokeObjectURL,
  mockSendMessage,
  mockSurfaceUserActionError,
} = vi.hoisted(() => ({
  chatState: {
    activeModel: {
      provider: "opencode-go:qwen3.6-plus",
      reasoningEffort: "auto",
    },
    activeProfile: {
      bundle: {
        provider: "opencode-go:qwen3.6-plus",
      },
    },
    inFlight: false,
    ready: true,
  },
  mockCreateObjectURL: vi.fn(),
  mockGetPathForFile: vi.fn(),
  mockListProviders: vi.fn(),
  mockRevokeObjectURL: vi.fn(),
  mockSendMessage: vi.fn(),
  mockSurfaceUserActionError: vi.fn(),
}));

vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => ({
    activeModel: chatState.activeModel,
    activeProfile: chatState.activeProfile,
    inFlight: chatState.inFlight,
    ready: chatState.ready,
    sendMessage: mockSendMessage,
    sendQueuedMessages: vi.fn(),
    stop: vi.fn(),
  }),
}));

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({
    listProviders: mockListProviders,
  }),
}));

vi.mock("@/runtime", () => ({
  useLensRuntime: () => ({
    windows: {
      getPathForFile: mockGetPathForFile,
    },
  }),
}));

vi.mock("@/stores/userActions", () => ({
  surfaceUserActionError: mockSurfaceUserActionError,
}));

import { ComposerInput } from "./ComposerInput";

describe("ComposerInput image attachments", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    chatState.activeModel = {
      provider: "opencode-go:qwen3.6-plus",
      reasoningEffort: "auto",
    };
    chatState.activeProfile = {
      bundle: {
        provider: "opencode-go:qwen3.6-plus",
      },
    };
    mockListProviders.mockResolvedValue({
      groups: [
        {
          id: "opencode-go",
          label: "OpenCode",
          models: [
            {
              id: "opencode-go:qwen3.6-plus",
              name: "Qwen 3.6 Plus",
              attachment: true,
            },
          ],
        },
      ],
    });
    mockGetPathForFile.mockReturnValue("/tmp/cat.png");
    mockSendMessage.mockResolvedValue(undefined);
    mockCreateObjectURL.mockReturnValue("blob:lens-preview-cat");
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: mockCreateObjectURL,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: mockRevokeObjectURL,
    });
  });

  it("selects an image, shows a preview chip, and sends it as an attachment", async () => {
    const { container } = render(<ComposerInput />);

    openAddContentMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add attachment" }));
    const file = new File(["cat"], "cat.png", {
      type: "image/png",
    });
    fireEvent.change(screen.getByLabelText("Choose image attachment"), {
      target: {
        files: [file],
      },
    });

    expect(await screen.findByText("cat.png")).toBeTruthy();
    expect(mockCreateObjectURL).toHaveBeenCalledWith(file);
    expect(
      container.querySelector<HTMLImageElement>(".lens-composer-attachment-thumb")
        ?.getAttribute("src"),
    ).toBe("blob:lens-preview-cat");

    fireEvent.change(screen.getByPlaceholderText("Message Lens…"), {
      target: { value: "Describe this image" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(mockSendMessage).toHaveBeenCalledWith({
        text: "Describe this image",
        attachments: [
          {
            path: "/tmp/cat.png",
            media_kind: "image",
            mime_type: "image/png",
            label: "cat.png",
          },
        ],
      });
    });
  });

  it("toasts and discards selected images for non-multimodal models", async () => {
    mockListProviders.mockResolvedValue({
      groups: [
        {
          id: "text",
          label: "Text",
          models: [
            {
              id: "opencode-go:qwen3.6-plus",
              name: "Text only",
              attachment: false,
            },
          ],
        },
      ],
    });

    render(<ComposerInput />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Add content" }).title).toBe(
        "Add content",
      );
    });
    openAddContentMenu();
    const item = await screen.findByRole("menuitem", { name: "Add attachment" });

    expect(item.getAttribute("data-disabled")).toBe(null);
    expect(item.textContent).toContain("This model doesn't support images");

    fireEvent.click(item);
    fireEvent.change(screen.getByLabelText("Choose image attachment"), {
      target: {
        files: [
          new File(["cat"], "cat.png", {
            type: "image/png",
          }),
        ],
      },
    });

    expect(mockSurfaceUserActionError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        action: "attachment.unsupported",
        area: "composer",
        message: "This model doesn't support images",
      }),
    );
    expect(screen.queryByText("cat.png")).toBe(null);
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it("uses the effective active model for attachment capability when the profile snapshot is stale", async () => {
    chatState.activeProfile = {
      bundle: {
        provider: "text-only:old-model",
      },
    };
    chatState.activeModel = {
      provider: "opencode:claude-haiku-4-5",
      reasoningEffort: "auto",
    };
    mockListProviders.mockResolvedValue({
      groups: [
        {
          id: "text-only",
          label: "Text",
          models: [
            {
              id: "text-only:old-model",
              name: "Old text model",
              attachment: false,
            },
          ],
        },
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

    render(<ComposerInput />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Add content" }).title).toBe(
        "Add content",
      );
    });
    expect(screen.getByText("claude-haiku-4-5")).toBeTruthy();

    openAddContentMenu();
    const item = await screen.findByRole("menuitem", { name: "Add attachment" });

    expect(item.getAttribute("data-disabled")).toBe(null);
    expect(item.textContent).toContain("Image files");
  });

  it("toasts and discards queued images when the active model stops supporting images before send", async () => {
    const { rerender } = render(<ComposerInput />);

    openAddContentMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add attachment" }));
    fireEvent.change(screen.getByLabelText("Choose image attachment"), {
      target: {
        files: [
          new File(["cat"], "cat.png", {
            type: "image/png",
          }),
        ],
      },
    });

    expect(await screen.findByText("cat.png")).toBeTruthy();

    chatState.activeModel = {
      provider: "text-only:old-model",
      reasoningEffort: "auto",
    };
    mockListProviders.mockResolvedValue({
      groups: [
        {
          id: "text-only",
          label: "Text",
          models: [
            {
              id: "text-only:old-model",
              name: "Old text model",
              attachment: false,
            },
          ],
        },
      ],
    });
    rerender(<ComposerInput />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Add content" }).title).toBe(
        "Add content",
      );
    });

    fireEvent.change(screen.getByPlaceholderText("Message Lens…"), {
      target: { value: "Describe this image" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(mockSurfaceUserActionError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        action: "attachment.unsupported",
        area: "composer",
        message: "This model doesn't support images",
      }),
    );
    expect(screen.queryByText("cat.png")).toBe(null);
    expect(mockSendMessage).not.toHaveBeenCalled();
  });
});

function openAddContentMenu() {
  const button = screen.getByRole("button", { name: "Add content" });
  fireEvent.pointerDown(button, { button: 0, ctrlKey: false });
  fireEvent.click(button);
}
