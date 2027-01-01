import type {
  LensFileAttachmentWriteInput,
  LensImageAttachmentWriteInput,
} from "../LensRuntimeContract";

type Bridge = NonNullable<Window["lensElectron"]>;
export type DesktopCommand = Extract<keyof Bridge, `terminal${string}`>
  | "mockupOpen" | "mockupClose" | "mockupChoices" | "getUserHomePath"
  | "writeFileAttachment" | "writeImageAttachment"
  | "uploadAttachmentStart" | "uploadAttachmentChunk" | "uploadAttachmentFinish" | "uploadAttachmentAbort"
  | "readImageDataUrl" | "readWorkspaceImageDataUrl" | "readToolImageThumbnail";

type DesktopRequest = <T>(command: DesktopCommand, args: Record<string, unknown>) => Promise<T>;

export const MAX_MOBILE_UPLOAD_BYTES = 100 * 1024 * 1024;
const SINGLE_FRAME_UPLOAD_MAX_BYTES = 1024 * 1024;
const DEFAULT_CHUNK_BYTES = 512 * 1024;

// Local PTYs belong to the socket. Their handles cannot follow a reconnect.
const terminals = new Set<string>();

function assertAttached(attachId: string) {
  if (!terminals.has(attachId)) throw new Error("Terminal disconnected. Reopen the terminal to continue.");
}

export function retireTerminals(emit: (event: string, payload: unknown) => void) {
  const retired = [...terminals];
  terminals.clear();
  for (const attachId of retired) emit("terminal:frame", { kind: "exit", attachId });
}

function formatUploadSizeMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}

function tooLargeMessage(name: string, bytes: number): string {
  const label = name.trim();
  const prefix = label ? `"${label}" is too large` : "File is too large";
  return `${prefix} (${formatUploadSizeMb(bytes)}). Uploads are limited to 100 MB.`;
}

function encode(bytes: ArrayBuffer): string {
  const data = new Uint8Array(bytes);
  // Whole base64 triplets so only the final chunk has padding.
  const chunk = 3 * 4096;
  let result = "";
  for (let i = 0; i < data.length; i += chunk) {
    result += btoa(String.fromCharCode(...data.subarray(i, i + chunk)));
  }
  return result;
}

function selectFile(image: boolean): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    if (image) input.accept = "image/*";
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.oncancel = () => resolve(null);
    input.click();
  });
}

/** Keep the existing image, desktop and C18 terminal consumers on one adapter.
 * No file:// paths, native dialogs or guest webviews exist in this renderer. */
export function mobileDesktop(
  request: DesktopRequest,
  whileConnected: <T>(save: () => Promise<T>) => Promise<T> = save => save(),
): Omit<Bridge, "invoke" | "invokeEnvelope" | "on"> {
  async function upload(
    image: boolean,
    input: LensFileAttachmentWriteInput | LensImageAttachmentWriteInput,
  ): Promise<string> {
    const { name, mimeType } = input;
    const file = "file" in input ? input.file : undefined;
    const bytes = input.bytes;
    const size = file ? file.size : bytes ? bytes.byteLength : 0;
    if (size <= 0) {
      throw new Error("Expected a non-empty file attachment.");
    }
    if (size > MAX_MOBILE_UPLOAD_BYTES) {
      throw new Error(tooLargeMessage(name, size));
    }

    if (size <= SINGLE_FRAME_UPLOAD_MAX_BYTES) {
      const buffer = bytes ?? await file!.arrayBuffer();
      return request<string>(image ? "writeImageAttachment" : "writeFileAttachment", {
        name,
        mimeType,
        base64: encode(buffer),
      });
    }

    const started = await request<{ uploadId: string; chunkSize?: number; maxBytes?: number }>(
      "uploadAttachmentStart",
      { name, mimeType, size, image },
    );
    const uploadId = started.uploadId;
    const chunkSize =
      typeof started.chunkSize === "number" && started.chunkSize > 0
        ? Math.min(started.chunkSize, 4 * 1024 * 1024)
        : DEFAULT_CHUNK_BYTES;

    try {
      let offset = 0;
      while (offset < size) {
        const end = Math.min(size, offset + chunkSize);
        const sliceBuffer = file
          ? await file.slice(offset, end).arrayBuffer()
          : bytes!.slice(offset, end);
        await request<{ received: number }>("uploadAttachmentChunk", {
          uploadId,
          offset,
          base64: encode(sliceBuffer),
        });
        offset = end;
      }
      return await request<string>("uploadAttachmentFinish", { uploadId });
    } catch (error) {
      await request<void>("uploadAttachmentAbort", { uploadId }).catch(() => undefined);
      throw error;
    }
  }

  async function pick(image: boolean) {
    const file = await selectFile(image);
    if (!file) return null;
    if (file.size > MAX_MOBILE_UPLOAD_BYTES) {
      throw new Error(tooLargeMessage(file.name, file.size));
    }
    return whileConnected(() => upload(image, { file, name: file.name, mimeType: file.type }));
  }

  return {
    mockupOpen: input => request("mockupOpen", input),
    mockupChoices: input => request("mockupChoices", input),
    mockupClose: token => request<void>("mockupClose", { token }).catch(() => undefined),
    async openExternal(url) {
      const target = new URL(url);
      if (target.protocol !== "https:" && target.protocol !== "http:") throw new Error("Expected a web URL.");
      window.open(target.href, "_blank", "noopener,noreferrer");
      return { ok: true };
    },
    async windowCommand(command) {
      if (command === "close") window.close();
    },
    pickFolderPath: async () => null,
    pickFilePath: () => pick(false),
    pickImageFilePath: () => pick(true),
    getPathForFile: () => "",
    convertFileSrc: () => "",
    getUserHomePath: () => request("getUserHomePath", {}),
    writeImageAttachment: async (input) => whileConnected(() => upload(true, input)),
    supportsChunkedFileUpload: true,
    writeFileAttachment: async (input) => whileConnected(() => upload(false, input)),
    readImageDataUrl: (filePath, mimeType) => request("readImageDataUrl", { filePath, mimeType }),
    readWorkspaceImageDataUrl: (filePath) => request("readWorkspaceImageDataUrl", { filePath }),
    readToolImageThumbnail: (filePath, expectedPath, projectId) =>
      request("readToolImageThumbnail", { filePath, expectedPath, projectId }),
    async terminalAttach(input) {
      const attached = await request<{ attachId: string }>("terminalAttach", input);
      terminals.add(attached.attachId);
      return attached;
    },
    async terminalInput(attachId, data) {
      assertAttached(attachId);
      return request("terminalInput", { attachId, data });
    },
    async terminalResize(attachId, cols, rows) {
      assertAttached(attachId);
      return request("terminalResize", { attachId, cols, rows });
    },
    async terminalDetach(attachId) {
      if (terminals.delete(attachId)) await request("terminalDetach", { attachId });
    },
    terminalClose: (endpointId) => request("terminalClose", { endpointId }),
    terminalPrepareSessionShell: (input) => request("terminalPrepareSessionShell", input),
    terminalFinishSessionShell: (input) => request("terminalFinishSessionShell", input),
    async terminalRunBlock(input) {
      assertAttached(input.attachId);
      return request("terminalRunBlock", input);
    },
  };
}
