// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionUiHydration } from "@/lib/sessionEvents";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, LayoutMaxProvider, useLayoutMax, useLayoutPort } from ".";

const getUiHydration = vi.fn<() => Promise<SessionUiHydration>>();
const upsertUiState = vi.fn();
const runtime = { sessions: { getUiHydration, upsertUiState } };

vi.mock("@/runtime", async (importActual) => {
  const actual = await importActual<typeof import("@/runtime")>();
  return {
    ...actual,
    useLensRuntime: () => runtime,
  };
});

vi.mock("@/stores/session/sessionChrome", () => ({
  useSessionChromePort: () => ({
    activeSessionMeta: null,
    continueSession: vi.fn(),
    getSessionDetails: vi.fn(),
    inFlight: false,
    loadSession: vi.fn(),
    sessionEpisode: null,
    sessionId: "session-layout-restore",
  }),
}));

describe("LayoutMaxProvider session hydration", () => {
  beforeEach(() => {
    window.localStorage.clear();
    getUiHydration.mockReset();
    upsertUiState.mockReset();
    upsertUiState.mockImplementation(async (_sessionId, patch) => ({
      session_id: "session-layout-restore",
      version: 1,
      updated_at_ms: Date.now(),
      active_surface: "chat",
      maximized_surface: null,
      layout: patch.layout ?? {},
      counters: {},
      selection: {},
      payload: {},
    }));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("applies saved dock and rail state when async session hydration arrives after mount", async () => {
    getUiHydration.mockResolvedValue({
      state: {
        session_id: "session-layout-restore",
        version: 1,
        updated_at_ms: Date.now(),
        active_surface: "chat",
        maximized_surface: null,
        layout: {
          dockOpen: true,
          railOpen: false,
          sideOpen: true,
          panelSizes: {
            bottomHeightPx: 192,
            leftWidthPx: 224,
            rightWidthPx: 640,
          },
        },
        counters: {},
        selection: {},
        payload: {},
      },
      surfaces: {},
      rows: {},
    });

    render(
      <WorkbenchEngineProvider>
        <LayoutStoreProvider>
          <LayoutMaxProvider>
            <LayoutProbe />
          </LayoutMaxProvider>
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("bottom-mode").textContent).toBe("open");
      expect(screen.getByTestId("left-mode").textContent).toBe("closed");
      expect(screen.getByTestId("dock-open").textContent).toBe("true");
      expect(screen.getByTestId("rail-open").textContent).toBe("false");
    });
  });
});

function LayoutProbe() {
  const layout = useLayoutPort();
  const max = useLayoutMax();
  return (
    <div>
      <div data-testid="bottom-mode">{layout.state.regions.bottom.mode}</div>
      <div data-testid="left-mode">{layout.state.regions.left.mode}</div>
      <div data-testid="dock-open">{String(max.dockOpen)}</div>
      <div data-testid="rail-open">{String(max.railOpen)}</div>
    </div>
  );
}
