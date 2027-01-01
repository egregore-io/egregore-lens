// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { registerBundledExtension } from "@/ui/extensions/host";
import { OverlayHost } from "@/ui/workbench/overlays/OverlayHost";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";
import { ACTION_BOARD_EXTENSION_META, registerActionBoardExtension } from "@/ui/extensions/action-board/register";
import { openTicketPopup, readTicketPopup, ticketTargetOf, useOpenTicket } from "@/ui/extensions/action-board/actionBoardTicketOpen";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";

const parent = { ...EMPTY_DRAFT, id: "parent", ref: "T-31", title: "Parent ticket", createdAt: 1, updatedAt: 1 };
const child = { ...parent, id: "child", ref: "T-12", title: "Child ticket", parent_id: parent.id, description: "See T-31" };

function BoardRow() {
  const open = useOpenTicket({ items: [child, parent] });
  return <button onClick={(event) => open(child.id, ticketTargetOf(event), event.currentTarget)}>Child on board</button>;
}

afterEach(() => {
  cleanup();
  resetReferenceDataForTests();
  delete window.lensElectron;
});

it.each([
  ["description", "plain"], ["description", "ctrl"], ["description", "cmd"], ["description", "middle"],
  ["parent breadcrumb", "plain"], ["parent breadcrumb", "ctrl"], ["parent breadcrumb", "cmd"], ["parent breadcrumb", "middle"],
] as const)(
  "opens the correct destination for a %s link with a %s click", async (entry, gesture) => {
    const backend = createFakeActionItemsBackend();
    backend.install();
    for (const item of [parent, child]) backend.table.set(item.id, item);
    const runtime = createTestRuntime({
      actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime(),
      projects: { lookupRef: async () => ({ ref: parent.ref, kind: "task", task: parent }) } as never,
    });
    const extension = registerBundledExtension(ACTION_BOARD_EXTENSION_META, registerActionBoardExtension, { source: "legacy-builtin" });
    let layout!: ReturnType<typeof useLayoutPort>;
    function Workbench() {
      layout = useLayoutPort();
      return <>{entry === "parent breadcrumb" && <BoardRow />}<OverlayHost /></>;
    }
    try {
      render(<LensRuntimeProvider runtime={runtime}><WorkbenchEngineProvider><LayoutStoreProvider ephemeral>
        <Workbench />
      </LayoutStoreProvider></WorkbenchEngineProvider></LensRuntimeProvider>);
      const boardRow = screen.queryByRole("button", { name: "Child on board" });
      if (boardRow) {
        boardRow.focus();
        fireEvent.click(boardRow, { ctrlKey: true });
      } else {
        act(() => { expect(openTicketPopup(child)).toBe(true); });
      }
      const popup = await screen.findByRole("dialog", { name: child.ref });
      const name = entry === "parent breadcrumb" ? "Open T-31 Parent ticket" : parent.ref;
      const link = await within(popup).findByRole("button", { name });
      const before = layout.state.regions.right;
      if (gesture === "middle") fireEvent(link, new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
      else fireEvent.click(link, { ctrlKey: gesture === "ctrl", metaKey: gesture === "cmd" });
      if (entry === "parent breadcrumb" && gesture !== "plain") {
        expect(await screen.findByRole("dialog", { name: parent.ref })).toBeTruthy();
        expect(readTicketPopup()?.outsideBoard).toBeFalsy();
        expect(screen.queryByRole("dialog", { name: child.ref })).toBeNull();
        expect(layout.state.regions.right.activeSurfaceId).toBe(before.activeSurfaceId);
      } else {
        // Description chips use the rail on plain click and open a main tab
        // on modified clicks. A plain breadcrumb opens in main.
        const target = entry === "description" && gesture === "plain" ? "right" : "main";
        await waitFor(() => {
          const pane = layout.state.regions[target];
          const ticket = layout.state.surfaces[pane.activeSurfaceId ?? ""];
          expect(ticket?.params?.taskRef).toBe(parent.ref);
          if (gesture !== "plain") expect(ticket?.tabbedIn).toBe(true);
        });
        expect(screen.queryByRole("dialog")).toBeNull();
        if (boardRow) expect(document.activeElement).not.toBe(boardRow);
      }
    } finally {
      cleanup();
      await extension.dispose();
    }
  },
);
