// @vitest-environment jsdom
// T-910 r2 (Owner, item 4): an ordinary open replaces main's one thing; the
// explicit way to tab something in is the right-click "Open as tab in main".
// A ticket chip's menu offers it; it adds the ticket beside main's one thing
// (main = [chat, ticket]) and the pane's strip shows. Real layout store.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { LayoutStoreProvider, openAsTabInMain, useLayoutPort } from "@/stores/workbench/layout";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { leafTabIds, mainPaneLeaf, paneShowsTabStrip } from "@/ui/workbench/protocol";
import { ReferenceScope, ReferenceText } from "../ReferenceLink";
import { resetReferenceDataForTests } from "./referenceData";

vi.mock("@/stores/extensions/extensionStore", async (original) => ({
  ...(await original<object>()),
  buildExtensionSurfaceOpenInputs: (args: { params: { taskRef: string } }) => [{
    surfaceId: `task:${args.params.taskRef}`, kind: "extension", extensionId: "lens.action-board",
    extensionSurfaceId: "task", params: args.params, title: args.params.taskRef,
  }],
}));

const task = { id: "task-242", ref: "T-242", title: "Message refused", description: "", status: "in_review", assignee: { type: "profile", id: "nimbus" }, project: "Nexus", egregoreProjectId: "p1", updatedAt: 0 };

let port: ReturnType<typeof useLayoutPort> | null = null;
function Probe() {
  port = useLayoutPort();
  return null;
}

beforeEach(() => {
  resetReferenceDataForTests();
  installLensRuntime(createTestRuntime({
    projects: {
      lookupRef: async (ref: string) => {
        if (ref === "T-242") return { ref, kind: "task", task };
        throw new Error("reference not found");
      },
      list: async () => ({ projects: [{ id: "p1", name: "Nexus" }] }),
    },
  } as never));
});

afterEach(async () => {
  cleanup();
  port = null;
  await act(async () => undefined);
});

describe("a ticket chip's Open as tab in main", () => {
  it("adds the ticket beside main's one thing, and the strip shows", async () => {
    render(
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <LayoutStoreProvider ephemeral>
            <Probe />
            <ReferenceScope value={{ gateway: "g" }}>
              <ReferenceText text="see !T-242" />
            </ReferenceScope>
          </LayoutStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>,
    );
    const chip = () => document.querySelector<HTMLElement>(".lens-refchip--ticket")!;
    await waitFor(() => expect(chip().dataset.chipState).toBe("ready"));
    const chat = port!.state.regions.main.activeSurfaceId!;
    expect(leafTabIds(mainPaneLeaf(port!.state)!)).toEqual([chat]);

    fireEvent.contextMenu(chip());
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open as tab in main" }));

    const state = port!.state;
    const leaf = mainPaneLeaf(state)!;
    expect(leafTabIds(leaf)).toEqual([chat, "task:T-242"]);
    expect(state.regions.main.activeSurfaceId).toBe("task:T-242");
    expect(state.surfaces["task:T-242"]?.tabbedIn).toBe(true);
    expect(paneShowsTabStrip(state, leaf, false)).toBe(true);
  });
});

// T-910 r2.1 (item 5, Timber): "Open as tab in main" on a thing that is open
// in a floating window brings that same instance into main as a tab.
describe("Open as tab in main brings a floating target into main", () => {
  it("the floating instance joins main as a tab, same id, no longer floating", () => {
    render(
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <LayoutStoreProvider ephemeral>
            <Probe />
          </LayoutStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>,
    );
    const input = { kind: "page" as const, title: "Board", params: { contributionId: "board" } };
    const chat = port!.state.regions.main.activeSurfaceId!;
    let board = "";
    act(() => {
      board = port!.openSurface({ ...input, regionAffinity: "right", placement: "tab" });
    });
    act(() => {
      port!.floatSurface(board);
    });
    expect(port!.state.floating.map((overlay) => overlay.ref.surfaceId)).toContain(board);

    act(() => {
      openAsTabInMain(() => {
        port!.openTab!(input);
      });
    });
    const state = port!.state;
    expect(state.floating.map((overlay) => overlay.ref.surfaceId)).not.toContain(board);
    expect(leafTabIds(mainPaneLeaf(state)!)).toEqual([chat, board]);
    expect(state.surfaces[board]?.tabbedIn).toBe(true);
  });
});

