// @vitest-environment jsdom
// T-910 story 3: the replay fix f6d6d08ab ("Paint replayed terminal scrollback as history
// without query replies; bound held output in bytes"), redone on today's registry and provider.
// Mounted witness: the REAL Ghostty VT engine, the real TerminalPane + session registry and the
// real Electron provider over a fake preload bridge. Replayed scrollback (history) that contains
// terminal queries must paint without writing their replies to the live PTY; the same query in
// live output afterwards gets its normal reply, and typing still reaches the PTY.
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { TerminalPane } from "../TerminalPane";
import { resetGhosttyCoreForTest } from "../engine/wtermGhosttyAdapter";
import { clearTerminalSessionsForTest } from "../terminalSessionRegistry";
import {
  clearTerminalProvidersForTest,
  registerTerminalProvider,
} from "./terminalProviderRegistry";
import {
  createElectronTerminalProvider,
  LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
} from "./electronTerminalProvider";

vi.mock("../../../../node_modules/@wterm/ghostty/wasm/ghostty-vt.wasm?import&url", () => ({
  default: "/ghostty-vt.wasm",
}));

beforeAll(() => {
  // Serve the REAL committed wasm for the runtime-only URL; the VT engine is not mocked.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
    if (url.split("?")[0]!.endsWith(".wasm")) {
      const bytes = await readFile(path.join(process.cwd(), "node_modules/@wterm/ghostty/wasm/ghostty-vt.wasm"));
      return new Response(bytes, { headers: { "content-type": "application/wasm" } });
    }
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    width: 640, height: 320, top: 0, left: 0, right: 640, bottom: 320, x: 0, y: 0, toJSON() {},
  } as DOMRect);
});

afterEach(() => {
  cleanup();
  clearTerminalSessionsForTest();
  clearTerminalProvidersForTest();
  resetGhosttyCoreForTest();
  delete window.lensElectron;
});

type Frame = { attachId: string; endpointId: string; kind: string; data?: string; replay?: boolean };

function renderedText(host: Element): string {
  return Array.from(host.querySelectorAll(".term-row"), (row) => (row.textContent ?? "").trimEnd()).join("\n");
}

const QUERIES = "\x1b[6n\x1b[c"; // cursor-position report + primary device attributes
const isReply = (data: string) => /^\x1b\[(\??[\d;]*c|\d+;\d+R)/.test(data);

it("replayed history with terminal queries paints once and writes no reply; live queries and typing still reach the PTY", async () => {
  const handlers = new Set<(frame: Frame) => void>();
  const emit = (frame: Frame) => { for (const handler of [...handlers]) handler(frame); };
  const endpointId = "local-shell:/repo";
  const bridge = {
    terminalAttach: vi.fn(async () => {
      // Main's real ordering: the ring replay is sent inside the attach call, before its reply.
      emit({ attachId: "pty-1", endpointId, kind: "output", data: `old prompt$ ${QUERIES}history line\r\n`, replay: true });
      return { attachId: "pty-1" };
    }),
    terminalInput: vi.fn(async (_attachId: string, _data: string) => undefined),
    terminalResize: vi.fn(async () => undefined),
    terminalDetach: vi.fn(async () => undefined),
    on: vi.fn((_event: string, handler: (frame: Frame) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    }),
  };
  Object.defineProperty(window, "lensElectron", { configurable: true, value: bridge });
  registerTerminalProvider(LOCAL_ELECTRON_TERMINAL_PROVIDER_ID, createElectronTerminalProvider());

  const view = render(<TerminalPane pane={{
    id: "local-shell-history", kind: "terminal", slot: "main", chrome: "main", active: true,
    title: "Shell",
    terminalBinding: {
      endpoint: { providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID, endpointId, writable: true, resizePty: true },
    },
  }} />);

  await waitFor(() => expect(renderedText(view.container)).toContain("history line"));
  // Let any deferred paint (and its response drain) run.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(renderedText(view.container).split("old prompt$").length - 1).toBe(1);
  const repliesDuringHistory = bridge.terminalInput.mock.calls.filter(([, data]) => isReply(data));
  expect(repliesDuringHistory).toEqual([]);

  // The same queries in LIVE output get their normal replies.
  emit({ attachId: "pty-1", endpointId, kind: "output", data: `live$ ${QUERIES}` });
  await waitFor(() => {
    const replies = bridge.terminalInput.mock.calls.map(([, data]) => data).filter(isReply);
    expect(replies.some((data) => /^\x1b\[\d+;\d+R/.test(data))).toBe(true);
    expect(replies.some((data) => /c$/.test(data))).toBe(true);
  });
  expect(bridge.terminalInput.mock.calls.every(([attachId]) => attachId === "pty-1")).toBe(true);

  // Typing still reaches the PTY.
  const input = view.container.querySelector("textarea")!;
  input.focus();
  bridge.terminalInput.mockClear();
  fireEvent.keyDown(input, { key: "k", ctrlKey: true });
  expect(bridge.terminalInput).toHaveBeenCalledWith("pty-1", "\x0b");
});

it("a session Shell tab switched away and back reattaches the same PTY (no respawn) and shows its scrollback", async () => {
  // A tab's body unmounts when another tab is shown, and remounts when it is shown again or
  // moved to another pane. The PTY keeps running in main; each view reattaches, and main sends
  // the ring replay inside the attach call (before its reply).
  const handlers = new Set<(frame: Frame) => void>();
  const emit = (frame: Frame) => { for (const handler of [...handlers]) handler(frame); };
  const endpointId = `local-session-shell:${encodeURIComponent(JSON.stringify(["native", "timber"]))}`;
  let ring = "";
  let attaches = 0;
  const bridge = {
    terminalAttach: vi.fn(async (_input: { endpointId: string }) => {
      attaches += 1;
      const attachId = `pty-${attaches}`;
      if (ring) emit({ attachId, endpointId, kind: "output", data: ring, replay: true });
      return { attachId };
    }),
    terminalInput: vi.fn(async () => undefined),
    terminalResize: vi.fn(async () => undefined),
    terminalDetach: vi.fn(async () => undefined),
    terminalClose: vi.fn(async () => undefined),
    terminalPrepareSessionShell: vi.fn(),
    on: vi.fn((_event: string, handler: (frame: Frame) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    }),
  };
  Object.defineProperty(window, "lensElectron", { configurable: true, value: bridge });
  registerTerminalProvider(LOCAL_ELECTRON_TERMINAL_PROVIDER_ID, createElectronTerminalProvider());
  const pane = {
    id: "timber-shell", surfaceId: "timber-shell", kind: "terminal" as const, slot: "main" as const,
    chrome: "main" as const, active: true, title: "Timber · Shell",
    terminalBinding: {
      endpoint: {
        providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID, endpointId, writable: true, resizePty: true,
        metadata: { operatorDrawer: true },
      },
    },
  };

  const first = render(<TerminalPane pane={pane} />);
  await waitFor(() => expect(bridge.terminalAttach).toHaveBeenCalledTimes(1));
  const live = "timber$ cargo test\r\ntest result: ok. 4 passed\r\n";
  ring += live;
  emit({ attachId: "pty-1", endpointId, kind: "output", data: live });
  await waitFor(() => expect(renderedText(first.container)).toContain("4 passed"));

  first.unmount(); // switched to another tab
  await waitFor(() => expect(bridge.terminalDetach).toHaveBeenCalledWith("pty-1"));

  const second = render(<TerminalPane pane={pane} />); // shown again
  await waitFor(() => expect(renderedText(second.container)).toContain("4 passed"));
  expect(bridge.terminalAttach).toHaveBeenCalledTimes(2);
  expect(bridge.terminalAttach.mock.calls.map(([input]) => input.endpointId))
    .toEqual([endpointId, endpointId]);
  expect(bridge.terminalClose).not.toHaveBeenCalled();
  expect(bridge.terminalPrepareSessionShell).not.toHaveBeenCalled();
  expect(renderedText(second.container).split("cargo test").length - 1).toBe(1);
});
