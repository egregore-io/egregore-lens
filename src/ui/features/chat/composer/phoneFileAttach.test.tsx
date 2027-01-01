// @vitest-environment jsdom
import {
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LensRuntimeProvider, createTestRuntime } from "@/runtime";
import { ChatContractProvider } from "@/ui/features/chat/chatContractContext";
import { ComposerInput } from "@/ui/features/chat/composer/ComposerInput";
import {
  buildChatContract,
  createUnavailableChatAddOns,
  type ChatContract,
} from "@/ui/workbench/contracts";
import type { ChatMediaAttachment } from "@/ports/chat/ChatPort";

const { mockCompressImageForAttachment, mockSurfaceUserActionError } =
  vi.hoisted(() => ({
    mockCompressImageForAttachment: vi.fn(),
    mockSurfaceUserActionError: vi.fn(),
  }));

vi.mock("@/runtime/mobile", () => ({
  getMobileConnectionStatus: () => "connected",
  subscribeMobileConnection: () => () => {},
}));

vi.mock("@/ui/features/chat/attachments/imageCompression", () => ({
  compressImageForAttachment: (...args: unknown[]) =>
    mockCompressImageForAttachment(...args),
}));

vi.mock("@/stores/userActions", async () => {
  const actual = await vi.importActual<typeof import("@/stores/userActions")>(
    "@/stores/userActions",
  );
  return {
    ...actual,
    surfaceUserActionError: (...args: unknown[]) =>
      mockSurfaceUserActionError(...args),
  };
});

function createSizedFile(name: string, size: number, type: string): File {
  const file = new File(["sample"], name, { type });
  Object.defineProperty(file, "size", { value: size, configurable: true });
  return file;
}

function makeContract(
  onSubmit: (input: { text: string; attachments?: ChatMediaAttachment[] }) => void,
): ChatContract {
  return buildChatContract({
    core: {
      identity: {
        chatId: "phone-file-attach-test",
        scope: "primary",
      },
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
        placeholder: "Message Agent…",
        submit: async (input) => {
          onSubmit(input);
        },
      },
      lifecycle: {
        status: "ready",
        ready: true,
        inFlight: false,
        bootError: null,
        activeSessionMeta: null,
      },
    },
    addOns: {
      ...createUnavailableChatAddOns("test"),
      attachments: {
        available: true,
        kinds: ["image", "file"],
      },
    },
  });
}

describe("Composer non-image file attachments (phone picker & desktop drag-and-drop)", () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    vi.clearAllMocks();
    URL.createObjectURL = vi.fn(() => "blob:preview-image");
    URL.revokeObjectURL = vi.fn();
    mockCompressImageForAttachment.mockImplementation(async (file: File) => ({
      blob: new Blob(["compressed-png"], { type: "image/png" }),
      bytes: 2048,
      compressed: true,
      mimeType: "image/png",
      name: file.name,
      originalBytes: file.size || 4096,
    }));
  });

  afterEach(() => {
    cleanup();
    document.documentElement.removeAttribute("data-lens-mobile");
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it("phone picker exposes all file types, attaches an 18 MB .m4a and a PDF, keeps image compression, and rejects >100 MB clearly", async () => {
    document.documentElement.setAttribute("data-lens-mobile", "true");
    const submitted: Array<{ text: string; attachments?: ChatMediaAttachment[] }> = [];
    const writeFileAttachment = vi.fn(async (input: { name: string }) => {
      return `/tmp/mobile/${input.name}`;
    });
    const writeImageAttachment = vi.fn(async (input: { name: string }) => {
      return `/tmp/mobile/${input.name}`;
    });
    const runtime = createTestRuntime({
      windows: {
        pickFolderPath: async () => undefined,
        pickFilePath: async () => undefined,
        pickImageFilePath: async () => undefined,
        getPathForFile: () => null,
        writeImageAttachment,
        writeFileAttachment,
        runNativeWindowCommand: async () => {},
      },
    });
    const contract = makeContract((input) => submitted.push(input));

    render(
      <LensRuntimeProvider runtime={runtime}>
        <ChatContractProvider contract={contract}>
          <ComposerInput />
        </ChatContractProvider>
      </LensRuntimeProvider>,
    );

    const fileInput = screen.getByLabelText("Choose attachment") as HTMLInputElement;
    // Critical: no image-only accept filter so .m4a and .pdf are visible on Android/iOS.
    expect(fileInput.getAttribute("accept")).toBeNull();

    // 1) Attach an 18 MB .m4a audio recording
    const m4a = createSizedFile("interview.m4a", 18 * 1024 * 1024, "audio/mp4");
    fireEvent.change(fileInput, { target: { files: [m4a] } });

    await waitFor(() => {
      expect(screen.getByText("interview.m4a")).toBeTruthy();
    });
    expect(screen.getByText("18 MB · M4A")).toBeTruthy();
    expect(writeFileAttachment).toHaveBeenCalledWith(
      expect.objectContaining({
        file: m4a,
        name: "interview.m4a",
        mimeType: "audio/mp4",
      }),
    );

    // 2) Attach a 2.4 MB PDF
    const pdf = createSizedFile("architecture.pdf", 2_516_582, "application/pdf");
    fireEvent.change(fileInput, { target: { files: [pdf] } });

    await waitFor(() => {
      expect(screen.getByText("architecture.pdf")).toBeTruthy();
    });
    expect(screen.getByText("2.4 MB · PDF")).toBeTruthy();

    // 3) Attach an image: keeps compression & preview thumbnail
    const png = new File(["raw-png"], "diagram.png", { type: "image/png" });
    fireEvent.change(fileInput, { target: { files: [png] } });

    await waitFor(() => {
      expect(screen.getByText("diagram.png")).toBeTruthy();
    });
    expect(mockCompressImageForAttachment).toHaveBeenCalled();
    expect(document.querySelector("img.lens-composer-attachment-thumb")).toBeTruthy();

    // 4) Reject a file larger than 100 MB with a clear message before uploading
    const writeCallsBefore = writeFileAttachment.mock.calls.length;
    const huge = createSizedFile("raw-lecture.m4a", 105 * 1024 * 1024, "audio/mp4");
    fireEvent.change(fileInput, { target: { files: [huge] } });

    await waitFor(() => {
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("raw-lecture.m4a");
      expect(alert.textContent).toContain("100 MB");
    });
    expect(writeFileAttachment).toHaveBeenCalledTimes(writeCallsBefore);

    // 5) Submit all 3 valid attachments
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(submitted).toHaveLength(1);
    });
    expect(submitted[0]?.attachments).toEqual([
      expect.objectContaining({
        media_kind: "file",
        label: "interview.m4a",
        mime_type: "audio/mp4",
        bytes: 18 * 1024 * 1024,
        path: "/tmp/mobile/interview.m4a",
      }),
      expect.objectContaining({
        media_kind: "file",
        label: "architecture.pdf",
        mime_type: "application/pdf",
        bytes: 2_516_582,
        path: "/tmp/mobile/architecture.pdf",
      }),
      expect.objectContaining({
        media_kind: "image",
        label: "diagram.png",
        mime_type: "image/png",
        path: "/tmp/mobile/diagram.png",
      }),
    ]);
  });

  it("desktop drag-and-drop attaches .m4a, .pdf, and .png directly from local paths", async () => {
    const submitted: Array<{ text: string; attachments?: ChatMediaAttachment[] }> = [];
    const writeFileAttachment = vi.fn();
    const writeImageAttachment = vi.fn(async (input: { name: string }) => {
      return `/tmp/thumbs/${input.name}`;
    });
    const runtime = createTestRuntime({
      windows: {
        pickFolderPath: async () => undefined,
        pickFilePath: async () => undefined,
        pickImageFilePath: async () => undefined,
        getPathForFile: (file: File) => `/Users/host/Desktop/${file.name}`,
        writeImageAttachment,
        writeFileAttachment,
        runNativeWindowCommand: async () => {},
      },
    });
    const contract = makeContract((input) => submitted.push(input));

    render(
      <LensRuntimeProvider runtime={runtime}>
        <ChatContractProvider contract={contract}>
          <ComposerInput />
        </ChatContractProvider>
      </LensRuntimeProvider>,
    );

    const textarea = screen.getByPlaceholderText("Message Agent…");
    const m4a = createSizedFile("recording.m4a", 18 * 1024 * 1024, "audio/mp4");
    const pdf = createSizedFile("handout.pdf", 1_048_576, "application/pdf");
    const png = new File(["img"], "board.png", { type: "image/png" });

    const dragOver = createEvent.dragOver(textarea, {
      dataTransfer: {
        files: [m4a, pdf, png],
        items: [
          { kind: "file", type: "audio/mp4", getAsFile: () => m4a },
          { kind: "file", type: "application/pdf", getAsFile: () => pdf },
          { kind: "file", type: "image/png", getAsFile: () => png },
        ],
        types: ["Files"],
      },
    });
    fireEvent(textarea, dragOver);
    expect(dragOver.defaultPrevented).toBe(true);

    fireEvent.drop(textarea, {
      dataTransfer: {
        files: [m4a, pdf, png],
        items: [
          { kind: "file", type: "audio/mp4", getAsFile: () => m4a },
          { kind: "file", type: "application/pdf", getAsFile: () => pdf },
          { kind: "file", type: "image/png", getAsFile: () => png },
        ],
        types: ["Files"],
      },
    });

    await waitFor(() => {
      expect(screen.getByText("recording.m4a")).toBeTruthy();
      expect(screen.getByText("handout.pdf")).toBeTruthy();
      expect(screen.getByText("board.png")).toBeTruthy();
    });

    await waitFor(() => expect(document.querySelector(".lens-lands")).toBeNull());
    // Desktop drag-and-drop uses original local paths without copying non-image files
    expect(writeFileAttachment).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(submitted).toHaveLength(1);
    });
    expect(submitted[0]?.attachments).toEqual([
      expect.objectContaining({
        media_kind: "file",
        label: "recording.m4a",
        path: "/Users/host/Desktop/recording.m4a",
        original_path: "/Users/host/Desktop/recording.m4a",
      }),
      expect.objectContaining({
        media_kind: "file",
        label: "handout.pdf",
        path: "/Users/host/Desktop/handout.pdf",
        original_path: "/Users/host/Desktop/handout.pdf",
      }),
      expect.objectContaining({
        media_kind: "image",
        label: "board.png",
        path: "/Users/host/Desktop/board.png",
        original_path: "/Users/host/Desktop/board.png",
      }),
    ]);
  });
});
