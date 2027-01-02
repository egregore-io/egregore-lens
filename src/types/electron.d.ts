import type * as React from "react";

export type LensInvokeEnvelope<T = unknown> =
  | { __lensInvokeResult: true; value: T }
  | {
      __lensInvokeResult: false;
      code: "BACKEND_TIMEOUT";
      label?: string;
      timeoutMs?: number;
      message: string;
    }
  | {
      // the backend's typed pre-admission refusal for this request.
      __lensInvokeResult: false;
      code: "NOT_ADMITTED";
      label?: string;
      message: string;
    }
  | {
      // Untyped failure carried cleanly across IPC without Electron's remote-method wrapper.
      __lensInvokeResult: false;
      code?: undefined;
      message: string;
    };

export type TerminalRunLanguage = "bash" | "zsh" | "sh" | "shell";

export type TerminalRunResult = { status: "starting" | "submitted" | "busy" | "unknown" };
export type TerminalShellPreparation =
  | { started: false }
  | { started: true; preparationId: string }
  | { needsFolder: true }
  | { preparing: true };
export type TerminalShellPreparationDecision = { endpointId: string; preparationId: string; accept: boolean };

// pop-outs are real OS windows; tabs move between them as plain data.
export type LensWindowTabTransfer = {
  surfaceId: string;
  /** The tab's open input; `input.surfaceId` is the tab's own id. */
  input: Record<string, unknown>;
  /** What the tab's state carriers exported (draft, queue, scroll, surface state). */
  state: Record<string, unknown>;
  terminalEndpointId?: string;
  /** Set by Lens main: the PTY now belongs to the receiving window. */
  handedOff?: boolean;
};
export type LensWindowTarget =
  | { kind: "new"; bounds?: { width: number; height: number; x?: number; y?: number } }
  | { kind: "window"; windowId: string };
export type LensWindowDelivery = {
  requestId: string;
  tabs: LensWindowTabTransfer[];
  fromWindowId?: string;
  /** Adopt the tabs a closed pop-out saved (its renderer could not send them). */
  adoptWindowId?: string;
  /** That pop-out's layout as Lens main mirrored it (used when storage lost it). */
  adoptLayout?: string;
  /** That pop-out is gone: drop its saved layout. */
  forgetWindowId?: string;
};
export type LensWindowSummary = {
  windowId: string;
  kind: "main" | "popout";
  title: string;
  surfaces: Array<Record<string, unknown>>;
};
export type LensWindowInbox = {
  windowId: string | null;
  deliveries: LensWindowDelivery[];
  awaitingTabs?: boolean;
  /** A pop-out's layout as Lens main last mirrored it (pattern fallback). */
  savedLayout?: string;
};

export type LensGraphicsCardOption = {
  id: string;
  label: string;
  shortName: string;
  integrated: boolean;
  vramBytes: number | null;
};

export type LensUpdateAvailableInfo = {
  version: string;
  tag: string;
  name: string;
  prerelease: boolean;
  publishedAt: string | null;
  notes: string;
  assetName: string;
  assetSize: number | null;
};

export type LensUpdateStatus = {
  supported: boolean;
  manualOnly?: boolean;
  installKind: "windows_nsis" | "linux_appimage" | "linux_deb" | "unpackaged" | "unsupported";
  currentVersion: string;
  status:
    | "idle"
    | "checking"
    | "available"
    | "downloading"
    | "verifying"
    | "ready"
    | "installing"
    | "up_to_date"
    | "failed";
  available: LensUpdateAvailableInfo | null;
  progress: {
    bytesDownloaded: number;
    totalBytes: number | null;
    percent: number | null;
  } | null;
  ready: boolean;
  signatureStatus: "verified" | "unsigned_canary" | null;
  error: string | null;
  lastCheckedAt: number | null;
  lastOutcome: {
    kind: "updated" | "failed";
    fromVersion?: string | null;
    toVersion?: string | null;
    targetVersion?: string | null;
    message: string;
  } | null;
};

export type LensUpdateInstallResult = {
  ok: boolean;
  needsConfirmation?: boolean;
  reason?: "agents_working" | "agents_unknown";
  activeAgents?: Array<{ name?: string; agentId?: string; turnActive?: boolean; backgroundTasks?: number }>;
  error?: string;
  status: LensUpdateStatus;
};

export type LensGraphicsStatus = {
  supported: boolean;
  canSelfRestart?: boolean;
  selectedCardId: string;
  appliedCardId: string;
  restartRequired: boolean;
  softwareRendering: boolean;
  activeCardId?: string | null;
  /** Whether that card sits inside the processor; null while it is not known. */
  activeCardIntegrated?: boolean | null;
  activeCardName?: string | null;
  vramUsedBytes?: number | null;
  vramTotalBytes?: number | null;
  vramLabel?: string | null;
  cards: LensGraphicsCardOption[];
  fallbackNotice: {
    cardId?: string;
    cardName: string;
    message: string;
    reason: string;
    forThisStartOnly?: boolean;
    shown: boolean;
  } | null;
  ok?: boolean;
  error?: string | null;
};

export type LensNexusSupervisorStatus = {
  state:
    | "idle"
    | "starting"
    | "healthy"
    | "unhealthy"
    | "restarting"
    | "failed"
    | "older_daemon"
    | "incompatible_store"
    | "version_mismatch"
    | "unbundled"
    | "disabled"
    | "stopped";
  ownership: "none" | "adopted" | "supervised";
  nexusHome: string;
  bundledGatewayUrl?: string | null;
  bundleDir: string | null;
  binaryPath: string | null;
  lensVersion: string | null;
  nexusVersion: string | null;
  expectedNexusVersion: string | null;
  pid: number | null;
  daemonBootId: string | null;
  ownerNotice?: string | null;
  firstStart?: boolean;
  startedAt?: number | null;
  startupAttemptStartedAt?: number | null;
  restartCount: number;
  consecutiveFailures: number;
  lastError: string | null;
  failureDetail?: string | null;
  olderDaemon?: {
    npmManaged?: boolean;
    npmUpdateAvailable?: boolean;
    npmLatestVersion?: string | null;
    updateKind?: "npm" | "bundled" | "appimage" | "manual" | null;
    updateCommand?: string | null;
    servicePath?: string | null;
    pid: number | null;
    detectedVersion: string | null;
    expectedVersion: string | null;
    socketPath: string | null;
    reason: string;
    details: string;
  } | null;
  incompatibleStore?: {
    storePath: string;
    reason: string;
    summary: string;
    details: string;
  } | null;
  restartRefused?: "adopted_external_service";
  lastHealth: {
    ok: boolean;
    checkedAt: string;
    reason: string | null;
  } | null;
  logFilePath: string | null;
};

declare global {
  interface Window {
    lensElectron?: {
      readonly initialAppLoad?: boolean;
      /** Only there when the shared discussions are on. */
      readonly discussions?: {
        readonly localAgentRepliesOnly?: boolean;
        readonly deliveryStates?: boolean;
        onCapabilities?(changed: (caps: { readonly deliveryStates: boolean }) => void): () => void;
        readonly operations: readonly string[];
        call(operation: string, args: unknown[]): Promise<{ ok: true; value: unknown } | { ok: false; kind: string | null; message: string }>;
        watch(subject: import("@/runtime/types/comments").CommentSubjectFilter | null, changed: () => void): () => void;
        boardChanged(id: string | null): void;
        setReplyInstruction?(config: { command: string; line: string } | null): void;
      };
      /** The files of comments, stored on this computer. */
      readonly commentFiles?: {
        readonly limits: Readonly<{ count: number; bytes: number }>;
        call(operation: "create" | "write" | "state" | "retry" | "remove" | "read" | "locate", args: unknown[]): Promise<unknown>;
        onState(told: (id: string, state: import("@/ports/attachments/AttachmentStore").AttachmentState) => void): void;
      };
      /** Only there when core projects over the bridge are active. */
      readonly projects?: {
        readonly operations: readonly string[];
        call(operation: string, args: unknown[]): Promise<{ ok: true; value: unknown } | { ok: false; kind: string | null; message: string }>;
        watch(projectId: string | null, changed: (change?: unknown) => void): () => void;
      };
      readonly coreSettings?: {
        readonly operations: readonly string[];
        call(operation: string, args: unknown[]): Promise<{ ok: true; value: unknown } | { ok: false; kind: string | null; message: string }>;
        watch(scope: { profileId?: string } | null, changed: (event: unknown) => void): () => void;
      };
      /** Local bridge live stream (available when Nexus exposes live.subscribe). */
      readonly connectNexus?: () => Promise<import("@/plugin/lensTransport").Grant | undefined>;
      readonly openNexus?: import("@/plugin/lensTransport").Open;
      readonly retireNexus?: () => void;
      readonly bridgeLive?: {
        status(): Promise<import("@/host/bridgeLive").BridgeLiveStatus>;
        request?(
          method: string,
          params?: Record<string, unknown>,
        ): Promise<import("@/host/bridgeLive").BridgeLiveRequestEnvelope>;
        resetOffsets?(sessionId?: string): void;
        onEvent(listener: (event: import("@/host/bridgeLive").BridgeLiveEvent) => void): () => void;
      };
      draftUnsafe?(key: string, unsafe: boolean): void;
      durableDraftUnsafe?(unsafe: boolean): void;
      invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
      invokeEnvelope?<T>(
        command: string,
        args?: Record<string, unknown>,
      ): Promise<LensInvokeEnvelope<T>>;
      on<T>(event: string, handler: (payload: T) => void): () => void;
      /** Open an http(s) URL in the OS default browser via shell.openExternal. */
      openExternal(url: string): Promise<{ ok: boolean }>;
      /** Open a local file or folder in the OS default application via shell.openPath. */
      openPath?(filePath: string): Promise<{ ok: boolean; path: string }>;
      windowCommand(command: "minimize" | "maximize" | "close"): Promise<void>;
      moveTabsToWindow?(payload: {
        target: LensWindowTarget;
        tabs: LensWindowTabTransfer[];
        closeSource?: boolean;
      }): Promise<{ ok: true; windowId: string; surfaceIds: string[] }>;
      takeWindowInbox?(): Promise<LensWindowInbox>;
      onWindowInbox?(handler: (delivery: LensWindowDelivery) => void): () => void;
      ackWindowInbox?(ack: { requestId: string; ok: boolean; surfaceIds?: string[]; error?: string }): void;
      publishWindow?(snapshot: { title: string; surfaces: Array<Record<string, unknown>> }): Promise<LensWindowSummary[]>;
      saveWindowLayout?(serialized: string): Promise<boolean>;
      onWindowsChanged?(handler: (windows: LensWindowSummary[]) => void): () => void;
      focusWindowTab?(input: { windowId: string; surfaceId: string; openFile?: string }): Promise<boolean>;
      onFocusWindowTab?(handler: (input: { surfaceId?: string; openFile?: string }) => void): () => void;
      focusWindow?(windowId: string): Promise<boolean>;
      closeWindowSelf?(): Promise<boolean>;
      onWindowCloseRequested?(handler: (payload: { windowId?: string }) => void): () => void;
      ackWindowClose?(): void;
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
      supportsChunkedFileUpload?: boolean;
      writeFileAttachment?(input: {
        bytes?: ArrayBuffer;
        file?: Blob;
        mimeType: string;
        name: string;
      }): Promise<string | null>;
      convertFileSrc(filePath: string): string;
      readImageDataUrl(filePath: string, mimeType?: string | null): Promise<string>;
      captureReviewHtml?(input: {filePath: string; dataUrl: string}): Promise<{
        width: number; height: number; image: string;
        targets: {page: number; x: number; y: number; width: number; height: number; key: string; quote?: string; color?: string; background?: string; fontFamily?:string; fontSize?:number; fontWeight?:string}[];
      }>;
      /** Lens serves the mock-up itself; the url is internal to the pane and never shown. */
      mockupOpen?(input: {filePath: string; html?: string; review?: {version: number; sourceHash: string; fileId?: string; projectId?: string | null}}): Promise<{
        token: string; url: string; partition: string; scripts: boolean;
      }>;
      mockupClose?(token: string): Promise<void>;
      /** On the phone: what is chosen on this mock-up, by question; with `change`, after that is saved. */
      mockupChoices?(input: {token: string; change?: {question: string; choice: string; chosen: boolean}}): Promise<Record<string, string>>;
      /** align Electron window background with resolved Lens Appearance. */
      setWindowAppearance?(input: { theme: "light" | "dark"; backgroundColor: string }): Promise<void>;
      /** arm a mock-up webview this window hosts: size reports always, element picks while picking. */
      mockupPick?(input: {
        webContentsId: number; picking: boolean;
        targets?: readonly {key: string; quote?: string}[];
        focusKey?: string;
        /** C47 R: saved text edits a design run board shows (key → text). */
        texts?: readonly {key: string; text: string}[];
        /** Edit (an element) is on: the change set the page previews, and what to select. */
        edit?: {
          on: true; ops: unknown[]; select: {serial: number; selector?: string; key?: string} | null;
          marks: {n: number; selector: string}[]; hot: string | null;
        };
        /** resolved Lens accent, contrast, and scale for the picker overlay only. */
        theme?: { accent: string; onAccent: string; scale: number };
      }): Promise<boolean>;
      onMockupReport?(callback: (report:
        | {webContentsId: number; type: "size"; width: number; height: number; top?: number}
        | {webContentsId: number; type: "anchors"; anchors: {key: string; rect: [number,number,number,number] | null; hidden?: boolean}[]}
        | {
            webContentsId: number; type: "pick"; key: string; label: string; quote: string;
            rect: {x: number; y: number; width: number; height: number};
          }
        | {webContentsId: number; type: "inspect"; info: unknown; failed?: string[]}) => void): () => void;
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
      /** Lens tells `lens:file-changed` {path} while a file is watched. */
      watchFile?(filePath: string, on: boolean): void;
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
      /** False where Lens cannot start the person's own shell: then no way to one is shown. */
      readonly localShells?: boolean;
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
      /** Explicit Shell or Run prepares the exact user Shell without sending a command. */
      terminalPrepareSessionShell?(input: {
        endpointId: string;
        cwd?: string;
      }): Promise<TerminalShellPreparation>;
      terminalFinishSessionShell?(input: TerminalShellPreparationDecision): Promise<boolean>;
      /** Run once in the operator's live session Shell tab; no follow-up input. */
      terminalRunBlock?(input: {
        command: string;
        language: TerminalRunLanguage;
        endpointId: string;
        attachId: string;
      }): Promise<TerminalRunResult>;
      onBrowserAddressShortcut?(callback: (guestId: number) => void): () => void;
      /** Back or forward, pressed inside a website. */
      onBrowserWalkShortcut?(callback: (guestId: number, direction: "back" | "forward") => void): () => void;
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
      /** The person gave this address: it may download one file. Names the guest,
       *  or before its webview is mounted the site's partition. */
      browserTypedAddress?(input: { url: string } & ({ guestId: number } | { partition: string })): Promise<boolean>;
      browserDisposeGuest?(input: {
        identity: string;
        surfaceId: string;
      }): Promise<void>;
      /** bundled, version-locked Nexus runtime supervision status and control. */
      openVendorView?(input: { id: string; kind: string; url: string; bounds: DOMRectInit }): Promise<boolean>;
      resizeVendorView?(input: { id: string; bounds: DOMRectInit }): Promise<boolean>;
      closeVendorView?(id: string): Promise<boolean>;
      onVendorViewStatus?(handler: (event: { id: string; state: "loading" | "loaded" | "failed" }) => void): () => void;
      firstPrograms?(): Promise<Record<string, boolean | null> | null>;
      getNexusStatus?(): Promise<LensNexusSupervisorStatus>;
      checkNexusHealth?(): Promise<LensNexusSupervisorStatus>;
      useBundledNexus?(): Promise<"started" | "cancelled" | "changed" | "unverified" | "stop_failed" | "start_failed">;
      restartNexus?(reason?: string): Promise<LensNexusSupervisorStatus>;
      quitApp?(): Promise<boolean>;
      restartApp?(): Promise<boolean>;
      graphicsGetStatus?(): Promise<LensGraphicsStatus>;
      graphicsSetCard?(cardId: string): Promise<LensGraphicsStatus>;
      graphicsNotifyPainted?(info?: { renderer?: string | null }): Promise<boolean>;
      graphicsAckFallback?(): Promise<boolean>;
      onGraphicsStatus?(callback: (status: LensGraphicsStatus) => void): () => void;
      updateGetStatus?(): Promise<LensUpdateStatus>;
      updateCheck?(): Promise<LensUpdateStatus>;
      updateDownload?(): Promise<LensUpdateStatus>;
      updateInstall?(options?: { force?: boolean }): Promise<LensUpdateInstallResult>;
      updateDismissOutcome?(): Promise<boolean>;
      onUpdateStatus?(callback: (status: LensUpdateStatus) => void): () => void;
      onNexusStatus?(callback: (status: LensNexusSupervisorStatus) => void): () => void;
      /** Fires when the local Python Electron bridge exits unexpectedly so desktop renderers can resubscribe. */
      onBridgeRestarted?(
        callback: (info: {
          epoch?: number;
          pid?: number | null;
          code?: number | null;
          signal?: string | null;
          uptimeMs?: number;
        }) => void,
      ): () => void;
      /** Fires with the first answer of the local backend after requests were left without one. */
      onBridgeAnswers?(callback: () => void): () => void;
      /** Opt-in MessagePort transfer for the dedicated live-stream Web Worker. */
      attachStreamPort?(): void;
      detachStreamPort?(): void;
    };
    /** Mounted browser webviews by `<pane id>:<tab id>` (one tab can be open in two panes). */
    lensBrowserWebviews?: Record<string, {
      goBack?: () => void;
      goForward?: () => void;
      /** Electron resolves when the load finishes and rejects when it fails or is aborted. */
      loadURL?: (url: string) => Promise<void>;
      reload?: () => void;
    }>;
    /** Android WebView WebMessageListener bridge for shell bar appearance sync. */
    lensAppearance?: {
      postMessage(message: string): void;
    };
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
