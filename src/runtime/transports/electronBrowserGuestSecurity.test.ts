import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const {
  BROWSER_GUEST_PARTITION,
  guardBrowserGuestNavigation,
  hardenWebviewAttach,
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
  ) => boolean;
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

  it("pins attached webviews to the hardened browser partition", () => {
    const webPreferences: Record<string, unknown> = {
      preload: "/tmp/preload.js",
      nodeIntegration: true,
      sandbox: false,
    };
    const params: Record<string, unknown> = {
      src: "https://example.com/",
    };

    expect(hardenWebviewAttach(webPreferences, params)).toBe(true);
    expect(params.partition).toBe(BROWSER_GUEST_PARTITION);
    expect("preload" in webPreferences).toBe(false);
    expect(webPreferences.nodeIntegration).toBe(false);
    expect(webPreferences.nodeIntegrationInSubFrames).toBe(false);
    expect(webPreferences.contextIsolation).toBe(true);
    expect(webPreferences.sandbox).toBe(true);
    expect(webPreferences.webSecurity).toBe(true);
    expect(webPreferences.allowRunningInsecureContent).toBe(false);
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
});
