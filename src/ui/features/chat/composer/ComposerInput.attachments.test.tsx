// @vitest-environment jsdom
import type React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

const {
  chatState,
  mockCreateObjectURL,
  mockCompressImageForAttachment,
  mockCompressedBlob,
  mockGetPathForFile,
  mockListProviders,
  mockRevokeObjectURL,
  mockSendMessage,
  mockSurfaceUserActionError,
  mockWriteImageAttachment,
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
  mockCompressImageForAttachment: vi.fn(),
  mockCompressedBlob: { current: null as Blob | null },
  mockGetPathForFile: vi.fn(),
  mockListProviders: vi.fn(),
  mockRevokeObjectURL: vi.fn(),
  mockSendMessage: vi.fn(),
  mockSurfaceUserActionError: vi.fn(),
  mockWriteImageAttachment: vi.fn(),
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
  useLensRuntimeOptional: () => ({
    windows: {
      getPathForFile: mockGetPathForFile,
      writeImageAttachment: mockWriteImageAttachment,
    },
    providers: { list: mockListProviders },
  }),
  useLensRuntime: () => ({
    windows: {
      getPathForFile: mockGetPathForFile,
      writeImageAttachment: mockWriteImageAttachment,
    },
  }),
}));

vi.mock("@/stores/userActions", () => ({
  fireUserAction: (action: () => unknown) => action(),
  runUserAction: async (action: () => unknown, options: unknown) => {
    try {
      return await action();
    } catch (error) {
      mockSurfaceUserActionError(error, options);
      return undefined;
    }
  },
  surfaceUserActionError: mockSurfaceUserActionError,
}));

vi.mock("@/ui/features/chat/attachments/imageCompression", () => ({
  compressImageForAttachment: mockCompressImageForAttachment,
}));

import { ComposerInput } from "./ComposerInput";
import { AuxiliaryChatBar } from "./AuxiliaryChatBar";

import { ChatContractProvider } from "../chatContractContext";
import {
  buildChatContract,
  createUnavailableChatAddOns,
  type ChatContract,
  unavailableCapability,
} from "@/ui/workbench/contracts";

function testContract(preferredProviders?: readonly string[]): ChatContract {
  return buildChatContract({
    core: {
      identity: { chatId: "t", scope: "primary" },
      transcript: {
        hydrationStatus: "idle",
        projectionMode: "current_surface",
        viewport: null,
        messages: [],
        rows: [],
        toolCalls: [],
        snapshot: null,
      },
      composer: {
        mode: "stream",
        readonly: false,
        submit: mockSendMessage,
        stop() {},
      },
      lifecycle: {
        status: "ready",
        ready: chatState.ready,
        inFlight: chatState.inFlight,
        bootError: null,
        activeSessionMeta: null,
      },
    },
    addOns: {
      ...createUnavailableChatAddOns("test"),
      attachments: {
        available: true,
        kinds: ["image"],
      },
      profile: {
        available: true,
        activeModel: chatState.activeModel as never,
        activeProfile: chatState.activeProfile as never,
        apiMode: "stream",
        preferredProviders,
        refreshProfiles() {},
        setApiMode() {},
        setModel() {},
        switchProfile() {},
      },
      queue: {
        available: true,
        pendingMessages: [],
        removeQueuedMessage() {},
        sendQueuedMessages: vi.fn(),
      },
    },
  });
}

function testContractWithUnavailableAttachments(): ChatContract {
  const contract = testContract();
  return buildChatContract({
    ...contract,
    addOns: {
      ...contract.addOns,
      attachments: {
        available: false,
        reason: "This conversation cannot send image attachments.",
      },
    },
  });
}

function testContractWithoutImageAttachmentKind(): ChatContract {
  const contract = testContract();
  return buildChatContract({
    ...contract,
    addOns: {
      ...contract.addOns,
      attachments: {
        available: true,
        kinds: [],
      },
    },
  });
}

function testContractWithAvailableAttachmentsAndNoProfile(): ChatContract {
  const contract = testContract();
  return buildChatContract({
    ...contract,
    addOns: {
      ...createUnavailableChatAddOns(
        "secondary session pane has no singleton chat add-ons",
      ),
      attachments: {
        available: true,
        kinds: ["image"],
      },
    },
  });
}

function renderComposer(ui?: React.ReactElement) {
  return render(
    <ChatContractProvider contract={testContract()}>
      {ui ?? <ComposerInput />}
    </ChatContractProvider>,
  );
}

function renderComposerWithContract(contract: ChatContract) {
  return render(
    <ChatContractProvider contract={contract}>
      <ComposerInput />
    </ChatContractProvider>,
  );
}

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
    mockGetPathForFile.mockReturnValue("");
    mockWriteImageAttachment.mockReset();
    mockWriteImageAttachment
      .mockResolvedValueOnce("/tmp/lens-image-attachments/cat.jpg")
      .mockResolvedValueOnce("/tmp/lens-image-attachments/cat-thumb.jpg")
      .mockResolvedValue("/tmp/lens-image-attachments/cat-thumb.jpg");
    mockSendMessage.mockResolvedValue(undefined);
    mockCreateObjectURL.mockReturnValue("blob:lens-preview-cat");
    mockCompressedBlob.current = new Blob(["compressed-jpeg"], {
      type: "image/jpeg",
    });
    mockCompressImageForAttachment.mockResolvedValue({
      blob: mockCompressedBlob.current,
      bytes: mockCompressedBlob.current.size,
      compressed: true,
      height: 784,
      mimeType: "image/jpeg",
      name: "cat.jpg",
      originalBytes: 3,
      originalHeight: 1000,
      originalMimeType: "image/png",
      originalWidth: 1000,
      width: 784,
    });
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
    const { container } = renderComposer();

    openAddContentMenu();
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Add attachment" }),
    );
    const file = new File(["cat"], "cat.png", {
      type: "image/png",
    });
    fireEvent.change(screen.getByLabelText("Choose image attachment"), {
      target: {
        files: [file],
      },
    });

    expect(await screen.findByText("cat.png")).toBeTruthy();
    expect(mockCompressImageForAttachment).toHaveBeenCalledWith(file);
    expect(mockWriteImageAttachment).toHaveBeenNthCalledWith(1, {
      bytes: await mockCompressedBlob.current!.arrayBuffer(),
      mimeType: "image/jpeg",
      name: "cat.jpg",
    });
    expect(mockWriteImageAttachment).toHaveBeenNthCalledWith(2, {
      bytes: await mockCompressedBlob.current!.arrayBuffer(),
      mimeType: "image/jpeg",
      name: "cat.jpg",
    });
    expect(mockCreateObjectURL).toHaveBeenCalledWith(
      mockCompressedBlob.current,
    );
    expect(
      container
        .querySelector<HTMLImageElement>(".lens-composer-attachment-thumb")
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
            path: "/tmp/lens-image-attachments/cat.jpg",
            copied_path: "/tmp/lens-image-attachments/cat.jpg",
            thumb_path: "/tmp/lens-image-attachments/cat-thumb.jpg",
            media_kind: "image",
            mime_type: "image/jpeg",
            label: "cat.png",
          },
        ],
      });
    });
  });

  it("links a durable original file path and stores a Lens thumbnail copy", async () => {
    mockGetPathForFile.mockReturnValue("/tmp/cat.png");
    renderComposer();

    openAddContentMenu();
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Add attachment" }),
    );
    const file = new File(["cat"], "cat.png", {
      type: "image/png",
    });
    fireEvent.change(screen.getByLabelText("Choose image attachment"), {
      target: {
        files: [file],
      },
    });

    expect(await screen.findByText("cat.png")).toBeTruthy();
    expect(mockGetPathForFile).toHaveBeenCalledWith(file);
    expect(mockWriteImageAttachment).toHaveBeenCalledWith({
      bytes: await mockCompressedBlob.current!.arrayBuffer(),
      mimeType: "image/jpeg",
      name: "cat.jpg",
    });

    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(mockSendMessage).toHaveBeenCalledWith({
        text: "",
        attachments: [
          {
            path: "/tmp/cat.png",
            original_path: "/tmp/cat.png",
            thumb_path: "/tmp/lens-image-attachments/cat.jpg",
            media_kind: "image",
            mime_type: "image/jpeg",
            label: "cat.png",
          },
        ],
      });
    });
  });

  it("keeps draft text and image attachments when send rejects", async () => {
    mockSendMessage.mockRejectedValueOnce(new Error("network down"));
    renderComposer();

    openAddContentMenu();
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Add attachment" }),
    );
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
    const textarea = screen.getByPlaceholderText(
      "Message Lens…",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, {
      target: { value: "Describe this image" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(mockSendMessage).toHaveBeenCalled();
    });
    expect(textarea.value).toBe("Describe this image");
    expect(screen.getByText("cat.png")).toBeTruthy();
    expect(mockRevokeObjectURL).not.toHaveBeenCalledWith(
      "blob:lens-preview-cat",
    );
    expect(mockSurfaceUserActionError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        action: "message.send",
        area: "composer",
        message: "Could not send message.",
      }),
    );
  });

  it("attaches pasted images through the shared image path", async () => {
    mockGetPathForFile.mockReturnValue("");
    renderComposer();

    const file = new File(["paste"], "pasted.png", {
      type: "image/png",
    });
    const textarea = screen.getByPlaceholderText("Message Lens…");
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Add content" }).title).toBe(
        "Attach an image (PNG, JPEG, WebP, or GIF)",
      );
    });

    fireEvent.paste(textarea, {
      clipboardData: {
        files: [file],
      },
    });

    expect(await screen.findByText("pasted.png")).toBeTruthy();
    expect(mockCompressImageForAttachment).toHaveBeenCalledWith(file);

    fireEvent.change(textarea, {
      target: { value: "Describe pasted image" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(mockSendMessage).toHaveBeenCalledWith({
        text: "Describe pasted image",
        attachments: [
          {
            path: "/tmp/lens-image-attachments/cat.jpg",
            copied_path: "/tmp/lens-image-attachments/cat.jpg",
            thumb_path: "/tmp/lens-image-attachments/cat-thumb.jpg",
            media_kind: "image",
            mime_type: "image/jpeg",
            label: "pasted.png",
          },
        ],
      });
    });
  });

  it("attaches dropped images through the shared image path", async () => {
    renderComposer();

    const file = new File(["drop"], "dropped.png", {
      type: "image/png",
    });
    const textarea = screen.getByPlaceholderText("Message Lens…");
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Add content" }).title).toBe(
        "Attach an image (PNG, JPEG, WebP, or GIF)",
      );
    });

    fireEvent.drop(textarea, {
      dataTransfer: {
        files: [file],
      },
    });

    expect(await screen.findByText("dropped.png")).toBeTruthy();
    expect(mockCompressImageForAttachment).toHaveBeenCalledWith(file);
  });

  it("does not accept image attachments when the surface cannot submit them", async () => {
    renderComposerWithContract(testContractWithUnavailableAttachments());

    await waitFor(() => {
      expect(mockListProviders).toHaveBeenCalled();
    });

    openAddContentMenu();
    expect(
      await screen.findByText(
        "This conversation cannot send image attachments.",
      ),
    ).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Choose image attachment"), {
      target: {
        files: [
          new File(["cat"], "cat.png", {
            type: "image/png",
          }),
        ],
      },
    });

    expect(mockWriteImageAttachment).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Attached images")).toBeNull();
  });

  it("does not present image attachments as available when the surface omits the image kind", async () => {
    renderComposerWithContract(testContractWithoutImageAttachmentKind());

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Add content" }).title).toBe(
        "This conversation cannot send image attachments.",
      );
    });

    openAddContentMenu();
    expect(
      await screen.findByText(
        "This conversation cannot send image attachments.",
      ),
    ).toBeTruthy();

    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Add attachment" }),
    );
    expect(mockSurfaceUserActionError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        action: "attachment.unsupported",
        area: "composer",
        message: "This conversation cannot send image attachments.",
      }),
    );

    fireEvent.change(screen.getByLabelText("Choose image attachment"), {
      target: {
        files: [
          new File(["cat"], "cat.png", {
            type: "image/png",
          }),
        ],
      },
    });

    expect(mockWriteImageAttachment).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Attached images")).toBeNull();
  });

  it("keeps image attachments available when the surface supports images without a model profile", async () => {
    renderComposerWithContract(
      testContractWithAvailableAttachmentsAndNoProfile(),
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Add content" }).title).toBe(
        "Attach an image (PNG, JPEG, WebP, or GIF)",
      );
    });

    openAddContentMenu();
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Add attachment" }),
    );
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

    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(mockSendMessage).toHaveBeenCalledWith({
        text: "",
        attachments: [
          {
            path: "/tmp/lens-image-attachments/cat.jpg",
            copied_path: "/tmp/lens-image-attachments/cat.jpg",
            thumb_path: "/tmp/lens-image-attachments/cat-thumb.jpg",
            media_kind: "image",
            mime_type: "image/jpeg",
            label: "cat.png",
          },
        ],
      });
    });
  });

  it("does not accept pasted image attachments when the surface cannot submit them", async () => {
    renderComposerWithContract(testContractWithUnavailableAttachments());

    const file = new File(["paste"], "pasted.png", {
      type: "image/png",
    });
    const textarea = screen.getByPlaceholderText("Message Lens…");

    fireEvent.paste(textarea, {
      clipboardData: {
        files: [file],
      },
    });

    expect(mockWriteImageAttachment).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Attached images")).toBeNull();
    expect(
      screen.getByText("This conversation cannot send image attachments."),
    ).toBeTruthy();
  });

  it("does not accept dropped image attachments when the surface cannot submit them", async () => {
    renderComposerWithContract(testContractWithUnavailableAttachments());

    const file = new File(["drop"], "dropped.png", {
      type: "image/png",
    });
    const textarea = screen.getByPlaceholderText("Message Lens…");

    fireEvent.drop(textarea, {
      dataTransfer: {
        files: [file],
      },
    });

    expect(mockWriteImageAttachment).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Attached images")).toBeNull();
    expect(
      screen.getByText("This conversation cannot send image attachments."),
    ).toBeTruthy();
  });

  it("passes image attachments through the custom onSubmit path", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    renderComposer(<ComposerInput onSubmit={onSubmit} />);

    openAddContentMenu();
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Add attachment" }),
    );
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

    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith("", [
        {
          path: "/tmp/lens-image-attachments/cat.jpg",
          copied_path: "/tmp/lens-image-attachments/cat.jpg",
          thumb_path: "/tmp/lens-image-attachments/cat-thumb.jpg",
          media_kind: "image",
          mime_type: "image/jpeg",
          label: "cat.png",
        },
      ]);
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

    renderComposer();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Add content" }).title).toBe(
        "This model can't read images",
      );
    });
    openAddContentMenu();
    const item = await screen.findByRole("menuitem", {
      name: "Add attachment",
    });

    expect(item.getAttribute("data-disabled")).toBe(null);
    expect(item.textContent).toContain("This model can't read images");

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

  it("seats preferred live provider groups first in the shared model picker", async () => {
    mockListProviders.mockResolvedValue({
      groups: [
        {
          provider: "openrouter",
          available: true,
          models: Array.from({ length: 60 }, (_, index) => ({
            id: `openrouter:model-${index}`,
            label: `Model ${index}`,
            model: `model-${index}`,
          })),
        },
        {
          provider: "claude-code",
          available: true,
          models: [
            {
              id: "claude-code:claude-sonnet-5",
              label: "Claude Sonnet 5",
              model: "claude-sonnet-5",
            },
          ],
        },
        {
          provider: "codex",
          available: true,
          models: [
            {
              id: "codex:gpt-5.5",
              label: "GPT-5.5",
              model: "gpt-5.5",
            },
          ],
        },
      ],
    });
    renderComposerWithContract(testContract(["codex", "claude-code"]));

    const trigger = screen.getByTitle(
      "Running opencode-go:qwen3.6-plus. Click to switch model.",
    );
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);

    expect(await screen.findByText("GPT-5.5")).toBeTruthy();
    expect(screen.getByText("Claude Sonnet 5")).toBeTruthy();
    expect(
      Array.from(
        document.querySelectorAll(".lens-composer-model-group-label"),
      ).map((label) => label.textContent?.trim()),
    ).toEqual(["codex", "claude-code", "openrouter"]);
  });

  it("rejects SVG attachments with a plain-English toast and inline error", async () => {
    renderComposer();

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Add content" }).title,
      ).toContain("Attach an image");
    });
    openAddContentMenu();
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Add attachment" }),
    );
    expect(
      screen.getByLabelText("Choose image attachment").getAttribute("accept"),
    ).toBe(
      "image/png,image/jpeg,image/webp,image/gif,.png,.jpg,.jpeg,.webp,.gif",
    );
    fireEvent.change(screen.getByLabelText("Choose image attachment"), {
      target: {
        files: [
          new File(["<svg />"], "claudecode-color.svg", {
            type: "image/svg+xml",
          }),
        ],
      },
    });

    expect(mockSurfaceUserActionError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        action: "attachment.unsupported-format",
        area: "composer",
        message:
          "SVG images can't be read by AI models. Attach a PNG or JPEG screenshot instead.",
      }),
    );
    expect(
      screen.getByText(
        "SVG images can't be read by AI models. Attach a PNG or JPEG screenshot instead.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("claudecode-color.svg")).toBe(null);
    expect(mockCreateObjectURL).not.toHaveBeenCalled();
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it("rejects provider-unsupported raster formats before send", async () => {
    renderComposer();

    openAddContentMenu();
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Add attachment" }),
    );
    fireEvent.change(screen.getByLabelText("Choose image attachment"), {
      target: {
        files: [
          new File(["bmp"], "scan.bmp", {
            type: "image/bmp",
          }),
        ],
      },
    });

    expect(mockSurfaceUserActionError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        action: "attachment.unsupported-format",
        area: "composer",
        message:
          "This image format can't be read by AI models. Attach a PNG or JPEG screenshot instead.",
      }),
    );
    expect(
      screen.getByText(
        "This image format can't be read by AI models. Attach a PNG or JPEG screenshot instead.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("scan.bmp")).toBe(null);
    expect(mockCreateObjectURL).not.toHaveBeenCalled();
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it("marks mention session and command shortcuts as coming soon instead of fake actions", async () => {
    renderComposer();

    const textarea = screen.getByPlaceholderText(
      "Message Lens…",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "hello" } });

    openAddContentMenu();
    const mention = await screen.findByRole("menuitem", {
      name: /Insert @ mention/,
    });
    const session = await screen.findByRole("menuitem", {
      name: /Insert # session/,
    });
    const command = await screen.findByRole("menuitem", {
      name: /Insert \/ command/,
    });

    for (const item of [mention, session, command]) {
      expect(item.getAttribute("data-disabled")).toBe("");
      expect(item.textContent).toContain("Coming soon");
      fireEvent.click(item);
    }
    expect(textarea.value).toBe("hello");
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

    renderComposer();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Add content" }).title).toBe(
        "Attach an image (PNG, JPEG, WebP, or GIF)",
      );
    });
    expect(screen.getByText("claude-haiku-4-5")).toBeTruthy();

    openAddContentMenu();
    const item = await screen.findByRole("menuitem", {
      name: "Add attachment",
    });

    expect(item.getAttribute("data-disabled")).toBe(null);
    expect(item.textContent).toContain("PNG, JPEG, WebP, or GIF");
  });

  it("toasts and discards queued images when the active model stops supporting images before send", async () => {
    const { rerender } = renderComposer();

    openAddContentMenu();
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Add attachment" }),
    );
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
    rerender(
      <ChatContractProvider contract={testContract()}>
        <ComposerInput />
      </ChatContractProvider>,
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Add content" }).title).toBe(
        "This model can't read images",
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

describe("ComposerInput steer fork (core generic, Earl 2026-07-11)", () => {
  function contractWithSteer(
    steer: (input: unknown) => void,
    options: {
      auxiliaryBar?: boolean;
      redirectMode?: "native_steer" | "interrupt_and_send" | "none";
    } = {},
  ): ChatContract {
    const contract = testContract();
    return buildChatContract({
      ...contract,
      core: {
        ...contract.core,
        composer: {
          ...contract.core.composer,
          steer,
          ...(options.redirectMode
            ? { redirectMode: options.redirectMode }
            : {}),
        },
      },
      ...(options.auxiliaryBar
        ? {
            addOns: {
              ...contract.addOns,
              queue: unavailableCapability("Nexus-style test surface"),
            },
          }
        : {}),
    });
  }

  function renderComposerWithAuxiliaryBar(contract: ChatContract) {
    return render(
      <ChatContractProvider contract={contract}>
        <AuxiliaryChatBar>
          <ComposerInput />
        </AuxiliaryChatBar>
      </ChatContractProvider>,
    );
  }

  function withChatId(contract: ChatContract, chatId: string): ChatContract {
    return buildChatContract({
      ...contract,
      core: {
        ...contract.core,
        identity: { ...contract.core.identity, chatId },
      },
    });
  }

  beforeEach(() => {
    chatState.inFlight = true;
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
    chatState.inFlight = false;
    cleanup();
  });

  it("keeps Stop for an empty busy composer and stages before choosing Steer", () => {
    const steer = vi.fn();
    renderComposerWithContract(contractWithSteer(steer));

    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Steer" })).toBeNull();

    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "look at X instead" },
    });
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(
      screen.queryByRole("group", { name: "Staged message delivery" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(steer).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Steer staged message" }),
    );

    expect(steer).toHaveBeenCalledWith({ text: "look at X instead" });
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it("never reveals Queue/Steer while typing and routes only after submit", () => {
    vi.useFakeTimers();
    const steer = vi.fn();
    renderComposerWithAuxiliaryBar(
      contractWithSteer(steer, { auxiliaryBar: true }),
    );

    expect(
      screen.queryByRole("group", { name: "Staged message delivery" }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "look at X instead" },
    });

    act(() => vi.advanceTimersByTime(5_000));
    expect(
      screen.queryByRole("group", { name: "Staged message delivery" }),
    ).toBeNull();
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(steer).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const group = screen.getByRole("group", {
      name: "Staged message delivery",
    });
    const queueOption = screen.getByRole("button", {
      name: "Queue staged message",
    });
    const steerOption = screen.getByRole("button", {
      name: "Steer staged message",
    });
    expect(group).toBeTruthy();
    expect(steerOption).toBeTruthy();

    fireEvent.click(queueOption);

    expect(mockSendMessage).toHaveBeenCalledWith({ text: "look at X instead" });
    expect(steer).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveProperty("value", "");
  });

  it("removes Queue/Steer when a TUI draft handoff clears", async () => {
    renderComposerWithAuxiliaryBar(
      contractWithSteer(vi.fn(), { auxiliaryBar: true }),
    );

    fireEvent(
      window,
      new CustomEvent("lens:composer-set-draft", {
        detail: { text: "draft handed off from the TUI" },
      }),
    );
    expect(
      screen.queryByRole("group", { name: "Staged message delivery" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(
      screen.getByRole("group", { name: "Staged message delivery" }),
    ).toBeTruthy();

    fireEvent(
      window,
      new CustomEvent("lens:composer-set-draft", {
        detail: { text: "" },
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("group", { name: "Staged message delivery" }),
      ).toBeNull(),
    );
  });

  it("uses Ctrl/Cmd+Shift+Enter for an explicit queue action", () => {
    const steer = vi.fn();
    renderComposerWithContract(contractWithSteer(steer));
    const textbox = screen.getByRole("textbox");

    fireEvent.change(textbox, { target: { value: "redirect now" } });
    fireEvent.keyDown(textbox, {
      key: "Enter",
      ctrlKey: true,
      shiftKey: true,
    });

    expect(mockSendMessage).toHaveBeenCalledWith({ text: "redirect now" });
    expect(steer).not.toHaveBeenCalled();
  });

  it("discards a staged delivery choice when the chat identity changes", async () => {
    const steer = vi.fn();
    const first = withChatId(
      contractWithSteer(steer, { auxiliaryBar: true }),
      "chat-one",
    );
    const view = renderComposerWithAuxiliaryBar(first);

    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "keep this draft across lanes" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(
      screen.getByRole("group", { name: "Staged message delivery" }),
    ).toBeTruthy();

    const second = withChatId(
      contractWithSteer(steer, { auxiliaryBar: true }),
      "chat-two",
    );
    view.rerender(
      <ChatContractProvider contract={second}>
        <AuxiliaryChatBar>
          <ComposerInput />
        </AuxiliaryChatBar>
      </ChatContractProvider>,
    );

    await waitFor(() => {
      expect(
        screen.queryByRole("group", { name: "Staged message delivery" }),
      ).toBeNull();
    });
    expect(steer).not.toHaveBeenCalled();
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it("clears an accepted draft immediately and restores it on rejection", async () => {
    let rejectSteer!: (error: Error) => void;
    const steer = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSteer = reject;
        }),
    );
    renderComposerWithAuxiliaryBar(
      contractWithSteer(steer, { auxiliaryBar: true }),
    );
    const textbox = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(textbox, { target: { value: "redirect now" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Steer staged message" }),
    );

    expect(steer).toHaveBeenCalledTimes(1);
    expect(textbox.value).toBe("");
    expect(
      screen.queryByRole("group", { name: "Staged message delivery" }),
    ).toBeNull();

    rejectSteer(new Error("turn changed"));
    await waitFor(() => {
      expect(mockSurfaceUserActionError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          action: "message.steer",
          message: "Could not steer the running turn.",
        }),
      );
    });
    expect(textbox.value).toBe("redirect now");
  });

  it("labels an interrupt-and-send adapter honestly", async () => {
    const steer = vi.fn();
    renderComposerWithAuxiliaryBar(
      contractWithSteer(steer, {
        auxiliaryBar: true,
        redirectMode: "interrupt_and_send",
      }),
    );

    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "send this after interruption" },
    });
    expect(
      screen.queryByRole("group", { name: "Staged message delivery" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(
      await screen.findByRole("button", { name: "Interrupt & send staged message" }),
    ).toBeTruthy();
    expect(
      screen.getByText(/Queue after turn · interrupt and send/),
    ).toBeTruthy();
  });

  it("renders and controls a daemon-owned queue without opening the native session queue", async () => {
    const cancelQueuedMessage = vi.fn();
    const editQueuedMessage = vi.fn();
    const redirectQueuedMessage = vi.fn();
    const reorderQueuedMessages = vi.fn();
    const base = contractWithSteer(vi.fn(), {
      auxiliaryBar: true,
      redirectMode: "interrupt_and_send",
    });
    const contract = buildChatContract({
      ...base,
      addOns: {
        ...base.addOns,
        queue: {
          available: true,
          authority: "runtime",
          redirectMode: "interrupt_and_send",
          revision: 7,
          pendingMessages: [
            {
              id: "cmd-1",
              commandId: "cmd-1",
              clientMessageId: "client-1",
              sessionId: "session-1",
              content: "first durable command",
              timestamp: 1,
              state: "queued",
              revision: 7,
            },
            {
              id: "cmd-claimed",
              commandId: "cmd-claimed",
              content: "runtime-owned command",
              timestamp: 2,
              state: "claimed",
              revision: 4,
            },
            {
              id: "cmd-2",
              commandId: "cmd-2",
              content: "second durable command",
              timestamp: 3,
              state: "queued",
              revision: 7,
            },
            {
              id: "cmd-started",
              commandId: "cmd-started",
              content: "handed to the harness",
              timestamp: 4,
              state: "started",
              revision: 8,
            },
          ],
          removeQueuedMessage: vi.fn(),
          sendQueuedMessages: vi.fn(),
          cancelQueuedMessage,
          editQueuedMessage,
          redirectQueuedMessage,
          reorderQueuedMessages,
        },
      },
    });
    renderComposerWithAuxiliaryBar(contract);

    expect(screen.getByTestId("durable-command-queue")).toBeTruthy();
    const claimedRow = screen
      .getByText("runtime-owned command")
      .closest(".lens-composer-queue-row");
    expect(
      claimedRow
        ?.querySelector(".lens-composer-queue-state")
        ?.getAttribute("aria-label"),
    ).toBe("Queue state: Queued");
    expect(claimedRow?.textContent).not.toMatch(/\bclaimed\b/iu);
    expect(screen.queryByLabelText("Queue state: claimed")).toBeNull();
    const startedRow = screen
      .getByText("handed to the harness")
      .closest(".lens-composer-queue-row");
    expect(
      startedRow
        ?.querySelector(".lens-composer-queue-state")
        ?.getAttribute("aria-label"),
    ).toBe("Queue state: Sent");
    fireEvent.click(
      screen.getAllByRole("button", { name: "Interrupt & send" })[0]!,
    );
    expect(redirectQueuedMessage).toHaveBeenCalledWith("cmd-1", 7);

    await waitFor(() =>
      expect(
        (
          screen.getAllByRole("button", {
            name: "Edit queued message",
          })[0] as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );

    fireEvent.click(
      screen.getAllByRole("button", { name: "Edit queued message" })[0]!,
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "Edit queued message" }),
      {
        target: { value: "edited durable command" },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(editQueuedMessage).toHaveBeenCalledWith(
      "cmd-1",
      "edited durable command",
      7,
    );

    await waitFor(() =>
      expect(
        (
          screen.getAllByRole("button", {
            name: "Move queued message down",
          })[0] as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );

    fireEvent.click(
      screen.getAllByRole("button", { name: "Move queued message down" })[0]!,
    );
    expect(reorderQueuedMessages).toHaveBeenCalledWith(["cmd-2", "cmd-1"], 7);
    await waitFor(() =>
      expect(
        (
          screen.getAllByRole("button", {
            name: "Cancel queued message",
          })[0] as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    fireEvent.click(
      screen.getAllByRole("button", { name: "Cancel queued message" })[0]!,
    );
    expect(cancelQueuedMessage).toHaveBeenCalledWith("cmd-1", 7);
  });

  it("submits one redirect per row and makes an accepted redirect read-only", async () => {
    let finishRedirect!: () => void;
    const redirectQueuedMessage = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishRedirect = resolve;
        }),
    );
    const base = contractWithSteer(vi.fn(), {
      auxiliaryBar: true,
      redirectMode: "native_steer",
    });
    const queueContract = (mode?: "queue" | "redirect") =>
      buildChatContract({
        ...base,
        addOns: {
          ...base.addOns,
          queue: {
            available: true,
            authority: "runtime",
            redirectMode: "native_steer",
            pendingMessages: [
              {
                id: "cmd-redirect",
                commandId: "cmd-redirect",
                content: "redirect exactly once",
                timestamp: 1,
                state: "queued",
                ...(mode ? { mode } : {}),
                revision: mode === "redirect" ? 2 : 1,
              },
            ],
            cancelQueuedMessage: vi.fn(),
            editQueuedMessage: vi.fn(),
            redirectQueuedMessage,
          },
        },
      });
    const view = renderComposerWithAuxiliaryBar(queueContract());

    const redirect = screen.getByRole("button", { name: "Steer now" });
    fireEvent.click(redirect);
    fireEvent.click(redirect);
    expect(redirectQueuedMessage).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Queue state: Steering")).toBeTruthy();
    finishRedirect();
    await waitFor(() =>
      expect((redirect as HTMLButtonElement).disabled).toBe(false),
    );

    view.rerender(
      <ChatContractProvider contract={queueContract("redirect")}>
        <AuxiliaryChatBar>
          <ComposerInput />
        </AuxiliaryChatBar>
      </ChatContractProvider>,
    );

    expect(screen.getByLabelText("Queue state: Steering")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Steer now" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Edit queued message" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Cancel queued message" }),
    ).toBeNull();
  });

  it("never offers the fork when the backend does not declare Steer", () => {
    renderComposer();
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "anything" },
    });
    expect(screen.queryByRole("button", { name: "Steer" })).toBeNull();
    expect(screen.getByRole("button", { name: "Queue message" })).toBeTruthy();
  });
});
