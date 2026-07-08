// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import { createWtermGhosttyAdapter } from "./engine/wtermGhosttyAdapter";
import {
  clearTerminalProvidersForTest,
  registerTerminalProvider,
} from "./provider/terminalProviderRegistry";
import { TerminalPane } from "./TerminalPane";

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

  it("forwards resize only when the endpoint explicitly owns PTY resize", async () => {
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
    options?.onResize?.(120, 36);
    expect(resize).toHaveBeenCalledWith(120, 36);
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
