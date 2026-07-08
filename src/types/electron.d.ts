import type {
  ChatPaneBinding,
  SurfaceAssociation,
} from "@/ui/workbench/protocol";
import type * as React from "react";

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
      registerArtifactRoot?(
        scope: "lens" | "project",
        rootPath: string,
      ): Promise<{ scope: "lens" | "project"; root: string; port: number }>;
      artifactUrlForPath?(
        scope: "lens" | "project",
        filePath: string,
      ): Promise<string>;
      listArtifactRoots?(
        scope: "lens" | "project",
      ): Promise<Array<{ scope: "lens" | "project"; root: string; port: number }>>;
      registerLocalhost?(entry: {
        port: number;
        owner: string;
        purpose: string;
        pid?: number | null;
      }): Promise<{
        port: number;
        owner: string;
        purpose: string;
        pid: number | null;
      }>;
      unregisterLocalhost?(port: number): Promise<void>;
      listLocalhost?(): Promise<Array<{
        port: number;
        owner: string;
        purpose: string;
        pid: number | null;
      }>>;
    };
    lensBrowserWebviews?: Record<string, {
      goBack?: () => void;
      goForward?: () => void;
      reload?: () => void;
    }>;
  }

  namespace JSX {
    interface IntrinsicElements {
      webview: React.DetailedHTMLProps<React.HTMLAttributes<HTMLElement>, HTMLElement> & {
        allowpopups?: string;
        partition?: string;
        src?: string;
      };
    }
  }
}
