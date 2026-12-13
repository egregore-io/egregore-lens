import type { LensImageAttachmentWriteInput } from "../LensRuntimeContract";

type Bridge = NonNullable<Window["lensElectron"]>;
export type DesktopCommand = Extract<keyof Bridge, `terminal${string}`>
  | "mockupOpen" | "mockupClose" | "getUserHomePath" | "writeFileAttachment" | "writeImageAttachment"
  | "readImageDataUrl" | "readWorkspaceImageDataUrl" | "readToolImageThumbnail";

type DesktopRequest = <T>(command: DesktopCommand, args: Record<string, unknown>) => Promise<T>;
const MAX_FILE_BYTES = 20 * 1024 * 1024;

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

function encode(bytes: ArrayBuffer): string {
  if (bytes.byteLength > MAX_FILE_BYTES) throw new Error("Lens uploads are limited to 20 MiB.");
  const data = new Uint8Array(bytes);
  // Whole base64 triplets so only the final chunk has padding.
  const chunk = 3 * 8192;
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
export function mobileDesktop(request: DesktopRequest): Omit<Bridge, "invoke" | "invokeEnvelope" | "on"> {
  const upload = (image: boolean, { bytes, name, mimeType }: LensImageAttachmentWriteInput) =>
    request<string>(image ? "writeImageAttachment" : "writeFileAttachment", { name, mimeType, base64: encode(bytes) });

  async function pick(image: boolean) {
    const file = await selectFile(image);
    if (!file) return null;
    if (file.size > MAX_FILE_BYTES) throw new Error("Lens uploads are limited to 20 MiB.");
    return upload(image, { bytes: await file.arrayBuffer(), name: file.name, mimeType: file.type });
  }

  return {
    mockupOpen: input => request("mockupOpen", input),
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
    writeImageAttachment: async (input) => upload(true, input),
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
