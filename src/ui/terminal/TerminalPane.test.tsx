// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import { createWtermGhosttyAdapter } from "./engine/wtermGhosttyAdapter";
import {
  clearTerminalProvidersForTest,
  registerTerminalProvider,
} from "./provider/terminalProviderRegistry";
import { TerminalPane } from "./TerminalPane";
import { clearTerminalSessionsForTest } from "./terminalSessionRegistry";

// Fake engine. The real Ghostty/WASM engine is proven separately in
// wtermGhosttyAdapter.test.tsx; here we assert the renderer WIRING (provider output ->
// engine.write -> host DOM, and input/resize/dispose plumbing) with a fake engine that
// echoes writes into its host element.
vi.mock("./engine/wtermGhosttyAdapter", () => ({
  createWtermGhosttyAdapter: vi.fn(
    async (
      host: HTMLElement,
      _options: Parameters<typeof createWtermGhosttyAdapter>[1],
    ) => ({
      write(data: string | Uint8Array) {
        const text =
          typeof data === "string" ? data : new TextDecoder().decode(data);
        host.append(document.createTextNode(text));
      },
      resize: vi.fn(),
      focus: vi.fn(),
      dispose: vi.fn(),
      snapshotText: () => host.textContent ?? "",
    }),
  ),
}));

describe("TerminalPane", () => {
  afterEach(() => {
    cleanup();
    clearTerminalSessionsForTest();
    clearTerminalProvidersForTest();
    vi.clearAllMocks();
  });

  const pane = {
    id: "terminal-1",
    slot: "main",
    chrome: "main",
    kind: "terminal",
    title: "hugo terminal",
    active: true,
    terminalBinding: {
      endpoint: {
        providerId: "lens.plugins.nexus.terminal",
        endpointId: "agent:hugo",
        title: "hugo",
        writable: true,
      },
    },
  } satisfies WorkbenchPane;

  it("connects to the endpoint and renders provider output", async () => {
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onOutput(listener) {
            listener("PTY READY\r\n");
            return () => undefined;
          },
          write: vi.fn(),
          resize: vi.fn(),
          close: vi.fn(),
        };
      },
    });

    render(<TerminalPane pane={pane} />);

    await waitFor(() => {
      expect(screen.getByTestId("terminal-pane").textContent).toContain(
        "PTY READY",
      );
    });
  });

  it("keeps the terminal session alive across pane remounts for the same endpoint", async () => {
    const close = vi.fn();
    const connect = vi.fn(async () => ({
      onOutput(listener: (data: string | Uint8Array) => void) {
        listener("SESSION SCROLLBACK\r\n");
        return () => undefined;
      },
      write: vi.fn(),
      resize: vi.fn(),
      close,
    }));
    registerTerminalProvider("lens.plugins.nexus.terminal", { connect });

    const first = render(<TerminalPane pane={pane} />);
    await waitFor(() => {
      expect(screen.getByTestId("terminal-pane").textContent).toContain(
        "SESSION SCROLLBACK",
      );
    });

    first.unmount();
    expect(close).not.toHaveBeenCalled();

    render(<TerminalPane pane={pane} />);
    await waitFor(() => {
      expect(screen.getByTestId("terminal-pane").textContent).toContain(
        "SESSION SCROLLBACK",
      );
    });

    expect(connect).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  it("does not reconnect when the binding object changes but endpoint identity is unchanged", async () => {
    const connect = vi.fn(async () => ({
      onOutput(listener: (data: string | Uint8Array) => void) {
        listener("same endpoint\r\n");
        return () => undefined;
      },
      write: vi.fn(),
      resize: vi.fn(),
      close: vi.fn(),
    }));
    registerTerminalProvider("lens.plugins.nexus.terminal", { connect });

    const { rerender } = render(<TerminalPane pane={pane} />);
    await waitFor(() => expect(connect).toHaveBeenCalledTimes(1));

    rerender(
      <TerminalPane
        pane={{
          ...pane,
          terminalBinding: {
            endpoint: {
              ...pane.terminalBinding.endpoint,
              title: "renamed hugo",
              metadata: { rebuilt: true },
            },
          },
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("terminal-pane").textContent).toContain(
        "same endpoint",
      );
    });
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("lets the terminal engine resize to the mounted pane", async () => {
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onOutput() {
            return () => undefined;
          },
          write: vi.fn(),
          resize: vi.fn(),
          close: vi.fn(),
        };
      },
    });

    render(<TerminalPane pane={pane} />);

    await waitFor(() => {
      expect(createWtermGhosttyAdapter).toHaveBeenCalledWith(
        expect.any(HTMLElement),
        expect.objectContaining({ autoResize: true }),
      );
    });
  });

  it("keeps viewport resize local while still allowing input by default", async () => {
    const write = vi.fn();
    const resize = vi.fn();
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onOutput() {
            return () => undefined;
          },
          write,
          resize,
          close: vi.fn(),
        };
      },
    });

    render(<TerminalPane pane={pane} />);

    await waitFor(() => {
      expect(createWtermGhosttyAdapter).toHaveBeenCalled();
    });

    const options = vi.mocked(createWtermGhosttyAdapter).mock.calls.at(-1)?.[1];
    expect(options?.writable).toBe(true);
    expect(options?.onResize).toBeUndefined();

    options?.onData("echo hi\r");
    expect(write).toHaveBeenCalledWith("echo hi\r");
    expect(resize).not.toHaveBeenCalled();
  });

  it("forwards PTY resize immediately then coalesces to the settled size", async () => {
    const resize = vi.fn();
    registerTerminalProvider("lens.plugins.nexus.terminal", {
      async connect() {
        return {
          onOutput() {
            return () => undefined;
          },
          write: vi.fn(),
          resize,
          close: vi.fn(),
        };
      },
    });

    render(
      <TerminalPane
        pane={{
          ...pane,
          terminalBinding: {
            endpoint: {
              ...pane.terminalBinding.endpoint,
              resizePty: true,
            },
          },
        }}
      />,
    );

    await waitFor(() => {
      expect(createWtermGhosttyAdapter).toHaveBeenCalled();
    });

    const options = vi.mocked(createWtermGhosttyAdapter).mock.calls.at(-1)?.[1];
    vi.useFakeTimers();
    try {
      options?.onResize?.(0, 0);
      options?.onResize?.(120, 36);
      expect(resize).toHaveBeenCalledTimes(1);
      expect(resize).toHaveBeenLastCalledWith(120, 36);

      options?.onResize?.(121, 37);
      options?.onResize?.(122, 38);
      expect(resize).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(74);
      expect(resize).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(resize).toHaveBeenCalledTimes(2);
      expect(resize).toHaveBeenLastCalledWith(122, 38);

      options?.onResize?.(123, 39);
      expect(resize).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(75);
      expect(resize).toHaveBeenCalledTimes(3);
      expect(resize).toHaveBeenLastCalledWith(123, 39);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders a loud unsupported endpoint when no provider is registered", async () => {
    render(<TerminalPane pane={pane} />);

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "No terminal provider registered",
      );
    });
  });
});
