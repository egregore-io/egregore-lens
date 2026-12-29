// @vitest-environment jsdom
// (shared window handling): what each OS window runs. It takes the tabs Lens main delivers and
// acknowledges them; focuses a tab another window asked for; a pop-out returns every tab
// to the main window when closed, and closes itself once it holds nothing.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports";
import type { LensWindowDelivery } from "@/types/electron";
import { installLensRuntime, LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { resetOsWindowsForTests } from "@/stores/workbench/windows/osWindows";
import { windowTabIds, type SurfaceOpenInput } from "@/ui/workbench/protocol";
import { EXEMPT_PANE_TAB_OPEN } from "@/ui/workbench/contracts/conformanceGate";
import { useOsWindowHost } from "./useOsWindowHost";
import { WorkbenchShell } from "@/ui/workbench/chrome/WorkbenchShell";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { serializeLayout } from "@/stores/workbench/layout/persistence";
import { buildEscapeCoordinator } from "@/ui/workbench/overlays/escapeCoordinator";
import { adoptTab, createIdFactory, createPopoutLayout } from "@/ui/workbench/protocol";

const POPOUT = "popout-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const architect: SurfaceOpenInput = { kind: "chat", sessionId: "s-tech", title: "Tech", navProvenance: EXEMPT_PANE_TAB_OPEN };

type Api = Record<string, ReturnType<typeof vi.fn>>;

function electronStub(inbox: { deliveries: LensWindowDelivery[]; awaitingTabs?: boolean }) {
  const handlers: Record<string, ((payload: unknown) => void) | undefined> = {};
  const api: Api = {
    moveTabsToWindow: vi.fn(async () => ({ ok: true, windowId: "main", surfaceIds: [] })),
    takeWindowInbox: vi.fn(async () => ({ windowId: POPOUT, ...inbox })),
    ackWindowInbox: vi.fn(),
    publishWindow: vi.fn(async () => []),
    focusWindow: vi.fn(async () => true),
    closeWindowSelf: vi.fn(async () => true),
    ackWindowClose: vi.fn(),
    onWindowInbox: vi.fn((handler) => { handlers.inbox = handler; return () => {}; }),
    onFocusWindowTab: vi.fn((handler) => { handlers.focus = handler; return () => {}; }),
    onWindowsChanged: vi.fn(() => () => {}),
    onWindowCloseRequested: vi.fn((handler) => { handlers.close = handler; return () => {}; }),
    on: vi.fn(() => () => {}),
    invoke: vi.fn(async () => undefined),
  };
  vi.stubGlobal("lensElectron", api);
  return { api, handlers };
}

function mountWindow(windowId: string) {
  installLensRuntime(createTestRuntime());
  let port!: LayoutPort;
  function Host() {
    port = useLayoutPort();
    useOsWindowHost(port);
    return null;
  }
  render(
    <WorkbenchEngineProvider>
      <LayoutStoreProvider windowId={windowId}>
        <Host />
      </LayoutStoreProvider>
    </WorkbenchEngineProvider>,
  );
  return () => port;
}

async function flush() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  cleanup();
  resetOsWindowsForTests();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("an OS window's part in the window model", () => {
  it("a new pop-out takes the tabs waiting for it, acknowledges them, and does not close while it waits", async () => {
    const delivery: LensWindowDelivery = {
      requestId: "tabs-1",
      tabs: [{ surfaceId: "surface-tech", input: { ...architect, surfaceId: "surface-tech" }, state: {} }],
    };
    const { api } = electronStub({ deliveries: [delivery], awaitingTabs: true });
    const port = mountWindow(POPOUT);
    await flush();
    expect(windowTabIds(port().state)).toEqual(["surface-tech"]);
    expect(api.ackWindowInbox).toHaveBeenCalledWith({ requestId: "tabs-1", ok: true, surfaceIds: ["surface-tech"] });
    expect(api.closeWindowSelf).not.toHaveBeenCalled();
  });

  it("an empty pop-out that expects nothing closes itself; one awaiting its first tabs does not", async () => {
    const waiting = electronStub({ deliveries: [], awaitingTabs: true });
    mountWindow(POPOUT);
    await flush();
    expect(waiting.api.closeWindowSelf).not.toHaveBeenCalled();
    cleanup();
    const empty = electronStub({ deliveries: [] });
    mountWindow(POPOUT);
    await flush();
    expect(empty.api.closeWindowSelf).toHaveBeenCalledTimes(1);
  });

  it("the main window never closes itself when it holds nothing", async () => {
    const { api } = electronStub({ deliveries: [] });
    mountWindow("main");
    await flush();
    expect(api.closeWindowSelf).not.toHaveBeenCalled();
  });

  it("closing a pop-out moves every tab, with its state, back to the main window", async () => {
    const delivery: LensWindowDelivery = {
      requestId: "tabs-1",
      tabs: [{ surfaceId: "surface-tech", input: { ...architect, surfaceId: "surface-tech" }, state: {} }],
    };
    const { api, handlers } = electronStub({ deliveries: [delivery], awaitingTabs: true });
    mountWindow(POPOUT);
    await flush();
    await act(async () => { handlers.close?.({ windowId: POPOUT }); });
    await flush();
    expect(api.moveTabsToWindow).toHaveBeenCalledTimes(1);
    const payload = (api.moveTabsToWindow.mock.calls[0] as unknown as [{
      target: unknown;
      closeSource?: boolean;
      tabs: Array<{ surfaceId: string }>;
    }])[0];
    expect(payload.target).toEqual({ kind: "window", windowId: "main" });
    expect(payload.closeSource).toBe(true);
    expect(payload.tabs.map((tab) => tab.surfaceId)).toEqual(["surface-tech"]);
  });

  it("another window's open focuses the tab here", async () => {
    const delivery: LensWindowDelivery = {
      requestId: "tabs-1",
      tabs: [
        { surfaceId: "surface-tech", input: { ...architect, surfaceId: "surface-tech" }, state: {} },
        { surfaceId: "surface-bot", input: { ...architect, sessionId: "s-bot", title: "Bot", surfaceId: "surface-bot" }, state: {} },
      ],
    };
    const { handlers } = electronStub({ deliveries: [delivery], awaitingTabs: true });
    const port = mountWindow(POPOUT);
    await flush();
    expect(port().state.activeSurfaceId).toBe("surface-bot");
    act(() => handlers.focus?.({ surfaceId: "surface-tech" }));
    expect(port().state.activeSurfaceId).toBe("surface-tech");
  });

  it("separate windows (chat or file) render pop-out chrome with no left rail and no rail-toggle", async () => {
    const chatDelivery: LensWindowDelivery = {
      requestId: "tabs-1",
      tabs: [{ surfaceId: "surface-tech", input: { ...architect, surfaceId: "surface-tech" }, state: {} }],
    };
    electronStub({ deliveries: [chatDelivery], awaitingTabs: true });
    const testRuntime = createTestRuntime();
    installLensRuntime(testRuntime);
    const { container } = render(
      <LensRuntimeProvider runtime={testRuntime}>
        <WorkbenchEngineProvider>
          <WindowStoreProvider>
            <SessionStoreProvider>
              <SettingsProvider>
                <WorkbenchShell windowId={POPOUT} />
              </SettingsProvider>
            </SessionStoreProvider>
          </WindowStoreProvider>
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );
    await flush();
    expect(container.querySelector('[data-lens-window="popout"]')).not.toBeNull();
    expect(container.querySelector(".lens-window-body")).toBeNull();
    expect(screen.queryByRole("navigation", { name: "This window" })).toBeNull();
    expect(screen.queryByTestId("rail-toggle")).toBeNull();
    expect(screen.getByRole("button", { name: "Back" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Forward" })).toBeTruthy();
    cleanup();

    const fileDelivery: LensWindowDelivery = {
      requestId: "tabs-2",
      tabs: [{ surfaceId: "surface-files", input: { kind: "files", title: "Files", surfaceId: "surface-files" }, state: {} }],
    };
    electronStub({ deliveries: [fileDelivery], awaitingTabs: true });
    const fileView = render(
      <LensRuntimeProvider runtime={testRuntime}>
        <WorkbenchEngineProvider>
          <WindowStoreProvider>
            <SessionStoreProvider>
              <SettingsProvider>
                <WorkbenchShell windowId={POPOUT} />
              </SettingsProvider>
            </SessionStoreProvider>
          </WindowStoreProvider>
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );
    await flush();
    expect(fileView.container.querySelector('[data-lens-window="popout"]')).not.toBeNull();
    expect(screen.queryByRole("navigation", { name: "This window" })).toBeNull();
    expect(screen.queryByTestId("rail-toggle")).toBeNull();
  });

  it.each([POPOUT, "main"])("Escape that nobody takes never closes a window (%s)", async (windowId) => {
    const delivery: LensWindowDelivery = {
      requestId: "tabs-1",
      tabs: [{ surfaceId: "surface-tech", input: { ...architect, surfaceId: "surface-tech" }, state: {} }],
    };
    const { api } = electronStub(windowId === POPOUT ? { deliveries: [delivery], awaitingTabs: true } : { deliveries: [] });
    api.windowCommand = vi.fn(async () => undefined);
    api.closeWindowSelf = vi.fn(async () => true);
    const dispose = buildEscapeCoordinator();
    try {
      mountWindow(windowId);
      await flush();
      act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
      expect(api.windowCommand).not.toHaveBeenCalled();
      expect(api.closeWindowSelf).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("a restored pop-out whose storage lost its layout takes the copy Lens main mirrored (pattern)", async () => {
    const ids = createIdFactory();
    const saved = adoptTab(createPopoutLayout(ids), { ...architect, surfaceId: "surface-tech" }, ids, { replaceFiller: true }).state;
    const { api } = electronStub({ deliveries: [] });
    api.takeWindowInbox = vi.fn(async () => ({ windowId: POPOUT, deliveries: [], savedLayout: serializeLayout(saved) }));
    // Storage refuses every read and write.
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    try {
      const port = mountWindow(POPOUT);
      await flush();
      expect(windowTabIds(port().state)).toEqual(["surface-tech"]);
      expect(api.closeWindowSelf).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("a pop-out mirrors its layout to Lens main as it saves; the main window does not", async () => {
    const delivery: LensWindowDelivery = {
      requestId: "tabs-1",
      tabs: [{ surfaceId: "surface-tech", input: { ...architect, surfaceId: "surface-tech" }, state: {} }],
    };
    const { api } = electronStub({ deliveries: [delivery], awaitingTabs: true });
    api.saveWindowLayout = vi.fn(async () => true);
    mountWindow(POPOUT);
    await flush();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
    expect(api.saveWindowLayout).toHaveBeenCalled();
    const last = api.saveWindowLayout.mock.calls.at(-1)![0] as string;
    expect(last).toContain("surface-tech");
  });

  it("a pop-out emptied by moving its last tab away closes itself and leaves no saved keys behind", async () => {
    const delivery: LensWindowDelivery = {
      requestId: "tabs-1",
      tabs: [{ surfaceId: "surface-tech", input: { ...architect, surfaceId: "surface-tech" }, state: {} }],
    };
    const { api } = electronStub({ deliveries: [delivery], awaitingTabs: true });
    api.moveTabsToWindow = vi.fn(async () => ({ ok: true, windowId: "main", surfaceIds: ["surface-tech"] }));
    const port = mountWindow(POPOUT);
    await flush();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
    expect(Object.keys(window.localStorage).some((key) => key.includes(POPOUT))).toBe(true);
    const { moveTabToWindow } = await import("./tabTransfer");
    await act(async () => { await moveTabToWindow(port(), "surface-tech", "main"); });
    await flush();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
    expect(api.closeWindowSelf).toHaveBeenCalledTimes(1);
    expect(Object.keys(window.localStorage).filter((key) => key.includes(POPOUT))).toEqual([]);
  });

  it("a restored pop-out prefers a fresher mirrored layout over stale localStorage after a quota failure", async () => {
    const { writeWindowLayout, resetOsWindowsForTests } = await import("@/stores/workbench/windows/osWindows");
    const ids = createIdFactory();
    const older = adoptTab(createPopoutLayout(ids), { ...architect, sessionId: "s-old", title: "Old", surfaceId: "surface-old" }, ids, { replaceFiller: true }).state;
    const newer = adoptTab(older, { ...architect, sessionId: "s-new", title: "New", surfaceId: "surface-new" }, ids, { replaceFiller: false }).state;
    let mirrored = "";
    const { api } = electronStub({ deliveries: [] });
    api.saveWindowLayout = vi.fn(async (raw: string) => { mirrored = raw; return true; });
    writeWindowLayout(POPOUT, serializeLayout(older));
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    writeWindowLayout(POPOUT, serializeLayout(newer));
    vi.restoreAllMocks();

    resetOsWindowsForTests();
    api.takeWindowInbox = vi.fn(async () => ({ windowId: POPOUT, deliveries: [], savedLayout: mirrored }));
    const port = mountWindow(POPOUT);
    await flush();
    expect(windowTabIds(port().state)).toEqual(["surface-old", "surface-new"]);
  });

  it("closing a pop-out acknowledges close immediately, rejects inbound deliveries while closing, and snapshots live tabs after in-flight outbound move settles", async () => {
    const initial: LensWindowDelivery = {
      requestId: "tabs-init",
      tabs: [
        { surfaceId: "surface-moving", input: { ...architect, sessionId: "s-moving", title: "Moving", surfaceId: "surface-moving" }, state: {} },
        { surfaceId: "surface-staying", input: { ...architect, sessionId: "s-staying", title: "Staying", surfaceId: "surface-staying" }, state: {} },
      ],
    };
    const { api, handlers } = electronStub({ deliveries: [initial], awaitingTabs: true });
    let resolvePeer!: (val: { ok: true; windowId: string; surfaceIds: string[] }) => void;
    const closePayloads: Array<{ tabs: Array<{ surfaceId: string }>; closeSource?: boolean }> = [];
    api.moveTabsToWindow = vi.fn((payload: { tabs: Array<{ surfaceId: string }>; closeSource?: boolean }) => {
      if (!payload.closeSource) {
        return new Promise((resolve) => { resolvePeer = resolve; });
      }
      closePayloads.push(payload);
      return Promise.resolve({ ok: true, windowId: "main", surfaceIds: payload.tabs.map((t) => t.surfaceId) });
    });

    const port = mountWindow(POPOUT);
    await flush();
    const { moveTabsToWindow } = await import("./tabTransfer");

    // Start dragging surface-moving to a peer window (still awaiting peer ACK).
    const peerMove = moveTabsToWindow(port(), ["surface-moving"], { kind: "window", windowId: "popout-peer" });

    // Close requested while peerMove is in flight: renderer acknowledges immediately and refuses late inbound tabs.
    act(() => { handlers.close?.({ windowId: POPOUT }); });
    expect(api.ackWindowClose).toHaveBeenCalledTimes(1);
    expect(closePayloads).toHaveLength(0);

    act(() => {
      handlers.inbox?.({
        requestId: "tabs-late-inbound",
        tabs: [{ surfaceId: "surface-late", input: { ...architect, sessionId: "s-late", title: "Late", surfaceId: "surface-late" }, state: {} }],
      });
    });
    expect(api.ackWindowInbox).toHaveBeenCalledWith({
      requestId: "tabs-late-inbound",
      ok: false,
      error: "That window is closing.",
    });
    expect(port().state.surfaces["surface-late"]).toBeUndefined();

    // Peer ACKs surface-moving; pop-out releases it and snapshots only surface-staying for Main.
    await act(async () => {
      resolvePeer({ ok: true, windowId: "popout-peer", surfaceIds: ["surface-moving"] });
      await peerMove;
    });
    await flush();
    expect(closePayloads).toHaveLength(1);
    expect(closePayloads[0]!.tabs.map((t) => t.surfaceId)).toEqual(["surface-staying"]);
  });
});

