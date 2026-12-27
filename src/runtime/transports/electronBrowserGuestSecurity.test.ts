import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const {
  BROWSER_GUEST_PARTITION,
  guardBrowserGuestNavigation,
  hardenWebviewAttach,
  installBrowserGuestSecurity,
  isAllowedBrowserGuestUrl,
} = require("../../../electron/browserGuestSecurity.cjs") as {
  BROWSER_GUEST_PARTITION: string;
  guardBrowserGuestNavigation: (
    event: { preventDefault: () => void },
    url: string,
  ) => boolean;
  hardenWebviewAttach: (
    webPreferences: Record<string, unknown>,
    params: Record<string, unknown>,
    options?: { isKnownPartition?: (partition: string) => boolean },
  ) => boolean;
  installBrowserGuestSecurity: (
    win: {
      webContents?: {
        on: (event: string, handler: (...args: unknown[]) => void) => void;
      };
    },
    electronSession: {
      fromPartition: (partition: string) => {
        setPermissionRequestHandler: (
          handler: (
            webContents: unknown,
            permission: string,
            callback: (allowed: boolean) => void,
          ) => void,
        ) => void;
        setPermissionCheckHandler?: (handler: () => boolean) => void;
      };
    },
    options?: { isKnownPartition?: (partition: string) => boolean },
  ) => void;
  isAllowedBrowserGuestUrl: (url: string) => boolean;
};

describe("Electron browser guest security", () => {
  it("allows only http and https browser guest URLs", () => {
    expect(isAllowedBrowserGuestUrl("https://example.com/")).toBe(true);
    expect(isAllowedBrowserGuestUrl("http://127.0.0.1:3000/")).toBe(true);
    expect(isAllowedBrowserGuestUrl("file:///tmp/index.html")).toBe(false);
    expect(isAllowedBrowserGuestUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedBrowserGuestUrl("")).toBe(false);
  });

  it("preserves only host-issued browser guest partitions on attached webviews", () => {
    const webPreferences: Record<string, unknown> = {
      preload: "/tmp/preload.js",
      nodeIntegration: true,
      sandbox: false,
    };
    const params: Record<string, unknown> = {
      src: "https://example.com/",
      partition: "persist:lens-browser:host-issued",
    };

    expect(
      hardenWebviewAttach(webPreferences, params, {
        isKnownPartition: (partition) => partition === "persist:lens-browser:host-issued",
      }),
    ).toBe(true);
    expect(params.partition).toBe("persist:lens-browser:host-issued");
    expect("preload" in webPreferences).toBe(false);
    expect(webPreferences.nodeIntegration).toBe(false);
    expect(webPreferences.nodeIntegrationInSubFrames).toBe(false);
    expect(webPreferences.contextIsolation).toBe(true);
    expect(webPreferences.sandbox).toBe(true);
    expect(webPreferences.webSecurity).toBe(true);
    expect(webPreferences.allowRunningInsecureContent).toBe(false);
  });

  it("rejects renderer-chosen browser guest partitions", () => {
    const params: Record<string, unknown> = {
      src: "https://example.com/",
      partition: BROWSER_GUEST_PARTITION,
    };

    expect(
      hardenWebviewAttach({}, params, {
        isKnownPartition: () => false,
      }),
    ).toBe(false);
  });

  it("rejects unsafe attached webview sources and navigation", () => {
    const webPreferences: Record<string, unknown> = {};
    const params: Record<string, unknown> = { src: "file:///tmp/index.html" };
    const event = {
      preventDefaultCalled: false,
      preventDefault() {
        this.preventDefaultCalled = true;
      },
    };

    expect(hardenWebviewAttach(webPreferences, params)).toBe(false);
    expect(guardBrowserGuestNavigation(event, "file:///tmp/index.html")).toBe(false);
    expect(event.preventDefaultCalled).toBe(true);
  });

  it("installs default-deny permission handlers for the browser guest partition", () => {
    const requestHandlers: PermissionRequestHandler[] = [];
    const checkHandlers: PermissionCheckHandler[] = [];
    const electronSession = {
      fromPartition(partition: string) {
        expect(partition).toBe(BROWSER_GUEST_PARTITION);
        return {
          setPermissionRequestHandler(handler: PermissionRequestHandler) {
            requestHandlers.push(handler);
          },
          setPermissionCheckHandler(handler: PermissionCheckHandler) {
            checkHandlers.push(handler);
          },
        };
      },
    };
    const win = {
      webContents: {
        on() {},
      },
    };

    installBrowserGuestSecurity(win, electronSession, {
      isKnownPartition: (partition: string) => partition === "persist:lens-browser:known",
    });

    let requested = true;
    requestHandlers[0]?.({}, "media", (allowed: boolean) => {
      requested = allowed;
    });
    expect(requested).toBe(false);
    expect(checkHandlers[0]?.()).toBe(false);
  });

  it("prevents unsafe webview attachment and denies guest popups", () => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const electronSession = {
      fromPartition() {
        return {
          setPermissionRequestHandler() {},
          setPermissionCheckHandler() {},
        };
      },
    };
    const win = {
      webContents: {
        on(event: string, handler: (...args: unknown[]) => void) {
          handlers.set(event, handler);
        },
      },
    };

    installBrowserGuestSecurity(win, electronSession);

    const attachEvent = {
      preventDefaultCalled: false,
      preventDefault() {
        this.preventDefaultCalled = true;
      },
    };
    handlers.get("will-attach-webview")?.(
      attachEvent,
      {},
      { src: "file:///tmp/index.html", partition: "persist:lens-browser:known" },
    );
    expect(attachEvent.preventDefaultCalled).toBe(true);

    const guestHandlers: string[] = [];
    const guestContents = {
      isDestroyed: () => false,
      on(event: string) {
        guestHandlers.push(event);
      },
      setWindowOpenHandler() {
        return { action: "deny" };
      },
    };
    handlers.get("did-attach-webview")?.({}, guestContents);
    expect(guestHandlers).toEqual(["will-navigate", "will-frame-navigate", "will-redirect", "will-attach-webview"]);
    expect(guestContents.setWindowOpenHandler()).toEqual({ action: "deny" });
  });
});

type PermissionRequestHandler = (
  webContents: unknown,
  permission: string,
  callback: (allowed: boolean) => void,
) => void;

type PermissionCheckHandler = () => boolean;
