// @vitest-environment jsdom
// T-1806 (re-ported from T-910 story 4): what each OS window runs. It takes the tabs Lens main delivers and
// acknowledges them; focuses a tab another window asked for; a pop-out returns every tab
// to the main window when closed, and closes itself once it holds nothing.
import { act, cleanup, render, screen, fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports";
import type { LensWindowDelivery } from "@/types/electron";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { resetOsWindowsForTests } from "@/stores/workbench/windows/osWindows";
import { windowTabIds, type SurfaceOpenInput } from "@/ui/workbench/protocol";
import { EXEMPT_PANE_TAB_OPEN } from "@/ui/workbench/contracts/conformanceGate";
import { useOsWindowHost } from "./useOsWindowHost";
import { WindowRail, windowHasRail } from "./WindowRail";
import { serializeLayout } from "@/stores/workbench/layout/persistence";
import { buildEscapeCoordinator } from "@/ui/workbench/overlays/escapeCoordinator";
import { adoptTab, createIdFactory, createPopoutLayout } from "@/ui/workbench/protocol";

const POPOUT = "popout-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const architect: SurfaceOpenInput = { kind: "chat", sessionId: "s-timber", title: "Timber", navProvenance: EXEMPT_PANE_TAB_OPEN };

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
    onWindowInbox: vi.fn((handler) => { handlers.inbox = handler; return () => {}; }),
    onFocusWindowTab: vi.fn((handler) => { handlers.focus = handler; return () => {}; }),
    onWindowsChanged: vi.fn(() => () => {}),
    onWindowCloseRequested: vi.fn((handler) => { handlers.close = handler; return () => {}; }),
  };
  vi.stubGlobal("lensElectron", api);
  return { api, handlers };
}

function mountWindow(windowId: string, withRail = false) {
  installLensRuntime(createTestRuntime());
  let port!: LayoutPort;
  function Host() {
    port = useLayoutPort();
    useOsWindowHost(port);
    return withRail && windowHasRail(port.state) ? <WindowRail port={port} /> : null;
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
      tabs: [{ surfaceId: "surface-timber", input: { ...architect, surfaceId: "surface-timber" }, state: {} }],
    };
    const { api } = electronStub({ deliveries: [delivery], awaitingTabs: true });
    const port = mountWindow(POPOUT);
    await flush();
    expect(windowTabIds(port().state)).toEqual(["surface-timber"]);
    expect(api.ackWindowInbox).toHaveBeenCalledWith({ requestId: "tabs-1", ok: true, surfaceIds: ["surface-timber"] });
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
      tabs: [{ surfaceId: "surface-timber", input: { ...architect, surfaceId: "surface-timber" }, state: {} }],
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
    expect(payload.tabs.map((tab) => tab.surfaceId)).toEqual(["surface-timber"]);
  });

  it("another window's open focuses the tab here", async () => {
    const delivery: LensWindowDelivery = {
      requestId: "tabs-1",
      tabs: [
        { surfaceId: "surface-timber", input: { ...architect, surfaceId: "surface-timber" }, state: {} },
        { surfaceId: "surface-bravo", input: { ...architect, sessionId: "s-bravo", title: "Bravo", surfaceId: "surface-bravo" }, state: {} },
      ],
    };
    const { handlers } = electronStub({ deliveries: [delivery], awaitingTabs: true });
    const port = mountWindow(POPOUT);
    await flush();
    expect(port().state.activeSurfaceId).toBe("surface-bravo");
    act(() => handlers.focus?.({ surfaceId: "surface-timber" }));
    expect(port().state.activeSurfaceId).toBe("surface-timber");
  });

  it("a chat pop-out draws its own slim rail: this window's tabs and a Main window row; it takes no drops", async () => {
    const delivery: LensWindowDelivery = {
      requestId: "tabs-1",
      tabs: [{ surfaceId: "surface-timber", input: { ...architect, surfaceId: "surface-timber" }, state: {} }],
    };
    const { api } = electronStub({ deliveries: [delivery], awaitingTabs: true });
    mountWindow(POPOUT, true);
    await flush();
    const rail = screen.getByRole("navigation", { name: "This window" });
    expect(rail.querySelector('[data-window-rail-tab="surface-timber"]')?.textContent).toContain("Timber");
    fireEvent.click(rail.querySelector("[data-window-rail-main]")!);
    expect(api.focusWindow).toHaveBeenCalledWith("main");
    const dragOver = new Event("dragover", { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown };
    Object.defineProperty(dragOver, "dataTransfer", { value: { dropEffect: "move", types: ["application/x-lens-pane-tab"] } });
    rail.dispatchEvent(dragOver);
    expect(dragOver.defaultPrevented).toBe(false);
  });

  it("a file-only pop-out has no rail", async () => {
    const delivery: LensWindowDelivery = {
      requestId: "tabs-1",
      tabs: [{ surfaceId: "surface-files", input: { kind: "files", title: "Files", surfaceId: "surface-files" }, state: {} }],
    };
    electronStub({ deliveries: [delivery], awaitingTabs: true });
    const port = mountWindow(POPOUT, true);
    await flush();
    expect(windowTabIds(port().state)).toEqual(["surface-files"]);
    expect(windowHasRail(port().state)).toBe(false);
    expect(screen.queryByRole("navigation", { name: "This window" })).toBeNull();
  });

  it("Esc in a pop-out (nothing else taking it) closes the window the way its × and the OS close do", async () => {
    const delivery: LensWindowDelivery = {
      requestId: "tabs-1",
      tabs: [{ surfaceId: "surface-timber", input: { ...architect, surfaceId: "surface-timber" }, state: {} }],
    };
    const { api } = electronStub({ deliveries: [delivery], awaitingTabs: true });
    api.windowCommand = vi.fn(async () => undefined);
    const dispose = buildEscapeCoordinator();
    try {
      mountWindow(POPOUT);
      await flush();
      act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
      expect(api.windowCommand).toHaveBeenCalledWith("close");
    } finally {
      dispose();
    }
  });

  it("Esc in the main window never closes it", async () => {
    const { api } = electronStub({ deliveries: [] });
    api.windowCommand = vi.fn(async () => undefined);
    const dispose = buildEscapeCoordinator();
    try {
      mountWindow("main");
      await flush();
      act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
      expect(api.windowCommand).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("a restored pop-out whose storage lost its layout takes the copy Lens main mirrored (pattern)", async () => {
    const ids = createIdFactory();
    const saved = adoptTab(createPopoutLayout(ids), { ...architect, surfaceId: "surface-timber" }, ids, { replaceFiller: true }).state;
    const { api } = electronStub({ deliveries: [] });
    api.takeWindowInbox = vi.fn(async () => ({ windowId: POPOUT, deliveries: [], savedLayout: serializeLayout(saved) }));
    // Storage refuses every read and write.
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    try {
      const port = mountWindow(POPOUT);
      await flush();
      expect(windowTabIds(port().state)).toEqual(["surface-timber"]);
      expect(api.closeWindowSelf).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("a pop-out mirrors its layout to Lens main as it saves; the main window does not", async () => {
    const delivery: LensWindowDelivery = {
      requestId: "tabs-1",
      tabs: [{ surfaceId: "surface-timber", input: { ...architect, surfaceId: "surface-timber" }, state: {} }],
    };
    const { api } = electronStub({ deliveries: [delivery], awaitingTabs: true });
    api.saveWindowLayout = vi.fn(async () => true);
    mountWindow(POPOUT);
    await flush();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
    expect(api.saveWindowLayout).toHaveBeenCalled();
    const last = api.saveWindowLayout.mock.calls.at(-1)![0] as string;
    expect(last).toContain("surface-timber");
  });

  it("a pop-out emptied by moving its last tab away closes itself and leaves no saved keys behind", async () => {
    const delivery: LensWindowDelivery = {
      requestId: "tabs-1",
      tabs: [{ surfaceId: "surface-timber", input: { ...architect, surfaceId: "surface-timber" }, state: {} }],
    };
    const { api } = electronStub({ deliveries: [delivery], awaitingTabs: true });
    api.moveTabsToWindow = vi.fn(async () => ({ ok: true, windowId: "main", surfaceIds: ["surface-timber"] }));
    const port = mountWindow(POPOUT);
    await flush();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
    expect(Object.keys(window.localStorage).some((key) => key.includes(POPOUT))).toBe(true);
    const { moveTabToWindow } = await import("./tabTransfer");
    await act(async () => { await moveTabToWindow(port(), "surface-timber", "main"); });
    await flush();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
    expect(api.closeWindowSelf).toHaveBeenCalledTimes(1);
    expect(Object.keys(window.localStorage).filter((key) => key.includes(POPOUT))).toEqual([]);
  });
});

