// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AuxiliaryChatBar } from "./AuxiliaryChatBar";
import { ComposerInput } from "./ComposerInput";
import { describeDesigns } from "@/testing/composerDesigns";
import {
  STOP_CONFIRMATION_TIMEOUT_MS,
  STOPPED_CONFIRMATION_LINGER_MS,
} from "./composerStopContext";
import { ChatContractProvider } from "../chatContractContext";
import { buildChatContract, createUnavailableChatAddOns } from "@/ui/workbench/contracts";
import type { ChatContract } from "@/ui/workbench/contracts";

function makeContract(overrides: {
  inFlight: boolean;
  backgroundWorkActive?: boolean;
  stop?: ChatContract["core"]["composer"]["stop"];
}): ChatContract {
  return buildChatContract({
    core: {
      identity: {
        chatId: "session:s_test",
        sessionId: "s_test",
        agentId: "a_test",
        sourceKey: "local:s_test",
        scope: "primary",
        presentation: "conversation",
        messageAction: "quote",
      },
      transcript: {
        messages: [],
        rows: [],
        hydrationStatus: "idle",
        projectionMode: "current_surface",
        viewport: {
          mode: "live",
          atBottom: true,
        },
        toolCalls: [],
        snapshot: null,
      },
      composer: {
        mode: "stream",
        placeholder: "Message…",
        readonly: false,
        submit: vi.fn(),
        ...(overrides.stop ? { stop: overrides.stop } : {}),
      },
      lifecycle: {
        status: "ready",
        ready: true,
        inFlight: overrides.inFlight,
        ...(overrides.backgroundWorkActive ? { backgroundWorkActive: true } : {}),
        bootError: null,
        activeSessionMeta: null,
      },
    },
    addOns: createUnavailableChatAddOns(),
  });
}

describeDesigns("Stop optimistic feedback, confirmation, retry, and background work", (design) => {
  const framed = design === "framed";
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shows Stopping… immediately on click, stays Stopping… until Nexus confirms idle, then shows Stopped", async () => {
    let resolveStop: (() => void) | null = null;
    const stop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStop = resolve;
        }),
    );

    const view = render(
      <ChatContractProvider contract={makeContract({ inFlight: true, stop })}>
        <AuxiliaryChatBar showWorkingState>
          <ComposerInput placeholder="Message" />
        </AuxiliaryChatBar>
      </ChatContractProvider>,
    );

    expect(screen.getByTestId("auxbar-working-strip").textContent).toContain(framed ? "Working, 0 s" : "Working for");

    // Click Stop: immediately flips to optimistic "Stopping…" even before RPC resolves.
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("auxbar-working-strip").textContent).toContain("Stopping…");
    expect(
      screen.getByTestId("auxbar-working-strip").getAttribute("data-stop-phase"),
    ).toBe("stopping");

    // RPC resolves while Nexus is still unwinding the turn (inFlight still true):
    // strip MUST remain "Stopping…" instead of snapping back to "Working for…".
    await act(async () => {
      resolveStop?.();
    });
    expect(screen.getByTestId("auxbar-working-strip").textContent).toContain("Stopping…");

    // Nexus confirms turn ended (inFlight -> false): strip flips immediately to "Stopped".
    view.rerender(
      <ChatContractProvider contract={makeContract({ inFlight: false, stop })}>
        <AuxiliaryChatBar showWorkingState>
          <ComposerInput placeholder="Message" />
        </AuxiliaryChatBar>
      </ChatContractProvider>,
    );
    expect(screen.getByTestId("auxbar-working-strip").textContent).toContain("Stopped");
    expect(
      screen.getByTestId("auxbar-working-strip").getAttribute("data-stop-phase"),
    ).toBe("stopped");

    // After the brief confirmation linger, strip clears back to idle.
    await act(async () => {
      vi.advanceTimersByTime(STOPPED_CONFIRMATION_LINGER_MS + 10);
    });
    expect(screen.queryByTestId("auxbar-working-strip")).toBeNull();
  });

  it("flips to Stopped immediately when Nexus reports alreadyIdle on Stop", async () => {
    const stop = vi.fn(async () => ({ alreadyIdle: true }));

    render(
      <ChatContractProvider contract={makeContract({ inFlight: true, stop })}>
        <AuxiliaryChatBar showWorkingState>
          <ComposerInput placeholder="Message" />
        </AuxiliaryChatBar>
      </ChatContractProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    });

    expect(screen.getByTestId("auxbar-working-strip").textContent).toContain("Stopped");
  });

  it("takes a confirmed stop as a stop although the work goes on, and counts what follows anew", async () => {
    const stop = vi.fn(async () => ({ stopped: true }));
    const view = (inFlight: boolean, backgroundWorkActive = false) => (
      <ChatContractProvider contract={makeContract({ inFlight, stop, backgroundWorkActive })}>
        <AuxiliaryChatBar showWorkingState><ComposerInput placeholder="Message" /></AuxiliaryChatBar>
      </ChatContractProvider>
    );
    const { rerender } = render(view(true));
    const strip = () => screen.getByTestId("auxbar-working-strip").textContent;
    act(() => { vi.advanceTimersByTime(50_000); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Stop" })); });
    expect(strip()).toContain("Stopped");
    // The next turn has begun so soon that no moment without work was seen.
    rerender(view(true));
    act(() => { vi.advanceTimersByTime(STOPPED_CONFIRMATION_LINGER_MS); });
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(strip()).toMatch(/Working,? (for )?1 ?s/);
    act(() => { vi.advanceTimersByTime(STOP_CONFIRMATION_TIMEOUT_MS + 10); });
    expect(strip()).not.toMatch(/did not stop|Didn't stop/);
  });

  it("shows Didn't stop + Retry when Nexus does not confirm within timeout, and Retry succeeds", async () => {
    const stop = vi.fn(async () => undefined);

    const view = render(
      <ChatContractProvider contract={makeContract({ inFlight: true, stop })}>
        <AuxiliaryChatBar showWorkingState>
          <ComposerInput placeholder="Message" />
        </AuxiliaryChatBar>
      </ChatContractProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    });
    expect(screen.getByTestId("auxbar-working-strip").textContent).toContain("Stopping…");

    // Advance past confirmation timeout while inFlight stays true.
    await act(async () => {
      vi.advanceTimersByTime(STOP_CONFIRMATION_TIMEOUT_MS + 10);
    });
    expect(screen.getByTestId("auxbar-working-strip").textContent).toContain(framed ? "It did not stop" : "Didn't stop");
    const retry = screen.getByTestId("auxbar-stop-retry");
    expect(retry.textContent).toContain(framed ? "Try again" : "Retry");

    // Clicking Retry re-issues Stop and flips back to Stopping…, then Stopped when idle arrives.
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(stop).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("auxbar-working-strip").textContent).toContain("Stopping…");

    view.rerender(
      <ChatContractProvider contract={makeContract({ inFlight: false, stop })}>
        <AuxiliaryChatBar showWorkingState>
          <ComposerInput placeholder="Message" />
        </AuxiliaryChatBar>
      </ChatContractProvider>,
    );
    expect(screen.getByTestId("auxbar-working-strip").textContent).toContain("Stopped");
  });

  it("labels remaining background work clearly after foreground Stop", async () => {
    const stop = vi.fn(async () => undefined);

    const view = render(
      <ChatContractProvider
        contract={makeContract({ inFlight: true, backgroundWorkActive: true, stop })}
      >
        <AuxiliaryChatBar showWorkingState>
          <ComposerInput placeholder="Message" />
        </AuxiliaryChatBar>
      </ChatContractProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    });
    view.rerender(
      <ChatContractProvider
        contract={makeContract({ inFlight: false, backgroundWorkActive: true, stop })}
      >
        <AuxiliaryChatBar showWorkingState>
          <ComposerInput placeholder="Message" />
        </AuxiliaryChatBar>
      </ChatContractProvider>,
    );
    expect(screen.getByTestId("auxbar-working-strip").textContent).toContain(
      framed ? "Stopped, working in background" : "Stopped · Working in background",
    );

    await act(async () => {
      vi.advanceTimersByTime(STOPPED_CONFIRMATION_LINGER_MS + 10);
    });
    expect(screen.getByTestId("auxbar-working-strip").textContent).toContain(
      "Working in background",
    );
  });

  it("cancel error followed by turn end within the stop window settles Stopped with no error state", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stop = vi.fn(async () => {
      throw new Error("adapter error: session/cancel failed");
    });

    const view = render(
      <ChatContractProvider contract={makeContract({ inFlight: true, stop })}>
        <AuxiliaryChatBar showWorkingState>
          <ComposerInput placeholder="Message" />
        </AuxiliaryChatBar>
      </ChatContractProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    });
    // Must stay in optimistic "Stopping…" while waiting for the turn to settle — not jump to failure.
    expect(screen.getByTestId("auxbar-working-strip").textContent).toContain("Stopping…");
    expect(
      screen.getByTestId("auxbar-working-strip").getAttribute("data-stop-phase"),
    ).toBe("stopping");
    expect(screen.queryByTestId("auxbar-stop-retry")).toBeNull();

    // Turn ends within the stop window -> settles cleanly to "Stopped".
    view.rerender(
      <ChatContractProvider contract={makeContract({ inFlight: false, stop })}>
        <AuxiliaryChatBar showWorkingState>
          <ComposerInput placeholder="Message" />
        </AuxiliaryChatBar>
      </ChatContractProvider>,
    );
    expect(screen.getByTestId("auxbar-working-strip").textContent).toContain("Stopped");
    expect(
      screen.getByTestId("auxbar-working-strip").getAttribute("data-stop-phase"),
    ).toBe("stopped");
    warnSpy.mockRestore();
  });

  it("cancel error 'requires an active native prompt request' settles Stopped immediately", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stop = vi.fn(async () => {
      throw new Error("ACP Stop requires an active native prompt request");
    });

    render(
      <ChatContractProvider contract={makeContract({ inFlight: true, stop })}>
        <AuxiliaryChatBar showWorkingState>
          <ComposerInput placeholder="Message" />
        </AuxiliaryChatBar>
      </ChatContractProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    });
    expect(screen.getByTestId("auxbar-working-strip").textContent).toContain("Stopped");
    expect(screen.queryByTestId("auxbar-stop-retry")).toBeNull();
    warnSpy.mockRestore();
  });

  it("rapid Stop/Retry clicks while cancel is pending are strictly idempotent", async () => {
    const stop = vi.fn(async () => undefined);

    render(
      <ChatContractProvider contract={makeContract({ inFlight: true, stop })}>
        <AuxiliaryChatBar showWorkingState>
          <ComposerInput placeholder="Message" />
        </AuxiliaryChatBar>
      </ChatContractProvider>,
    );

    const stopBtn = screen.getByRole("button", { name: "Stop" });
    await act(async () => {
      fireEvent.click(stopBtn);
    });
    // RPC resolved, strip is now in "Stopping…" waiting for confirmation; repeated clicks must be no-ops.
    for (let i = 0; i < 7; i += 1) {
      await act(async () => {
        fireEvent.click(stopBtn);
      });
    }
    expect(stop).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("auxbar-working-strip").textContent).toContain("Stopping…");
  });
});
