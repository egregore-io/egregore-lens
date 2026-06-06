export {};

declare global {
  interface Window {
    lensElectron?: {
      invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
      on<T>(event: string, handler: (payload: T) => void): () => void;
      openPaneWindow(args: { paneId: string; title?: string }): Promise<void>;
      windowCommand(command: "minimize" | "maximize" | "close"): Promise<void>;
      pickFolderPath(): Promise<string | null>;
      convertFileSrc(filePath: string): string;
    };
  }
}
