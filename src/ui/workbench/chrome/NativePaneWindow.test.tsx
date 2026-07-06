// @vitest-environment jsdom
/**
 * NativePaneWindow must supply the WorkbenchShell provider stack
 * (LayoutStore / LayoutMax / Settings / Navigation) to the detached surface —
 * App.tsx's `?window=pane` branch only mounts runtime/engine/window/session, so
 * a surface calling useNavigation / useLayoutPort / useSettings would otherwise
 * throw and render blank (the live "Detach a chat → blank window" bug).
 *
 * We register a tiny probe pane whose Render reaches for all three providers.
 * If NativePaneWindow doesn't supply them the probe throws, the tree unmounts,
 * and both the titlebar and the probe sentinel disappear.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { LensRuntimeProvider, createTestRuntime } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { registerPaneContribution } from "@/ui/workbench/protocol";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { useLayoutPort } from "@/stores/workbench/layout";
import { useSettings } from "@/stores/workbench/appChrome";
import { NativePaneWindow } from "./NativePaneWindow";

const { toastMock, logInteractionMock } = vi.hoisted(() => ({
  toastMock: vi.fn(),
  logInteractionMock: vi.fn(),
}));

vi.mock("@/stores/toasts", () => ({
  toast: toastMock,
}));

vi.mock("@/lib/interactionLog", () => ({
  logInteraction: logInteractionMock,
}));

function ProviderProbe(props: PaneContributionRenderProps) {
  // All three live ONLY in the WorkbenchShell stack that NativePaneWindow now
  // mounts; any missing provider throws here.
  useNavigation();
  useLayoutPort();
  useSettings();
  return (
    <div
      data-chat-binding={props.pane.chatBinding?.resolverId ?? "missing"}
      data-testid="probe-rendered"
    >
      ok
    </div>
  );
}

registerPaneContribution({
  id: "test-detached-probe",
  kind: "native",
  title: "Probe",
  Render: ProviderProbe,
});

// The scaffold state store subscribes via the frontend bus (subscribeBusKind),
// not the runtime, so the bare test runtime needs no scaffold stub here.
const runtime = createTestRuntime();

function PaneAppProviders({ children }: { children: React.ReactNode }) {
  // Mirrors App.tsx's `?window=pane` branch: runtime + engine + window + session.
  return (
    <LensRuntimeProvider runtime={runtime}>
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <SessionStoreProvider>{children}</SessionStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>
  );
}

describe("NativePaneWindow isolated provider stack", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    toastMock.mockReset();
    logInteractionMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("supplies Navigation/Layout/Settings to the detached surface", () => {
    window.history.replaceState(
      {},
      "",
      "/?window=pane&pane=test-detached-probe&title=Probe",
    );
    render(
      <PaneAppProviders>
        <NativePaneWindow />
      </PaneAppProviders>,
    );
    // The window chrome rendered (the tree did not crash) ...
    expect(document.querySelector(".lens-shell-pane-titlebar")).not.toBeNull();
    // ... and the probe surface mounted (all three providers were present).
    expect(screen.getByTestId("probe-rendered")).toBeTruthy();
  });

  it("preserves chatBinding in a detached pane window", () => {
    window.history.replaceState(
      {},
      "",
      "/?window=pane&pane=test-detached-probe&title=Bound&chatBinding=" +
        encodeURIComponent(
          JSON.stringify({
            resolverId: "lens.example.conversation",
            target: { target: "side" },
          }),
        ),
    );

    render(
      <PaneAppProviders>
        <NativePaneWindow />
      </PaneAppProviders>,
    );

    expect(screen.getByTestId("probe-rendered").getAttribute("data-chat-binding"))
      .toBe("lens.example.conversation");
  });

  it("surfaces rejected native pane window commands", async () => {
    vi.spyOn(runtime.windows, "runNativeWindowCommand").mockRejectedValueOnce(
      new Error("native bridge unavailable"),
    );
    window.history.replaceState(
      {},
      "",
      "/?window=pane&pane=test-detached-probe&title=Probe",
    );

    render(
      <PaneAppProviders>
        <NativePaneWindow />
      </PaneAppProviders>,
    );

    fireEvent.click(screen.getByRole("button", { name: /close/i }));

    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith({
        kind: "error",
        message: "Could not close window. native bridge unavailable",
      });
    });
    expect(logInteractionMock).toHaveBeenCalledWith(
      "native-window",
      "window-close:error",
      expect.objectContaining({
        command: "close",
        frame: "native-pane",
        error: "Error: native bridge unavailable",
      }),
    );
  });
});
