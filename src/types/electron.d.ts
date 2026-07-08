import type {
  ChatPaneBinding,
  SurfaceAssociation,
} from "@/ui/workbench/protocol";

export {};

declare global {
  interface Window {
    lensElectron?: {
      invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
      on<T>(event: string, handler: (payload: T) => void): () => void;
      openPaneWindow(args: {
        paneId: string;
        title?: string;
        sessionId?: string;
        chatBinding?: ChatPaneBinding;
        params?: Record<string, unknown>;
        associations?: readonly SurfaceAssociation[];
      }): Promise<void>;
      windowCommand(command: "minimize" | "maximize" | "close"): Promise<void>;
      pickFolderPath(): Promise<string | null>;
      pickImageFilePath(): Promise<string | null>;
      getUserHomePath(): Promise<string | null>;
      getPathForFile(file: File): string;
      writeImageAttachment(input: {
        bytes: ArrayBuffer;
        mimeType: string;
        name: string;
      }): Promise<string | null>;
      convertFileSrc(filePath: string): string;
      readImageDataUrl(filePath: string, mimeType?: string | null): Promise<string>;
      readToolImageThumbnail?(filePath: string): Promise<string>;
    };
  }
}
