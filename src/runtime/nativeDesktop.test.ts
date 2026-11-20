// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { openNativePaneWindow } from "./nativeDesktop";

const { windows, created, listeners } = vi.hoisted(() => ({
  windows: vi.fn(async () => null), created: vi.fn(), listeners: {} as Record<string, (event: { payload?: string }) => void>,
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  WebviewWindow: class {
    static getByLabel = windows;
    constructor(label: string, options: unknown) { created(label, options); }
    once(name: string, callback: (event: { payload?: string }) => void) { listeners[name] = callback; return Promise.resolve(() => {}); }
  },
}));

const transfer = { surfaceId: "browser-original", snapshot: { tabs: ["first", "second"], activeTabId: "second", draftOpen: true } };

afterEach(() => { delete window.lensElectron; Reflect.deleteProperty(window, "__TAURI_INTERNALS__"); vi.clearAllMocks(); });

describe("native window state transport", () => {
  it("refuses an old Electron bridge before opening or dropping state", async () => {
    const open = vi.fn(async () => undefined);
    window.lensElectron = { openPaneWindow: open } as unknown as NonNullable<Window["lensElectron"]>;
    await expect(openNativePaneWindow({ paneId: "browser", surfaceState: transfer })).rejects.toThrow("Restart Lens");
    expect(open).not.toHaveBeenCalled();
  });
  it("awaits the Electron host load and explicit protocol confirmation", async () => {
    let complete!: (value: { stateTransferVersion: 1 }) => void;
    const open = vi.fn(() => new Promise<{ stateTransferVersion: 1 }>((resolve) => { complete = resolve; }));
    window.lensElectron = { nativePaneStateTransferVersion: 1, openPaneWindow: open } as unknown as NonNullable<Window["lensElectron"]>;
    let done = false;
    const result = openNativePaneWindow({ paneId: "browser", surfaceState: transfer }).then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ surfaceState: transfer }));
    complete({ stateTransferVersion: 1 });
    await result;
    expect(done).toBe(true);
  });
  it("rejects host protocol mismatch and creation/load failure", async () => {
    const open = vi.fn(async () => undefined);
    window.lensElectron = { nativePaneStateTransferVersion: 1, openPaneWindow: open } as unknown as NonNullable<Window["lensElectron"]>;
    await expect(openNativePaneWindow({ paneId: "browser", surfaceState: transfer })).rejects.toThrow("did not confirm");
    open.mockRejectedValueOnce(new Error("load failed"));
    await expect(openNativePaneWindow({ paneId: "browser", surfaceState: transfer })).rejects.toThrow("load failed");
  });
  it("carries the same transient fragment through Tauri and awaits its creation", async () => {
    Reflect.set(window, "__TAURI_INTERNALS__", {});
    let done = false;
    const pending = openNativePaneWindow({ paneId: "browser", surfaceState: transfer }).then(() => { done = true; });
    await vi.waitFor(() => expect(created).toHaveBeenCalled());
    const [label, options] = created.mock.calls[0]!;
    expect(label).toBe("pane-browser-original");
    const url = new URL(options.url, "https://lens.test");
    expect(JSON.parse(new URLSearchParams(url.hash.slice(1)).get("surfaceState")!)).toEqual(transfer);
    expect(url.searchParams.has("surfaceState")).toBe(false);
    expect(done).toBe(false);
    listeners["tauri://created"]!({});
    await pending;
    expect(done).toBe(true);
  });
});
