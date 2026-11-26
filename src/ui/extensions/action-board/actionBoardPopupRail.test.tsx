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
import { ReferenceOverlayRoot } from "@/ui/features/references/chips/referenceOverlay";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";
import { ACTION_BOARD_EXTENSION_META, registerActionBoardExtension } from "./register";
import { openTicketPopup, ticketTargetOf, useOpenTicket } from "./actionBoardTicketOpen";
import { ActionBoardTicketPopupHost } from "./ActionBoardTicketPopup";
import { EMPTY_DRAFT } from "./actionBoardModel";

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

it.each(["description", "parent breadcrumb", "explicit overlay"] as const)(
  "navigates from a ticket popup through its %s", async (entry) => {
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
      return <>{entry === "parent breadcrumb" && <BoardRow />}<ActionBoardTicketPopupHost />
        {entry === "explicit overlay" && <ReferenceOverlayRoot />}</>;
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
      if (entry === "parent breadcrumb") {
        fireEvent.click(await within(popup).findByRole("button", { name: "Open T-31 Parent ticket" }));
      } else {
        const link = await within(popup).findByRole("button", { name: parent.ref });
        fireEvent.click(link, { ctrlKey: entry === "explicit overlay" });
      }
      if (entry === "explicit overlay") {
        expect(await screen.findByRole("dialog", { name: parent.ref })).toBeTruthy();
      } else {
        await waitFor(() => {
          const rail = layout.state.regions.right;
          expect(rail.mode).toBe("open");
          expect(layout.state.surfaces[rail.activeSurfaceId ?? ""]?.params?.taskRef).toBe(parent.ref);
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
