// @vitest-environment jsdom
// The ticket as a dialog (v27; C-118 to C-121, triage's gate-2 close
// controls), through the real Action Board extension, layout and overlay
// host: a click opens the rail tab, a double-click the dialog over it; the
// dialog carries the story strip, the project and due date with the status,
// Close (Done or Abandon, optional note) and Dock in right rail.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import {
  LayoutStoreProvider,
  WorkbenchEngineProvider,
  registerBundledExtension,
  resetReferenceDataForTests,
  useLayoutPort,
} from "@/ui/extensions/host";
import { OverlayHost } from "@/ui/workbench/overlays/OverlayHost";
import { ACTION_BOARD_EXTENSION_META, registerActionBoardExtension } from "./register";
import { openTicketOnDoubleClick, resetTicketOpenForTest, ticketTargetOf, useOpenTicket } from "./actionBoardTicketOpen";
import { EMPTY_DRAFT } from "./actionBoardModel";

const story = { ...EMPTY_DRAFT, id: "story", ref: "T-30", title: "Ship the board", createdAt: 1, updatedAt: 1 };
const ticket = {
  ...story, id: "ticket", ref: "T-31", title: "Draw the dialog", parent_id: story.id, status: "todo", dueDate: "2026-12-09",
};

function BoardCard() {
  const open = useOpenTicket({ items: [ticket, story] });
  const onOpen = (id: string, target: "rail" | "popup", from: Element | null) => void open(id, target, from);
  return (
    <button
      onClick={(event) => { if (event.detail < 2) onOpen(ticket.id, ticketTargetOf(event), event.currentTarget); }}
      onDoubleClick={(event) => openTicketOnDoubleClick(ticket.id, onOpen, event.currentTarget)}
    >
      Ticket on board
    </button>
  );
}

afterEach(() => {
  cleanup();
  resetReferenceDataForTests();
  resetTicketOpenForTest();
  delete window.lensElectron;
});

// T-910 (main-v3; replaces "click opens the rail tab"): a ticket's tab opens in the top (chat)
// pane of the work area, not the right rail; the dialog and Dock back work on that tab.
it("click opens the ticket's tab in the top pane; double-click opens the dialog with the strip, close controls and Dock back to that tab", async () => {
  const backend = createFakeActionItemsBackend();
  backend.install();
  for (const item of [story, ticket]) backend.table.set(item.id, item as never);
  const runtime = createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() });
  const extension = registerBundledExtension(ACTION_BOARD_EXTENSION_META, registerActionBoardExtension, { source: "legacy-builtin" });
  let layout!: ReturnType<typeof useLayoutPort>;
  function Workbench() {
    layout = useLayoutPort();
    return <><BoardCard /><OverlayHost /></>;
  }
  try {
    render(<LensRuntimeProvider runtime={runtime}><WorkbenchEngineProvider><LayoutStoreProvider ephemeral>
      <Workbench />
    </LayoutStoreProvider></WorkbenchEngineProvider></LensRuntimeProvider>);
    const card = screen.getByRole("button", { name: "Ticket on board" });

    // Click: the ticket's tab in the top pane, no dialog.
    fireEvent.click(card, { detail: 1 });
    await waitFor(() => {
      const pane = layout.state.regions.main;
      expect(layout.state.surfaces[pane.activeSurfaceId ?? ""]?.params?.taskRef).toBe(ticket.ref);
    });
    const railTab = layout.state.regions.main.activeSurfaceId;
    expect(screen.queryByRole("dialog")).toBeNull();

    // Double-click: the dialog, over the same tab.
    fireEvent.click(card, { detail: 2 });
    fireEvent.doubleClick(card);
    const dialog = await screen.findByRole("dialog", { name: ticket.ref });
    expect(layout.state.regions.main.activeSurfaceId).toBe(railTab);

    // The story strip: Subtask of the story, and where it stands.
    const strip = await within(dialog).findByRole("navigation", { name: "Parent tasks" });
    expect(strip.textContent).toContain("Subtask of");
    expect(strip.querySelector(".lens-task-path-position")?.textContent).toBe("1 of 1");

    // The due date sits with the status (C-121).
    expect(within(dialog).getByText("Due 2026-12-09")).toBeTruthy();

    // Close: Done or Abandon, with an optional note (triage's gate 2).
    fireEvent.click(within(dialog).getByRole("button", { name: "Close ticket" }));
    const panel = within(dialog).getByRole("form", { name: /^Close T-31/ });
    expect(within(panel).getByRole("button", { name: "Done" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(panel).getByRole("button", { name: "Abandon" })).toBeTruthy();
    expect(within(panel).getByRole("textbox", { name: "Closing note (optional)" })).toBeTruthy();
    fireEvent.click(within(panel).getByRole("button", { name: "Cancel" }));

    // The discussion is in view with its composer, nothing to open first.
    expect(await within(dialog).findByText("No comments yet.")).toBeTruthy();
    expect(within(dialog).getByRole("textbox", { name: "Start a comment thread" })).toBeTruthy();

    // Dock in right rail: back to the tab it came from.
    act(() => { fireEvent.click(within(dialog).getByRole("button", { name: "Dock in right rail" })); });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(layout.state.regions.main.activeSurfaceId).toBe(railTab);
  } finally {
    cleanup();
    await extension.dispose();
  }
});
