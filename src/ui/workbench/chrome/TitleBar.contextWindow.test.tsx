// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, installLensRuntime } from "@/runtime";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { TiledLayout } from "@/ui/workbench/layout/TiledLayout";
import { buildTitlebarContract } from "@/ui/workbench/contracts/buildTitlebarContract";
import { surfaceIdsInTree } from "@/ui/workbench/protocol";
import { TitleBar } from "./TitleBar";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mountWorkbench() {
  installLensRuntime(createTestRuntime());
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  let layout!: ReturnType<typeof useLayoutPort>;
  const contract = buildTitlebarContract({
    activeContribution: null,
    activeProfileName: null,
    activeSurface: null,
    cwd: null,
    leftOpen: true,
    rightOpen: true,
    session: { cycle: null, title: "New conversation" },
  });
  function Pane() {
    layout = useLayoutPort();
    return (
      <>
        <TitleBar contract={contract} />
        <TiledLayout port={layout} renderSurface={(surface) => <div>{surface.title}</div>} />
      </>
    );
  }
  render(
    <WorkbenchEngineProvider>
      <WindowStoreProvider>
        <SessionStoreProvider>
          <LayoutStoreProvider ephemeral>
            <Pane />
          </LayoutStoreProvider>
        </SessionStoreProvider>
      </WindowStoreProvider>
    </WorkbenchEngineProvider>,
  );
  return () => layout;
}

async function chooseContextWindow() {
  const trigger = screen.getByRole("button", { name: "File menu" });
  act(() => trigger.focus());
  fireEvent.keyDown(trigger, { key: "Enter" });
  const action = await screen.findByRole("menuitem", { name: "Context Explorer Window" });
  act(() => action.focus());
  fireEvent.keyDown(action, { key: "Enter" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
}

describe("TitleBar File -> Context Explorer Window (mounted)", () => {
  it("gives keyboard focus to an already-floated Context Explorer when reopened from File", async () => {
    const getLayout = mountWorkbench();
    let originalId = "";
    act(() => {
      originalId = getLayout().openFloatingSurface({
        kind: "context",
        regionAffinity: "right",
        title: "Context Explorer",
      });
    });
    expect(getLayout().state.floating.map((o) => o.ref.surfaceId)).toContain(originalId);

    await chooseContextWindow();

    const original = document.querySelector(`[data-surface-frame][data-surface-id="${originalId}"]`);
    expect(original).not.toBeNull();
    await waitFor(() =>
      expect(
        document.activeElement === original || original!.contains(document.activeElement),
      ).toBe(true),
    );
  });

  it("floats the same Context Explorer with its rail return point when the rail is hidden", async () => {
    const getLayout = mountWorkbench();
    let originalId = "";
    act(() => {
      originalId = getLayout().openSurface({
        kind: "context",
        regionAffinity: "right",
        title: "Context Explorer",
      });
      getLayout().closeRegion("right");
    });
    const preserved = getLayout().state.regions.right;
    expect(preserved.mode).not.toBe("open");
    expect(surfaceIdsInTree(preserved.previousTree ?? null)).toContain(originalId);

    await chooseContextWindow();

    const float = getLayout().state.floating.find(
      (o) => getLayout().state.surfaces[o.ref.surfaceId]?.kind === "context",
    );
    expect(float?.ref.surfaceId).toBe(originalId);
    expect(float?.returnTo?.region).toBe("right");

    const frame = document.querySelector(`[data-surface-frame][data-surface-id="${originalId}"]`);
    expect(frame).not.toBeNull();
    await waitFor(() =>
      expect(
        document.activeElement === frame || frame!.contains(document.activeElement),
      ).toBe(true),
    );
  });

  it("keeps ordinary menu-trigger focus when Escape dismisses File menu without floating", async () => {
    mountWorkbench();
    const trigger = screen.getByRole("button", { name: "File menu" });
    act(() => trigger.focus());
    fireEvent.keyDown(trigger, { key: "Enter" });
    const action = await screen.findByRole("menuitem", { name: "Context Explorer Window" });
    act(() => action.focus());
    fireEvent.keyDown(action, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });
});
