// @vitest-environment jsdom
// Close controls on the card and the row menu (gate 2, manager): Close…
// opens the shared close controls (Done or Abandon, with an optional note);
// a closed ticket offers Reopen. The controls are the ticket lane's
// TicketCloseControls, reused as they are.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { resetProjectTabBoardScopesForTest } from "@/ui/extensions/action-board/actionBoardStore";
import { ActionBoardProjectView } from "@/ui/extensions/action-board/ActionBoardSurface";
import { installLensRuntime } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import * as domain from "../implementations/tauriDomains";
import type { PersistedActionItem } from "../implementations/tauriDomains";
import { createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime } from "./__tests__/fakeActionItemsBackend";

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useOpenTaskTabReplacing: () => null,
  useNavigation: () => ({ to: vi.fn(), record: vi.fn() }),
  useLayoutPortOptional: () => ({ closeRegion: vi.fn() }), useLayoutOnPress: () => ({ closeRegion: vi.fn() }),
  useOpenExtensionSurface: () => vi.fn(),
  getMessages: async () => [],
}));

const backend = createFakeActionItemsBackend();
const closeBoardItem = vi.fn(domain.closeBoardItem);

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

function item(id: string, patch: Partial<PersistedActionItem> = {}): PersistedActionItem {
  return {
    ...EMPTY_DRAFT, id, title: id, project: "Project One", egregoreProjectId: "p1", createdAt: 1, updatedAt: 1,
    ...patch, metadata: {},
  } as PersistedActionItem;
}

const tab = () => within(screen.getByTestId("project-tab"));
const updates = () => backend.state.calls.filter((call) => call.command === "board.item_update");

async function flush() {
  await act(async () => {
    for (let round = 0; round < 3; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  resetProjectTabBoardScopesForTest();
  backend.install();
  installLensRuntime(createTestRuntime({
    actionItems: { ...domainActionItemsRuntime(), closeBoardItem },
    comments: domainCommentsRuntime(),
    projects: { list: domain.listProjects } as unknown as ReturnType<typeof createTestRuntime>["projects"],
  }));
  backend.table.set("a1", item("a1", { ref: "T-41", title: "Wire it", status: "in_progress", updatedAt: 3 }));
  backend.table.set("a2", item("a2", { ref: "T-52", title: "Shipped", status: "done", completedAt: 2, updatedAt: 2 }));
});

afterEach(async () => {
  cleanup();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

async function boardView() {
  render(<Bridge><div data-testid="project-tab"><ActionBoardProjectView projectId="p1" projectName="Project One" /></div></Bridge>);
  await waitFor(() => expect(tab().getByText("Wire it")).toBeTruthy());
  fireEvent.click(tab().getByRole("button", { name: "Board" }));
  await waitFor(() => expect(screen.getByTestId("project-tab").querySelector('.lens-board-kanban-card [data-ticket="a1"]')).toBeTruthy());
}

const card = (id: string) => screen.getByTestId("project-tab").querySelector(`.lens-board-kanban-card:has([data-ticket="${id}"])`) as HTMLElement;

describe("Close controls on a board card", () => {
  it("blocks repeat Done submissions after server refusal, but not Abandon", async () => {
    closeBoardItem.mockResolvedValueOnce({ ok: false, code: "NOT_READY", message: "Agent close refused" });
    await boardView();
    fireEvent.keyDown(within(card("a1")).getByRole("button", { name: "More actions for Wire it" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: /Close/ }));
    const dialog = within(await screen.findByRole("dialog", { name: /Close T-41/ }));
    const submit = dialog.getByRole("button", { name: "Close as Done" }) as HTMLButtonElement;
    fireEvent.click(submit);
    await dialog.findByText("Agent close refused");
    expect(submit.disabled).toBe(true);
    fireEvent.keyDown(dialog.getByRole("textbox"), {key:"Enter"});
    expect(closeBoardItem).toHaveBeenCalledOnce();
    fireEvent.click(dialog.getByRole("button", { name:"Abandon" }));
    expect(submit.disabled).toBe(false);
  });
  it("closes a ticket as Done with a note from the card's menu", async () => {
    const ready = item("a1", { ref: "T-41", title: "Wire it", status: "ready", updatedAt: 3 });
    backend.table.set("a1", ready);
    const columns = await domain.listActionColumns("p1");
    columns.columns.push({ ...columns.columns[0], id: "ready", name: "Ready", kind: "review", position: 8 });
    backend.columns.set("p1", columns);
    closeBoardItem.mockResolvedValueOnce({ ok: true, canonicalItem: { ...ready, status: "done", updatedAt: 4 } });
    await boardView();
    fireEvent.keyDown(within(card("a1")).getByRole("button", { name: "More actions for Wire it" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: /Close/ }));
    const dialog = within(await screen.findByRole("dialog", { name: /Close T-41/ }));
    expect(dialog.getByRole("button", { name: "Done" })).toBeTruthy();
    expect(dialog.getByRole("button", { name: "Abandon" })).toBeTruthy();
    fireEvent.change(dialog.getByRole("textbox", { name: "Closing note (optional)" }), { target: { value: "Landed in r12" } });
    fireEvent.click(dialog.getByRole("button", { name: "Close as Done" }));
    await waitFor(() => expect(closeBoardItem).toHaveBeenCalledWith({
      itemId: "a1", reason: "Landed in r12", expectedProjectId: "p1", expectedUpdatedAt: 3,
    }));
    expect(updates()).toHaveLength(0);
  });

  it("offers Reopen on a closed ticket's card", async () => {
    await boardView();
    const done = await waitFor(() => {
      const found = card("a2");
      expect(found).toBeTruthy();
      return found;
    });
    fireEvent.keyDown(within(done).getByRole("button", { name: "More actions for Shipped" }), { key: "Enter" });
    expect(screen.getByRole("menuitem", { name: "Reopen" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /Close/ })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Move to Ideas" })).toBeTruthy();
  });
});
