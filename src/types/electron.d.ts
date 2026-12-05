import type * as React from "react";

export type LensInvokeEnvelope<T = unknown> =
  | { __lensInvokeResult: true; value: T }
  | {
      __lensInvokeResult: false;
      code: "BACKEND_TIMEOUT";
      label?: string;
      timeoutMs?: number;
      message: string;
    };

export type TerminalRunLanguage = "bash" | "zsh" | "sh" | "shell";

export type TerminalRunApproval =
  | { status: "approved"; approvalId: string }
  | { status: "cancelled" };

export type TerminalRunStageResult = { status: "staged" | "busy" | "unknown" };

declare global {
  interface Window {
    lensElectron?: {
      invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
      invokeEnvelope?<T>(
        command: string,
        args?: Record<string, unknown>,
      ): Promise<LensInvokeEnvelope<T>>;
      on<T>(event: string, handler: (payload: T) => void): () => void;
      /** Open an http(s) URL in the OS default browser (the explicit
       * "Open external" affordance; in-app browser is the default). */
      openExternal(url: string): Promise<{ ok: boolean }>;
      windowCommand(command: "minimize" | "maximize" | "close"): Promise<void>;
      pickFolderPath(): Promise<string | null>;
      pickFilePath?(): Promise<string | null>;
      createLocalFile?(startDirectory?: string): Promise<import("@/runtime/LensRuntimeContract").LensCreateLocalFileResult>;
      pickImageFilePath(): Promise<string | null>;
      getUserHomePath(): Promise<string | null>;
      /** Commit this window's localStorage to disk now (it is otherwise written seconds later). */
      flushStorage?(): Promise<boolean>;
      getPathForFile(file: File): string;
      writeImageAttachment(input: {
        bytes: ArrayBuffer;
        mimeType: string;
        name: string;
      }): Promise<string | null>;
      convertFileSrc(filePath: string): string;
      readImageDataUrl(filePath: string, mimeType?: string | null): Promise<string>;
      captureReviewHtml?(input: {filePath: string; dataUrl: string}): Promise<{
        width: number; height: number; image: string;
        targets: {page: number; x: number; y: number; width: number; height: number; key: string; quote?: string; color?: string; background?: string; fontFamily?:string; fontSize?:number; fontWeight?:string}[];
      }>;
      /** T-332: Lens serves the mock-up itself; the url is internal to the pane and never shown. */
      mockupOpen?(input: {filePath: string; html?: string}): Promise<{
        token: string; url: string; partition: string; scripts: boolean;
      }>;
      mockupClose?(token: string): Promise<void>;
      /** T-332: arm a mock-up webview this window hosts: size reports always, element picks while picking. */
      mockupPick?(input: {webContentsId: number; picking: boolean}): Promise<boolean>;
      onMockupReport?(callback: (report:
        | {webContentsId: number; type: "size"; width: number; height: number}
        | {
            webContentsId: number; type: "pick"; key: string; label: string; quote: string;
            rect: {x: number; y: number; width: number; height: number};
          }) => void): () => void;
      exportSlidesPdf?(input: {
        html: string;
        defaultFileName?: string;
      }): Promise<
        | { saved: true; path: string }
        | { saved: false; canceled: true }
      >;
      readWorkspaceImageDataUrl?(filePath: string): Promise<string>;
      readToolImageThumbnail?(filePath: string, expectedPath?: string, projectId?: string): Promise<string>;
      registerArtifactRoot?(
        scope: "lens" | "project",
        rootPath: string,
        options?: { mode?: "all" | "images"; imagesOnly?: boolean },
      ): Promise<{ scope: "lens" | "project"; root: string; port: number; mode?: "all" | "images" }>;
      artifactUrlForPath?(
        scope: "lens" | "project",
        filePath: string,
        rootPath?: string,
        options?: { mode?: "all" | "images"; imagesOnly?: boolean },
      ): Promise<string>;
      listArtifactRoots?(
        scope: "lens" | "project",
      ): Promise<Array<{ scope: "lens" | "project"; root: string; port: number; mode?: "all" | "images" }>>;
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
      /**
       * Attach to a local shell (create on miss for standalone shells only). Lens main
       * resolves the program, argv and env; `user-shell-import` remains reserved.
       */
      terminalAttach?(
        input: { endpointId: string; cols?: number; rows?: number } & (
          | { profile: "user-shell"; cwd?: string; operatorDrawer?: true }
          | { profile: "user-shell-import"; importToken: string }
        ),
      ): Promise<{ attachId: string }>;
      terminalInput?(attachId: string, data: string): Promise<void>;
      terminalResize?(attachId: string, cols: number, rows: number): Promise<void>;
      terminalDetach?(attachId: string): Promise<void>;
      terminalClose?(endpointId: string): Promise<void>;
      /** Explicit Run prepares the exact user Shell; never stages or enters command text. */
      terminalPrepareSessionShell?(input: {
        endpointId: string;
        cwd?: string;
      }): Promise<{ started: boolean }>;
      /** Native confirmation bound to the operator's existing Shell drawer prompt. */
      terminalApproveRun?(input: {
        command: string;
        language: TerminalRunLanguage;
        endpointId: string;
      }): Promise<TerminalRunApproval>;
      /** Stage the approved command once; the operator presses Enter in Shell. */
      terminalStageRun?(approvalId: string): Promise<TerminalRunStageResult>;
      browserResolveGuest?(input: {
        surfaceId: string;
        binding: {
          guest: {
            source:
              | { kind: "url"; url: string }
              | { kind: "artifact"; scope: "lens" | "project"; path: string };
            allowlistScope: string;
            agentDrivable?: boolean;
          };
        };
      }): Promise<{ identity: string; partition: string }>;
      browserDisposeGuest?(input: {
        identity: string;
        surfaceId: string;
      }): Promise<void>;
    };
    /** Mounted browser webviews by `<pane id>:<tab id>` (one tab can be open in two panes). */
    lensBrowserWebviews?: Record<string, {
      goBack?: () => void;
      goForward?: () => void;
      /** Electron resolves when the load finishes and rejects when it fails or is aborted. */
      loadURL?: (url: string) => Promise<void>;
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
