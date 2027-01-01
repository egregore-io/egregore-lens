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
  within,
} from "@testing-library/react";

const {
  chatState,
  mockCreateObjectURL,
  mockCompressImageForAttachment,
  mockCompressedBlob,
  mockGetPathForFile,
  mockListProviders,
  mockPickerListProviders,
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
  mockPickerListProviders: vi.fn(),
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
    pendingMessages: [],
    toolCalls: [],
    sendMessage: mockSendMessage,
    sendQueuedMessages: vi.fn(),
    stop: vi.fn(),
  }),
}));

vi.mock("@/stores/ai/scaffolds", () => ({ useScaffoldPort: () => ({ getScaffold: () => undefined }) }));
vi.mock("@/stores/controlRequests/controlRequests", () => ({ useControlRequests: () => [], respondToControlRequest: vi.fn() }));
vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({
    listProviders: mockPickerListProviders,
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

import { ComposerInBar as ComposerInput, describeDesigns, showWaiting } from "@/testing/composerDesigns";
import { MentionsContext } from "@/ui/features/mentions";
import { ComposerDraft } from "./ComposerDraft";
import { AuxiliaryChatBar, DurableQueueRows } from "./AuxiliaryChatBar";

import { withChatQuotes, type ChatQuotePayload } from "../quotes/useChatQuotes";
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

describeDesigns("ComposerInput image attachments", (design) => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    chatState.inFlight = false;
    chatState.ready = true;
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
          provider: "opencode-go",
          available: true,
          models: [
            {
              id: "opencode-go:qwen3.6-plus",
              label: "Qwen 3.6 Plus",
              model: "qwen3.6-plus",
              attachment: true,
            },
          ],
        },
      ],
    });
    mockPickerListProviders.mockResolvedValue({
      groups: [
        {
          provider: "opencode-go",
          available: true,
          models: [
            {
              id: "opencode-go:qwen3.6-plus",
              label: "Qwen 3.6 Plus",
              model: "qwen3.6-plus",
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
      await screen.findByRole("menuitem", { name: design === "framed" ? /^Add a(n image| file)/ : "Add attachment" }),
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
      await screen.findByRole("menuitem", { name: design === "framed" ? /^Add a(n image| file)/ : "Add attachment" }),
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
      await screen.findByRole("menuitem", { name: design === "framed" ? /^Add a(n image| file)/ : "Add attachment" }),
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

  it("sends a pasted picture once and keeps a later quoted reply text-only on a mixed paste", async () => {
    const payload: ChatQuotePayload = { quoteOwner: "t", quotes: [], itemOwner: null, items: [] };
    renderComposerWithContract(withChatQuotes(testContract(), () => payload, () => {}));
    const field = screen.getByPlaceholderText("Message Lens…");
    const image = new File(["picture"], "image.png", { type: "image/png" });
    const paste = (text: string) => fireEvent.paste(field, {
      clipboardData: {
        types: text ? ["text/plain", "Files"] : ["Files"],
        files: [image],
        getData: (format: string) => format === "text/plain" ? text : "",
      },
    });
    const send = async (value: string) => {
      fireEvent.change(field, { target: { value } });
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send" })); });
    };

    expect(paste("")).toBe(false);
    await screen.findByText("image.png");
    await send("see picture");
    expect(mockSendMessage.mock.calls[0][0].attachments).toHaveLength(1);
    await send("another question");
    expect(mockSendMessage.mock.calls[1][0].attachments).toBeUndefined();

    payload.quotes = [{
      id: "selection", rowId: "answer", text: "quoted answer", author: "worker",
      authorKind: "agent", timestamp: null, messageId: null, where: null,
    }];
    // jsdom reports whether default paste was allowed, but does not insert the text.
    expect(paste("follow up")).toBe(true);
    await send("follow up");
    const reply = mockSendMessage.mock.calls[2][0];
    expect(reply.text).toContain("quoted answer");
    expect(reply.text).toContain("follow up");
    expect(reply.attachments).toBeUndefined();
    expect(mockWriteImageAttachment).toHaveBeenCalledTimes(2); // original and thumbnail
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
      await screen.findByRole("menuitem", { name: design === "framed" ? /^Add a(n image| file)/ : "Add attachment" }),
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
      await screen.findByRole("menuitem", { name: design === "framed" ? /^Add a(n image| file)/ : "Add attachment" }),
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

  it.each([false, true])(
    "preserves next-draft images after acceptance (submitted image=%s)",
    async (submittedImage) => {
      let accept!: () => void;
      mockSendMessage.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            accept = resolve;
          }),
      );
      mockCreateObjectURL
        .mockReturnValueOnce("blob:submitted-image")
        .mockReturnValue("blob:next-image");
      renderComposer();
      const textbox = screen.getByRole("textbox");
      const fileInput = screen.getByLabelText("Choose image attachment");
      if (submittedImage) {
        fireEvent.change(fileInput, {
          target: {
            files: [
              new File(["first"], "submitted.png", { type: "image/png" }),
            ],
          },
        });
        await waitFor(() =>
          expect(
            screen.getByRole("button", { name: "Remove submitted.png" }),
          ).toBeTruthy(),
        );
      }
      fireEvent.change(textbox, { target: { value: "first prompt" } });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      fireEvent.change(textbox, { target: { value: "next draft" } });
      fireEvent.change(fileInput, {
        target: {
          files: [new File(["next"], "next.png", { type: "image/png" })],
        },
      });
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "Remove next.png" }),
        ).toBeTruthy(),
      );
      await act(async () => accept());
      expect(textbox).toHaveProperty("value", "next draft");
      expect(
        screen.getByRole("button", { name: "Remove next.png" }),
      ).toBeTruthy();
      expect(
        screen.queryByRole("button", { name: "Remove submitted.png" }),
      ).toBeNull();
      expect(mockSendMessage).toHaveBeenCalledOnce();
      if (submittedImage) {
        expect(mockSendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            attachments: [expect.objectContaining({ label: "submitted.png" })],
          }),
        );
        expect(mockRevokeObjectURL).toHaveBeenCalledExactlyOnceWith(
          "blob:submitted-image",
        );
      } else {
        expect(mockSendMessage).toHaveBeenCalledExactlyOnceWith({
          text: "first prompt",
        });
        expect(mockRevokeObjectURL).not.toHaveBeenCalled();
      }
    },
  );

  it("keeps submitted and next-draft images on rejection and brings the text back ahead of newer text", async () => {
    let reject!: (error: Error) => void;
    mockSendMessage.mockImplementation(
      () =>
        new Promise<void>((_resolve, decline) => {
          reject = decline;
        }),
    );
    renderComposer();
    const textbox = screen.getByRole("textbox");
    const fileInput = screen.getByLabelText("Choose image attachment");
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["first"], "submitted.png", { type: "image/png" })],
      },
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Remove submitted.png" }),
      ).toBeTruthy(),
    );
    fireEvent.change(textbox, { target: { value: "first prompt" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.change(textbox, { target: { value: "next draft" } });
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["next"], "next.png", { type: "image/png" })],
      },
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Remove next.png" }),
      ).toBeTruthy(),
    );
    await act(async () => reject(new Error("rejected")));
    expect(textbox).toHaveProperty("value", "first prompt\n\nnext draft");
    expect(
      screen.getByRole("button", { name: "Remove submitted.png" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Remove next.png" }),
    ).toBeTruthy();
    expect(mockRevokeObjectURL).not.toHaveBeenCalled();
    expect(mockSendMessage).toHaveBeenCalledOnce();
  });

  it("passes image attachments through the custom onSubmit path", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    renderComposer(<ComposerInput onSubmit={onSubmit} />);

    openAddContentMenu();
    fireEvent.click(
      await screen.findByRole("menuitem", { name: design === "framed" ? /^Add a(n image| file)/ : "Add attachment" }),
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
      name: design === "framed" ? /^Add a(n image| file)/ : "Add attachment",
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
    mockPickerListProviders.mockResolvedValue({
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

  it("keeps a writable scoped catalog selectable in flight and passes the opaque model ID", async () => {
    chatState.inFlight = true;
    const listModelGroups = vi.fn(async () => [
      {
        provider: "target-provider",
        available: true,
        models: [
          {
            id: "target-model",
            label: "Target Model",
            model: "target-model",
          },
        ],
      },
    ]);
    const setModel = vi.fn();
    const base = testContract();
    const profile = base.addOns.profile;
    if (!profile.available) throw new Error("expected profile capability");
    const contract = buildChatContract({
      ...base,
      core: {
        ...base.core,
        lifecycle: { ...base.core.lifecycle, inFlight: true },
      },
      addOns: {
        ...base.addOns,
        profile: {
          ...profile,
          activeModel: { provider: "opaque/current", reasoningEffort: "auto" },
          activeProfile: null,
          presentation: { label: "Current Model", title: "Configured Current Model.", readOnly: false },
          listModelGroups,
          setModel,
        },
      },
    });
    renderComposerWithContract(contract);

    const trigger = screen.getByText("Current Model").closest("button")!;
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);

    const target = await screen.findByRole("menuitemcheckbox", {
      name: /Target Model/,
    });
    expect(listModelGroups).toHaveBeenCalledTimes(1);
    expect(mockPickerListProviders).not.toHaveBeenCalled();
    expect(target.getAttribute("data-disabled")).toBeNull();

    fireEvent.click(target);
    expect(setModel).toHaveBeenCalledWith({
      provider: "target-model",
      reasoningEffort: "auto",
    });
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it("labels and checks a desired chat-scoped model as next-turn selection rather than running truth", async () => {
    const base = testContract();
    const profile = base.addOns.profile;
    if (!profile.available) throw new Error("expected profile capability");
    renderComposerWithContract(
      buildChatContract({
        ...base,
        addOns: {
          ...base.addOns,
          profile: {
            ...profile,
            activeModel: null,
            activeProfile: null,
            desiredModel: {
              provider: "target-model",
              reasoningEffort: "auto",
            },
            listModelGroups: async () => [
              {
                provider: "target-provider",
                available: true,
                models: [
                  {
                    id: "target-model",
                    label: "Target Model",
                    model: "target-model",
                  },
                ],
              },
            ],
          },
        },
      }),
    );

    expect(
      screen.getByTitle(
        "Selected target-model for the next turn. No model is reported as running. Click to switch model.",
      ),
    ).toBeTruthy();
    expect(
      screen.queryByTitle("Running target-model. Click to switch model."),
    ).toBeNull();
    const trigger = screen.getByTitle(
      "Selected target-model for the next turn. No model is reported as running. Click to switch model.",
    );
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
    expect(
      (
        await screen.findByRole("menuitemcheckbox", {
          name: /Target Model/,
        })
      ).getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("keeps an empty chat-scoped catalog unavailable without global fallback", async () => {
    const base = testContract();
    const profile = base.addOns.profile;
    if (!profile.available) throw new Error("expected profile capability");
    const listModelGroups = vi.fn(async () => []);
    renderComposerWithContract(
      buildChatContract({
        ...base,
        addOns: {
          ...base.addOns,
          profile: {
            ...profile,
            listModelGroups,
          },
        },
      }),
    );

    const trigger = screen.getByTitle(
      "Running opencode-go:qwen3.6-plus. Click to switch model.",
    );
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);

    expect(await screen.findByText("No models available")).toBeTruthy();
    expect(listModelGroups).toHaveBeenCalledTimes(1);
    expect(mockPickerListProviders).not.toHaveBeenCalled();
  });

  it("preserves the global catalog and in-flight disabling without a scoped source", async () => {
    chatState.inFlight = true;
    const contract = testContract();
    renderComposerWithContract(
      buildChatContract({
        ...contract,
        core: {
          ...contract.core,
          lifecycle: { ...contract.core.lifecycle, inFlight: true },
        },
      }),
    );

    const trigger = screen.getByTitle(
      "Running opencode-go:qwen3.6-plus. Click to switch model.",
    );
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);

    await waitFor(() => expect(mockPickerListProviders).toHaveBeenCalled());
    const model = await screen.findByRole("menuitemcheckbox", {
      name: /Qwen 3.6 Plus/,
    });
    expect(model.getAttribute("data-disabled")).not.toBeNull();
  });

  it.each([false, true])("clears attachment notices on removal and Send (retained draft %s)", async retained => {
    const draft = retained ? new ComposerDraft() : undefined;
    renderComposer(<ComposerInput draftStore={draft} />);
    const input = screen.getByLabelText("Choose image attachment");
    const attach = (file: File) => fireEvent.change(input, { target: { files: [file] } });
    attach(new File(["image"], "good.png", { type: "image/png" }));
    const remove = await screen.findByRole("button", { name: "Remove good.png" });
    const invalid = new File(["svg"], "bad.svg", { type: "image/svg+xml" });
    attach(invalid);
    expect(screen.getByText(/SVG images can't/)).toBeTruthy();
    fireEvent.click(remove);
    expect(screen.queryByText(/SVG images can't/)).toBeNull();
    attach(invalid);
    expect(screen.getByText(/SVG images can't/)).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "send this" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send" })); });
    expect(screen.queryByText(/SVG images can't/)).toBeNull();
    expect(mockSendMessage).toHaveBeenCalledOnce();
  });

  it("expires attachment notices even after leaving a retained draft", () => {
    vi.useFakeTimers();
    try {
      const draft = new ComposerDraft();
      draft.setText("keep my text");
      draft.setAttachmentError("Upload failed");
      const view = renderComposer(<ComposerInput draftStore={draft} />);
      expect(screen.getByText("Upload failed")).toBeTruthy();
      view.unmount();
      vi.advanceTimersByTime(7000);
      draft.setAttachmentError("Upload failed");
      vi.advanceTimersByTime(1100);
      expect(draft.getSnapshot().attachmentError).toBe("Upload failed");
      vi.advanceTimersByTime(7000);
      expect(draft.getSnapshot()).toMatchObject({ attachmentError: null, text: "keep my text" });
    } finally {
      vi.useRealTimers();
    }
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
      await screen.findByRole("menuitem", { name: design === "framed" ? /^Add a(n image| file)/ : "Add attachment" }),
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
      await screen.findByRole("menuitem", { name: design === "framed" ? /^Add a(n image| file)/ : "Add attachment" }),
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

  it("wires mention, channel, and slash-command items in the + menu as active actions", async () => {
    renderComposer();

    const textarea = screen.getByPlaceholderText(
      "Message Lens…",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "hello" } });

    openAddContentMenu();
    const mention = await screen.findByRole("menuitem", {
      name: design === "framed" ? /Mention someone/ : /Insert @ mention/,
    });
    const channel = await screen.findByRole("menuitem", {
      name: design === "framed" ? /Link a channel/ : /Insert # channel/,
    });
    const command = await screen.findByRole("menuitem", {
      name: design === "framed" ? /Command or skill/ : /Insert \/ command/,
    });

    expect(mention.getAttribute("data-disabled")).toBeNull();
    expect(channel.getAttribute("data-disabled")).toBeNull();
    // Slash command stays honestly disabled when this chat declares no commands.
    // (The framed row is also today's own button, which then writes the sign itself.)
    expect(command.getAttribute("data-disabled")).toBe(design === "framed" ? null : "");
    fireEvent.click(mention);
    await waitFor(() => expect(textarea.value).toContain("@"));
  });

  it("a chat picker inserts a chip while retaining plain text", async () => {
    renderComposer(<MentionsContext.Provider value={{
      candidates: [{ key: "a", seed: "a", label: "Alice", projectId: null, pm: false }],
      reachOf: () => ({ notified: true, reason: null }),
    }}><ComposerInput /></MentionsContext.Provider>);
    const field = screen.getByPlaceholderText("Message Lens…") as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "hello @al" } });
    await screen.findByRole("option", { name: /Alice/ });
    fireEvent.keyDown(field, { key: "Tab" });
    expect(field.value).toBe("hello @Alice ");
    expect(field.getAttribute("data-mention-ink")).toBe("true");
  });

  it("omits @mention affordances when allowMentions={false} (desktop and /lens mobile session chats)", async () => {
    for (const mobile of [false, true]) {
      if (mobile) {
        document.documentElement.dataset.lensMobile = "true";
      } else {
        delete document.documentElement.dataset.lensMobile;
      }
      const { unmount } = renderComposer(<ComposerInput allowMentions={false} />);

      const textarea = screen.getByPlaceholderText(
        "Message Lens…",
      ) as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: "hello @keeper" } });

      // No @ picker, no mention chips, and no "will be notified" row.
      expect(screen.queryByRole("listbox", { name: /mention/i })).toBeNull();
      expect(screen.queryByRole("group", { name: "Mentions" })).toBeNull();
      expect(screen.queryByText(/will be notified/i)).toBeNull();

      // "+" menu omits "Insert @ mention" while keeping other items.
      openAddContentMenu();
      await screen.findByRole("menuitem", { name: design === "framed" ? /Link a channel/ : /Insert # channel/ });
      expect(screen.queryByRole("menuitem", { name: design === "framed" ? /Mention someone/ : /Insert @ mention/ })).toBeNull();

      unmount();
    }
    delete document.documentElement.dataset.lensMobile;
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
      name: design === "framed" ? /^Add a(n image| file)/ : "Add attachment",
    });

    expect(item.getAttribute("data-disabled")).toBe(null);
    expect(item.textContent).toContain("PNG, JPEG, WebP, or GIF");
  });

  it("toasts and discards queued images when the active model stops supporting images before send", async () => {
    const { rerender } = renderComposer();

    openAddContentMenu();
    fireEvent.click(
      await screen.findByRole("menuitem", { name: design === "framed" ? /^Add a(n image| file)/ : "Add attachment" }),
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

  it("keeps a text-only command draft with attachments after the model loses image support", async () => {
    mockListProviders.mockResolvedValue({
      groups: [{ models: [{ id: chatState.activeModel.provider, attachment: false }] }],
    });
    const draftStore = new ComposerDraft();
    const text = "  /example keep this  ";
    const attachment = {
      id: "selected-image", label: "cat.png", media_kind: "image" as const,
      path: "/fixture/cat.png", mime_type: "image/png", previewUrl: "blob:lens-preview-cat",
      bytes: 3, compressed: false, originalBytes: 3,
    };
    draftStore.setText(text);
    draftStore.addAttachment(attachment);
    const contract = testContract();
    const reason = "Remove the attachment before running this command";
    mockSendMessage.mockRejectedValueOnce(new Error(reason));
    render(
      <ChatContractProvider contract={{
        ...contract,
        addOns: {
          ...contract.addOns,
          commands: { items: [{ name: "example", description: "Example command", acceptsAttachments: false }] },
        },
      }}>
        <ComposerInput draftStore={draftStore} />
      </ChatContractProvider>,
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Add content" }).title).toBe(
        "This model can't read images",
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(mockSurfaceUserActionError).toHaveBeenCalledWith(
      new Error(reason), expect.objectContaining({ action: "message.send" }),
    ));
    // a send from a draft store carries its exact attempt witness.
    expect(mockSendMessage).toHaveBeenCalledWith({
      text,
      attachments: [expect.objectContaining({ path: attachment.path })],
      attemptId: expect.stringMatching(new RegExp(`/${draftStore.id}/1$`)),
    });
    expect(draftStore.getSnapshot()).toMatchObject({ text, attachments: [attachment] });
    expect(screen.getByText("cat.png")).toBeTruthy();
    expect(mockRevokeObjectURL).not.toHaveBeenCalled();
  });
});

function openAddContentMenu() {
  const button = screen.getByRole("button", { name: "Add content" });
  fireEvent.pointerDown(button, { button: 0, ctrlKey: false });
  fireEvent.click(button);
}

describeDesigns("ComposerInput steer fork", (design) => {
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
    const view = render(
      <ChatContractProvider contract={contract}>
        <AuxiliaryChatBar>
          <ComposerInput />
        </AuxiliaryChatBar>
      </ChatContractProvider>,
    );
    showWaiting();
    return view;
  }

  beforeEach(() => {
    chatState.inFlight = true;
    vi.clearAllMocks();
    mockListProviders.mockResolvedValue({ groups: [] });
  });
  afterEach(() => {
    chatState.inFlight = false;
    cleanup();
  });

  it("keeps Stop for an empty busy composer and auto-steers on submit", () => {
    const steer = vi.fn();
    renderComposerWithContract(contractWithSteer(steer));

    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Steer" })).toBeNull();

    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "look at X instead" },
    });
    // single button switches from Stop to Send/Steer once text is entered.
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(
      screen.queryByRole("group", { name: "Staged message delivery" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Steer message" }));

    expect(steer).toHaveBeenCalledWith({ text: "look at X instead" });
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it("never reveals a pre-send choice and keeps Queue as the explicit shortcut", () => {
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

    expect(
      screen.queryByRole("group", { name: "Staged message delivery" }),
    ).toBeNull();
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(steer).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole("textbox"), {
      key: "Enter",
      ctrlKey: true,
      shiftKey: true,
    });

    expect(mockSendMessage).toHaveBeenCalledWith({ text: "look at X instead" });
    expect(steer).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveProperty("value", "");
  });

  it("keeps a TUI draft local until the user submits it", () => {
    const steer = vi.fn();
    renderComposerWithAuxiliaryBar(
      contractWithSteer(steer, { auxiliaryBar: true }),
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
    expect(steer).not.toHaveBeenCalled();
    expect(mockSendMessage).not.toHaveBeenCalled();

    fireEvent(
      window,
      new CustomEvent("lens:composer-set-draft", {
        detail: { text: "" },
      }),
    );
    expect(screen.getByRole("textbox")).toHaveProperty("value", "");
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
    fireEvent.click(screen.getByRole("button", { name: "Steer message" }));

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
    fireEvent.click(
      screen.getByRole("button", { name: "Interrupt & send message" }),
    );
    expect(steer).toHaveBeenCalledWith({
      text: "send this after interruption",
    });
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  function editableQueueContract(
    editQueuedMessage: (
      id: string,
      content: string,
      revision?: number,
    ) => Promise<void> | void,
    message: {
      content?: string;
      state?: "queued" | "claimed" | "started";
      mode?: "queue" | "redirect";
    } = {},
  ) {
    const base = contractWithSteer(vi.fn(), { auxiliaryBar: true });
    return buildChatContract({
      ...base,
      addOns: {
        ...base.addOns,
        queue: {
          available: true,
          authority: "runtime",
          pendingMessages: [
            {
              id: "cmd-1",
              commandId: "cmd-1",
              content: "original",
              timestamp: 1,
              state: "queued",
              revision: 1,
              ...message,
            },
          ],
          removeQueuedMessage: vi.fn(),
          sendQueuedMessages: vi.fn(),
          editQueuedMessage,
        },
      },
    });
  }

  function queueEditor(contract: ChatContract) {
    return (
      <ChatContractProvider contract={contract}>
        <AuxiliaryChatBar><ComposerInput /></AuxiliaryChatBar>
      </ChatContractProvider>
    );
  }

  it.each([
    { state: "claimed" as const },
    { state: "started" as const },
    { state: "queued" as const, mode: "redirect" as const },
  ])(
    "closes a queued editor when remote eligibility becomes $state/$mode",
    (message) => {
      const edit = vi.fn();
      const { rerender } = render(queueEditor(editableQueueContract(edit)));
      showWaiting();
      fireEvent.click(
        screen.getByRole("button", { name: "Edit queued message" }),
      );
      fireEvent.change(
        screen.getByRole("textbox", { name: "Edit queued message" }),
        { target: { value: "unsaved edit" } },
      );
      rerender(queueEditor(editableQueueContract(edit, message)));
      expect(
        screen.queryByRole("textbox", { name: "Edit queued message" }),
      ).toBeNull();
      expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
      expect(edit).not.toHaveBeenCalled();
      rerender(queueEditor(editableQueueContract(edit)));
      expect(
        screen.queryByRole("textbox", { name: "Edit queued message" }),
      ).toBeNull();
    },
  );

  it("reloads current queue content on every explicit edit without overwriting an active draft", () => {
    const edit = vi.fn();
    const { rerender } = render(queueEditor(editableQueueContract(edit)));
    showWaiting();
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message" }),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "Edit queued message" }),
      { target: { value: "my draft" } },
    );
    rerender(
      queueEditor(editableQueueContract(edit, { content: "remote edit" })),
    );
    expect(
      (
        screen.getByRole("textbox", {
          name: "Edit queued message",
        }) as HTMLInputElement
      ).value,
    ).toBe("my draft");
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    rerender(
      queueEditor(
        editableQueueContract(edit, { content: "newest remote edit" }),
      ),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message" }),
    );
    expect(
      (
        screen.getByRole("textbox", {
          name: "Edit queued message",
        }) as HTMLInputElement
      ).value,
    ).toBe("newest remote edit");
    expect(edit).not.toHaveBeenCalled();
  });

  it.each(["success", "rejection"])(
    "keeps the queue edit draft pending and settles safely on %s",
    async (outcome) => {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const edit = vi.fn(
        () =>
          new Promise<void>((yes, no) => {
            resolve = yes;
            reject = no;
          }),
      );
      render(queueEditor(editableQueueContract(edit)));
      showWaiting();
      fireEvent.click(
        screen.getByRole("button", { name: "Edit queued message" }),
      );
      const input = screen.getByRole("textbox", {
        name: "Edit queued message",
      }) as HTMLInputElement;
      fireEvent.change(input, { target: { value: "keep my edit" } });
      const save = screen.getByRole("button", { name: "Save" });
      fireEvent.click(save);
      fireEvent.click(save);
      expect(edit).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("textbox", { name: "Edit queued message" })).toBe(
        input,
      );
      expect(input.disabled).toBe(true);
      expect((save as HTMLButtonElement).disabled).toBe(true);
      await act(async () => {
        if (outcome === "success") resolve();
        else reject(new Error("edit rejected"));
      });
      if (outcome === "success") {
        expect(
          screen.queryByRole("textbox", { name: "Edit queued message" }),
        ).toBeNull();
        expect(mockSurfaceUserActionError).not.toHaveBeenCalled();
      } else {
        expect(
          (
            screen.getByRole("textbox", {
              name: "Edit queued message",
            }) as HTMLInputElement
          ).value,
        ).toBe("keep my edit");
        expect(input.disabled).toBe(false);
        expect(
          (screen.getByRole("button", { name: "Save" }) as HTMLButtonElement)
            .disabled,
        ).toBe(false);
        expect(mockSurfaceUserActionError).toHaveBeenCalledTimes(1);
      }
    },
  );

  it("does not reopen an editor when a pending edit rejects after remote claim", async () => {
    let reject!: (error: Error) => void;
    const edit = vi.fn(
      () =>
        new Promise<void>((_resolve, no) => {
          reject = no;
        }),
    );
    const { rerender } = render(queueEditor(editableQueueContract(edit)));
    showWaiting();
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message" }),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "Edit queued message" }),
      { target: { value: "pending edit" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    rerender(queueEditor(editableQueueContract(edit, { state: "claimed" })));
    expect(
      screen.queryByRole("textbox", { name: "Edit queued message" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    await act(async () => {
      reject(new Error("already claimed"));
    });
    expect(
      screen.queryByRole("textbox", { name: "Edit queued message" }),
    ).toBeNull();
    expect(edit).toHaveBeenCalledTimes(1);
    expect(mockSurfaceUserActionError).toHaveBeenCalledTimes(1);
  });

  it("reports reorder refresh trouble once with neutral action wording", async () => {
    const error = new Error(
      "Reorder accepted, but queue projection refresh failed: unavailable",
    );
    const contract = editableQueueContract(vi.fn());
    const queue = contract.addOns.queue;
    if (!queue.available) throw new Error("queue fixture unavailable");
    render(
      queueEditor(
        buildChatContract({
          ...contract,
          addOns: {
            ...contract.addOns,
            queue: {
              ...queue,
              pendingMessages: [
                ...queue.pendingMessages,
                {
                  id: "cmd-2",
                  content: "second",
                  state: "queued",
                  timestamp: 2,
                },
              ],
              reorderQueuedMessages: vi.fn().mockRejectedValue(error),
            },
          },
        }),
      ),
    );
    showWaiting();
    fireEvent.click(
      screen.getAllByRole("button", { name: "Move queued message down" })[0]!,
    );
    await waitFor(() =>
      expect(mockSurfaceUserActionError).toHaveBeenCalledTimes(1),
    );
    expect(mockSurfaceUserActionError).toHaveBeenCalledWith(
      error,
      expect.objectContaining({ message: "Queue reorder needs attention." }),
    );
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
      screen.getAllByRole("button", { name: design === "framed" ? "Send now" : "Interrupt & send" })[0]!,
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

  it("requires a deliberate second action to cancel a queued phone prompt", () => {
    const cancelQueuedMessage = vi.fn();
    const base = contractWithSteer(vi.fn(), { auxiliaryBar: true });
    const match = window.matchMedia;
    window.matchMedia = () => ({ matches: true } as MediaQueryList);
    document.documentElement.setAttribute("data-lens-mobile", "true");
    try {
      renderComposerWithAuxiliaryBar(buildChatContract({
        ...base,
        addOns: { ...base.addOns, queue: {
          available: true, authority: "runtime", cancelQueuedMessage,
          pendingMessages: [{ id: "cmd-1", commandId: "cmd-1", content: "waiting",
            timestamp: 1, state: "queued", revision: 7 }],
        } },
      }));
      const remove = screen.getByRole("button", { name: "Cancel queued message" });
      fireEvent.click(remove);
      const asked = screen.getByRole("dialog", { name: "Cancel queued message?" });
      fireEvent.click(within(asked).getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(cancelQueuedMessage).not.toHaveBeenCalled();
      expect(remove.textContent).toContain("Cancel");
      fireEvent.click(remove);
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel queued message" }));
      expect(cancelQueuedMessage).toHaveBeenCalledWith("cmd-1", 7);
    } finally {
      document.documentElement.removeAttribute("data-lens-mobile");
      window.matchMedia = match;
    }
  });

  it("dismisses read-only queue rows locally instead of sending an invalid cancel", () => {
    const removeQueuedMessage = vi.fn();
    const cancelQueuedMessage = vi.fn();
    const base = contractWithSteer(vi.fn(), { auxiliaryBar: true });
    const contract = buildChatContract({
      ...base,
      addOns: {
        ...base.addOns,
        queue: {
          available: true,
          authority: "runtime",
          pendingMessages: [
            {
              id: "cmd-claimed",
              commandId: "cmd-claimed",
              content: "already claimed",
              timestamp: 1,
              state: "claimed",
              revision: 2,
            },
          ],
          removeQueuedMessage,
          cancelQueuedMessage,
        },
      },
    });
    renderComposerWithAuxiliaryBar(contract);

    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss queue message" }),
    );

    expect(removeQueuedMessage).toHaveBeenCalledWith("cmd-claimed");
    expect(cancelQueuedMessage).not.toHaveBeenCalled();
  });

  it.each([
    "ack_pending_uncertain",
    "terminal_uncertain",
    "reconciling",
  ] as const)(
    "keeps %s inspectable beyond ordinary failure dismissal",
    async (deliveryEvidence) => {
      mockListProviders.mockResolvedValue([]);
      vi.useFakeTimers();
      try {
        const removeQueuedMessage = vi.fn();
        const base = contractWithSteer(vi.fn(), { auxiliaryBar: true });
        const contract = buildChatContract({
          ...base,
          addOns: {
            ...base.addOns,
            queue: {
              available: true,
              authority: "runtime",
              pendingMessages: [
                {
                  id: "original",
                  content: "frozen original",
                  timestamp: 1,
                  state: "failed",
                  deliveryEvidence,
                },
              ],
              removeQueuedMessage,
            },
          },
        });
        renderComposerWithAuxiliaryBar(contract);
        expect(
          screen.getByLabelText(
            `Queue state: ${deliveryEvidence === "reconciling" ? "Reconnecting" : "Unconfirmed"}`,
          ),
        ).toBeTruthy();
        await act(async () => {
          vi.advanceTimersByTime(10_000);
        });
        expect(removeQueuedMessage).not.toHaveBeenCalled();
        expect(screen.getByText("frozen original")).toBeTruthy();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ["started", "dispatching", "Dispatching"],
    ["completed", "sent", "Sent"],
    ["started", undefined, "Sent"],
  ] as const)(
    "projects %s with explicit delivery evidence %s as %s",
    (state, deliveryEvidence, label) => {
      const base = contractWithSteer(vi.fn(), { auxiliaryBar: true });
      const contract = buildChatContract({
        ...base,
        addOns: {
          ...base.addOns,
          queue: {
            available: true,
            authority: "runtime",
            pendingMessages: [
              {
                id: "original",
                content: "frozen original",
                timestamp: 1,
                state,
                deliveryEvidence,
              },
            ],
          },
        },
      });
      renderComposerWithAuxiliaryBar(contract);
      expect(screen.getByLabelText(`Queue state: ${label}`)).toBeTruthy();
    },
  );

  it("fades a failed queue row and dismisses its local projection", async () => {
    vi.useFakeTimers();
    try {
      const removeQueuedMessage = vi.fn();
      const base = contractWithSteer(vi.fn(), { auxiliaryBar: true });
      const contract = buildChatContract({
        ...base,
        addOns: {
          ...base.addOns,
          queue: {
            available: true,
            authority: "runtime",
            pendingMessages: [
              {
                id: "cmd-failed",
                commandId: "cmd-failed",
                content: "failed command",
                timestamp: 1,
                state: "failed",
                error: "delivery failed",
              },
            ],
            removeQueuedMessage,
          },
        },
      });
      renderComposerWithAuxiliaryBar(contract);

      expect(screen.getByLabelText("Queue state: Failed")).toBeTruthy();
      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
      await act(async () => {
        vi.advanceTimersByTime(180);
      });

      expect(removeQueuedMessage).toHaveBeenCalledWith("cmd-failed");
    } finally {
      vi.useRealTimers();
    }
  });

  describe("natively queued message", () => {
    function nativeQueueContract(
      queue: {
        sendQueuedNow?: () => Promise<void> | void;
        sendNowDisabledReason?: string;
        deliveryEvidence?: "native_queued" | "terminal_uncertain";
        timestamp?: number;
        messageCount?: number;
      } = {},
    ) {
      const base = contractWithSteer(vi.fn(), { auxiliaryBar: true });
      return buildChatContract({
        ...base,
        addOns: {
          ...base.addOns,
          queue: {
            available: true,
            authority: "runtime",
            pendingMessages: Array.from(
              { length: queue.messageCount ?? 1 },
              (_, index) => ({
                id: `cmd-native-${index}`,
                commandId: `cmd-native-${index}`,
                clientMessageId: `client-native-${index}`,
                sessionId: "s_helper",
                content: "waiting in the agent queue",
                timestamp: queue.timestamp ?? Date.now(),
                state: "completed" as const,
                deliveryEvidence: queue.deliveryEvidence ?? "native_queued",
              }),
            ),
            ...(queue.sendQueuedNow
              ? { sendQueuedNow: queue.sendQueuedNow }
              : {}),
            ...(queue.sendNowDisabledReason
              ? { sendNowDisabledReason: queue.sendNowDisabledReason }
              : {}),
          },
        },
      });
    }

    it("shows a calm Queued state with how long it has waited", async () => {
      mockListProviders.mockResolvedValue([]);
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-11-29T00:00:00Z"));
        renderComposerWithAuxiliaryBar(
          nativeQueueContract({ timestamp: Date.now() - 5_000 }),
        );
        const state = screen.getByLabelText("Queue state: Queued");
        expect(state.closest(".lens-composer-queue-row")?.getAttribute("data-state"))
          .toBe("queued");
        expect(screen.queryByText(/message needs attention/)).toBeNull();
        expect(screen.getByText("1 queued")).toBeTruthy();
        expect(screen.getByLabelText("Waiting 5s")).toBeTruthy();
        expect(screen.queryByText("Unconfirmed")).toBeNull();
        expect(screen.queryByText("Sent")).toBeNull();
        await act(async () => {
          vi.advanceTimersByTime(65_000);
        });
        expect(screen.getByLabelText("Waiting 1m 10s")).toBeTruthy();
        expect(screen.getByLabelText("Queue state: Queued")).toBeTruthy();
      } finally {
        vi.useRealTimers();
      }
    });

    it("omits the wait when the queue time is not a wall-clock time", () => {
      renderComposerWithAuxiliaryBar(nativeQueueContract({ timestamp: 4 }));
      expect(screen.getByLabelText("Queue state: Queued")).toBeTruthy();
      expect(screen.queryByLabelText(/^Waiting /u)).toBeNull();
    });

    it("formats waits of an hour or more in hours and minutes", () => {
      mockListProviders.mockResolvedValue([]);
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-11-30T10:00:00Z"));
        renderComposerWithAuxiliaryBar(
          nativeQueueContract({ timestamp: Date.now() - 77_724_000 }),
        );
        expect(screen.getByLabelText("Waiting 21h 35m")).toBeTruthy();
      } finally {
        vi.useRealTimers();
      }
    });

    it("offers one lane action above multiple native rows and keeps them Queued", async () => {
      let finish!: () => void;
      const sendQueuedNow = vi.fn(
        () => new Promise<void>((resolve) => { finish = resolve; }),
      );
      renderComposerWithAuxiliaryBar(nativeQueueContract({ sendQueuedNow, messageCount: 2 }));

      const button = screen.getByRole("button", { name: "Send queued now" });
      expect(screen.getByTestId("durable-command-queue").firstElementChild?.contains(button)).toBe(true);
      expect(button.closest(".lens-composer-queue-row")).toBeNull();
      expect(button.title).toBe("Send all queued messages for this agent");
      fireEvent.click(button);
      fireEvent.click(button);
      expect(sendQueuedNow).toHaveBeenCalledTimes(1);
      expect(sendQueuedNow).toHaveBeenCalledWith();
      const pending = screen.getByRole("button", { name: "Sending…" });
      expect((pending as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getAllByLabelText("Queue state: Queued")).toHaveLength(2);

      await act(async () => { finish(); });
      await screen.findByRole("button", { name: "Send queued now" });
      expect(screen.getAllByLabelText("Queue state: Queued")).toHaveLength(2);
    });

    it("disables Send queued now with a short reason when the lane cannot send", () => {
      const sendQueuedNow = vi.fn();
      renderComposerWithAuxiliaryBar(nativeQueueContract({
        sendQueuedNow,
        sendNowDisabledReason: "This agent has no send-now key",
      }));
      const button = screen.getByRole("button", { name: "Send queued now" }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      expect(button.title).toBe("This agent has no send-now key");
      fireEvent.click(button);
      expect(sendQueuedNow).not.toHaveBeenCalled();
    });

    it("omits Send queued now without a native queued row", () => {
      renderComposerWithAuxiliaryBar(nativeQueueContract({
        sendQueuedNow: vi.fn(),
        deliveryEvidence: "terminal_uncertain",
      }));
      expect(screen.queryByRole("button", { name: "Send queued now" })).toBeNull();
      expect(screen.queryByLabelText(/^Waiting /u)).toBeNull();
    });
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

    const redirect = screen.getByRole("button", { name: design === "framed" ? "Send now" : "Steer now" });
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
    expect(screen.queryByRole("button", { name: design === "framed" ? "Send now" : "Steer now" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Edit queued message" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Cancel queued message" }),
    ).toBeNull();
  });

  it("keeps a failed client removal separate from Retry and drops confirmation when the row changes", async () => {
    const retryQueuedMessage = vi.fn();
    const removeQueuedMessage = vi.fn();
    const base = contractWithSteer(vi.fn(), { auxiliaryBar: true });
    const failed = (content: string, actionError?: string) => (
      <ChatContractProvider contract={base}>
        <DurableQueueRows queue={{
          available: true,
          authority: "client",
          pendingMessages: [{ id: "held", content, timestamp: 1, state: "failed", actionError }],
          removeQueuedMessage,
          retryQueuedMessage,
        }} />
      </ChatContractProvider>
    );
    const { rerender } = render(failed("original"));
    const remove = screen.getByRole("button", { name: "Remove failed message" });
    await act(async () => { fireEvent.click(remove); });
    rerender(failed("original", "Could not remove this message."));
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove failed message" })).toBe(remove);
    expect(removeQueuedMessage).toHaveBeenCalledWith("held");
    expect(retryQueuedMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByRole("dialog").textContent).toContain("original");
    rerender(failed("replacement"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(retryQueuedMessage).not.toHaveBeenCalled();
  });

  it("shows a Retry action on confirmed-failed runtime rows without auto-dismissing, and hides Retry on unconfirmed rows", async () => {
    vi.useFakeTimers();
    try {
      const retryQueuedMessage = vi.fn();
      const removeQueuedMessage = vi.fn();
      const base = contractWithSteer(vi.fn(), { auxiliaryBar: true });
      const timestamp = Date.now() - 86_400_000;
      const contract = buildChatContract({
        ...base,
        addOns: {
          ...base.addOns,
          queue: {
            available: true,
            authority: "runtime",
            pendingMessages: [
              {
                id: "cmd-failed-retryable",
                commandId: "cmd-failed-retryable",
                clientMessageId: "lens:nexus:triage:cm-1",
                content: "hehllo",
                timestamp,
                state: "failed",
                error: "startup failed",
              },
              {
                id: "cmd-failed-uncertain",
                commandId: "cmd-failed-uncertain",
                clientMessageId: "lens:nexus:triage:cm-2",
                content: "uncertain msg",
                timestamp: 2,
                state: "failed",
                deliveryEvidence: "terminal_uncertain",
                error: "uncertain",
              },
            ],
            removeQueuedMessage,
            retryQueuedMessage,
          },
        },
      });
      renderComposerWithAuxiliaryBar(contract);

      // Only the confirmed-failed row gets a Retry button; the unconfirmed row never does.
      const retryButtons = screen.getAllByRole("button", { name: "Retry" });
      expect(retryButtons).toHaveLength(1);
      expect(retryButtons[0]?.getAttribute("title")).toBe("Retry sending this message");

      // Must NOT auto-dismiss after 5s when Retry is available.
      await act(async () => {
        vi.advanceTimersByTime(6_000);
      });
      expect(removeQueuedMessage).not.toHaveBeenCalled();

      fireEvent.click(retryButtons[0]!);
      expect(retryQueuedMessage).not.toHaveBeenCalled();
      const dialog = screen.getByRole("dialog");
      expect(dialog.textContent).toContain("hehllo");
      expect(dialog.textContent).toContain(new Date(timestamp).toLocaleString());
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(retryQueuedMessage).not.toHaveBeenCalled();
      fireEvent.click(retryButtons[0]!);
      await act(async () => {
        fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Send again" }));
      });
      expect(retryQueuedMessage).toHaveBeenCalledTimes(1);
      expect(retryQueuedMessage).toHaveBeenCalledWith("cmd-failed-retryable");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the dead-letter reason, one Retry and an X discard on dead-lettered rows, and any action error", async () => {
    vi.useFakeTimers();
    try {
      const retryQueuedMessage = vi.fn();
      const discardQueuedMessage = vi.fn();
      const removeQueuedMessage = vi.fn();
      const base = contractWithSteer(vi.fn(), { auxiliaryBar: true });
      const contract = buildChatContract({
        ...base,
        addOns: {
          ...base.addOns,
          queue: {
            available: true,
            authority: "runtime",
            pendingMessages: [
              {
                id: "cmd-stopped",
                commandId: "cmd-stopped",
                content: "stopped msg",
                timestamp: 1,
                state: "failed",
                failureReason: "agent's session stopped",
                discardable: true,
              },
              {
                id: "cmd-expired",
                commandId: "cmd-expired",
                content: "expired msg",
                timestamp: 2,
                state: "failed",
                failureReason: "couldn't be delivered within 1h",
                discardable: true,
                actionError: "Discard failed: Gateway 503",
              },
            ],
            removeQueuedMessage,
            retryQueuedMessage,
            discardQueuedMessage,
          },
        },
      });
      renderComposerWithAuxiliaryBar(contract);

      expect(screen.getByText("agent's session stopped")).toBeTruthy();
      expect(screen.getByText("couldn't be delivered within 1h")).toBeTruthy();
      expect(screen.getByRole("alert").textContent).toBe("Discard failed: Gateway 503");
      // One Retry per row (the existing action), an X instead of the local dismiss.
      expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(2);
      const discards = screen.getAllByRole("button", { name: "Discard undelivered message" });
      expect(discards).toHaveLength(2);
      expect(screen.queryByRole("button", { name: "Dismiss queue message" })).toBeNull();

      await act(async () => {
        vi.advanceTimersByTime(6_000);
      });
      expect(removeQueuedMessage).not.toHaveBeenCalled();

      await act(async () => {
        fireEvent.click(discards[0]!);
      });
      expect(discardQueuedMessage).toHaveBeenCalledWith("cmd-stopped");
      await act(async () => {
        fireEvent.click(screen.getAllByRole("button", { name: "Retry" })[1]!);
      });
      expect(retryQueuedMessage).not.toHaveBeenCalled();
      await act(async () => {
        fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Send again" }));
      });
      expect(retryQueuedMessage).toHaveBeenCalledWith("cmd-expired");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the date and plain refusal reason on old undelivered runtime rows without dating today's rows", async () => {
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const today = new Date();
    const expectedDate = new Intl.DateTimeFormat(undefined, {
      ...(yesterday.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}),
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(yesterday);
    const retryQueuedMessage = vi.fn().mockRejectedValueOnce(
      new Error("idempotency key already belongs to a different command request"),
    );
    const base = contractWithSteer(vi.fn(), { auxiliaryBar: true });
    const contract = buildChatContract({
      ...base,
      addOns: {
        ...base.addOns,
        queue: {
          available: true,
          authority: "runtime",
          pendingMessages: [
            {
              id: "cmd-old-failed",
              commandId: "cmd-old-failed",
              content: "yesterday prompt",
              timestamp: yesterday.getTime(),
              state: "failed",
              error:
                "expectedSessionId/expectedRuntimeId did not become active before the agent startup wait expired",
            },
            {
              id: "cmd-today-failed",
              commandId: "cmd-today-failed",
              content: "today prompt",
              timestamp: today.getTime(),
              state: "failed",
              error: "boot failed",
            },
          ],
          retryQueuedMessage,
        },
      },
    });
    renderComposerWithAuxiliaryBar(contract);

    expect(screen.getByText(expectedDate)).toBeTruthy();
    expect(screen.getByText("The agent did not finish starting up in time.")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "Retry" })[0]!);
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send again" }));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toMatch(/agent's session changed/i);
    });
    expect(screen.getByRole("alert").textContent).not.toContain("idempotency key");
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
