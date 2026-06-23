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
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import {
  LensRuntimeProvider,
  createTestRuntime,
  type LensRuntimeContract,
} from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { registerPaneContribution } from "@/ui/workbench/protocol";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { useLayoutPort } from "@/stores/workbench/layout";
import { useSettings } from "@/stores/workbench/appChrome";
import { NativePaneWindow } from "./NativePaneWindow";

function ProviderProbe() {
  // All three live ONLY in the WorkbenchShell stack that NativePaneWindow now
  // mounts; any missing provider throws here.
  useNavigation();
  useLayoutPort();
  useSettings();
  return <div data-testid="probe-rendered">ok</div>;
}

registerPaneContribution({
  id: "test-detached-probe",
  kind: "native",
  title: "Probe",
  Render: ProviderProbe,
});

const runtime = createTestRuntime({
  // The scaffold state store subscribes on mount; the bare test runtime throws
  // for unimplemented methods, so stub the one subscription this tree triggers.
  scaffolds: {
    onStateChanged: async () => () => {},
  } as unknown as LensRuntimeContract["scaffolds"],
});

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
});
