// @vitest-environment jsdom
// (Operator, item 4): an ordinary open replaces main's one thing; the
// explicit way to tab something in is the right-click "Open tab".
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

const task = { id: "task-242", ref: "T-42", title: "Message refused", description: "", status: "in_review", assignee: { type: "profile", id: "navigator" }, project: "Nexus", egregoreProjectId: "p1", updatedAt: 0 };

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
        if (ref === "T-42") return { ref, kind: "task", task };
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

describe("a ticket chip's Open tab", () => {
  it.each(["menu", "Ctrl+click", "middle click"])("adds the ticket beside the chat just once via %s", async (gesture) => {
    render(
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <LayoutStoreProvider ephemeral>
            <Probe />
            <ReferenceScope value={{ gateway: "g" }}>
              <ReferenceText text="see !T-42" />
            </ReferenceScope>
          </LayoutStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>,
    );
    const chip = () => document.querySelector<HTMLElement>(".lens-refchip--ticket")!;
    await waitFor(() => expect(chip().dataset.chipState).toBe("ready"));
    const chat = port!.state.regions.main.activeSurfaceId!;
    expect(leafTabIds(mainPaneLeaf(port!.state)!)).toEqual([chat]);

    if (gesture === "menu") {
      fireEvent.contextMenu(chip());
      fireEvent.click(await screen.findByRole("menuitem", { name: "Open tab" }));
    } else if (gesture === "Ctrl+click") {
      fireEvent.click(chip(), { ctrlKey: true });
    } else {
      fireEvent(chip(), new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    }
    expect(port!.state.regions.main.activeSurfaceId).toBe("task:T-42");
    fireEvent.contextMenu(chip());
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open" }));
    const state = port!.state;
    const leaf = mainPaneLeaf(state)!;
    expect(leafTabIds(leaf)).toEqual([chat, "task:T-42"]);
    expect(state.regions.main.activeSurfaceId).toBe("task:T-42");
    expect(state.surfaces["task:T-42"]?.tabbedIn).toBe(true);
    expect(paneShowsTabStrip(state, leaf, false)).toBe(true);
  });
});

// (item 5, Sender): "Open tab" on a thing that is open
// in a floating window brings that same instance into main as a tab.
describe("Open tab brings a floating target into main", () => {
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

