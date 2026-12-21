// @vitest-environment jsdom
// Story 4 in the real project board (rulings 3, C-109 to C-116): Ideas is the
// board's uncounted place (jot, note, Promote to a ticket in a
// chosen column, discard; Move to Ideas from a ticket's menu), and a column
// switched out of metrics leaves the board header and the quick pills alike.
// Store, columns, decoder and bridge are real; the backend is the fake.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { builtInColumns } from "@/stores/actionColumns/actionColumns";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { resetProjectTabBoardScopesForTest } from "@/ui/extensions/action-board/actionBoardStore";
import { ActionBoardHeaderControls, ActionBoardProjectView, ActionBoardSurface } from "@/ui/extensions/action-board/ActionBoardSurface";
import { __ideasJotsTest } from "@/ui/extensions/action-board/ActionBoardIdeas";
import { installLensRuntime } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import * as domain from "../implementations/tauriDomains";
import type { PersistedActionItem } from "../implementations/tauriDomains";
import { createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime } from "./__tests__/fakeActionItemsBackend";

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useOpenTaskTabReplacing: () => null,
  useNavigation: () => ({ to: vi.fn(), record: vi.fn() }),
  useLayoutPortOptional: () => ({ closeRegion: vi.fn() }),
  useOpenExtensionSurface: () => vi.fn(),
  getMessages: async () => [],
}));

const backend = createFakeActionItemsBackend();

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
const rowTitles = () => Array.from(screen.getByTestId("project-tab").querySelectorAll(".lens-abl-tt")).map((node) => node.textContent);
const updates = () => backend.state.calls.filter((call) => call.command === "board.item_update");

async function flush() {
  await act(async () => {
    for (let round = 0; round < 3; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function renderTab() {
  return render(
    <Bridge>
      <div data-testid="project-tab"><ActionBoardProjectView projectId="p1" projectName="Project One" /></div>
    </Bridge>,
  );
}

beforeEach(() => {
  __ideasJotsTest.reset();
  backend.reset();
  window.localStorage.clear();
  resetProjectTabBoardScopesForTest();
  backend.install();
  installLensRuntime(createTestRuntime({
    actionItems: domainActionItemsRuntime(),
    comments: domainCommentsRuntime(),
    projects: { list: domain.listProjects } as unknown as ReturnType<typeof createTestRuntime>["projects"],
  }));
  const board = builtInColumns("p1");
  backend.columns.set("p1", { ...board, columns: board.columns.map((column) => column.id === "in_review" ? { ...column, counts_in_metrics: false } : column) });
  backend.table.set("a1", item("a1", { ref: "T-1", title: "Wire it", status: "todo", updatedAt: 4 }));
  backend.table.set("a2", item("a2", { ref: "T-2", title: "Parked review", status: "in_review", updatedAt: 3 }));
  backend.table.set("a3", item("a3", { ref: "T-3", title: "Ship it", status: "in_progress", updatedAt: 2 }));
  backend.table.set("i1", item("i1", { ref: "T-4", title: "Pin a hover card", status: "todo", idea: true, updatedAt: 1 }));
});

afterEach(async () => {
  cleanup();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("the project board: one counting rule", () => {
  it("leaves the uncounted column and Ideas out of the header and the quick pills, and keeps the ticket on the board", async () => {
    renderTab();
    await waitFor(() => expect(rowTitles()).toContain("Parked review"));
    expect(rowTitles()).not.toContain("Pin a hover card");
    await waitFor(() => expect(tab().getByRole("button", { name: "All: 2 counted" })).toBeTruthy());
    expect(tab().getByRole("button", { name: "All: 2 counted" }).getAttribute("title")).toBe("1 more in columns left out of metrics");
    expect(tab().getByRole("button", { name: "0 in review" })).toBeTruthy();
    const review = screen.getByTestId("project-tab").querySelector('[data-group="in_review"]') as HTMLElement;
    expect(within(review).getByText("not counted")).toBeTruthy();
  });
});

describe("Ideas", () => {
  it("opens from the Ideas door with its count, and jots a line into this project", async () => {
    renderTab();
    const door = await waitFor(() => {
      const button = tab().getByRole("button", { name: /Ideas/ });
      expect(button.textContent).toContain("1");
      return button;
    });
    fireEvent.click(door);
    expect(door.getAttribute("aria-pressed")).toBe("true");
    expect(tab().getByText("Pin a hover card")).toBeTruthy();
    expect(tab().getByText("never counted")).toBeTruthy();
    const input = tab().getByRole("textbox", { name: "New idea" });
    fireEvent.change(input, { target: { value: "Agents react with an emoji" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(tab().getByText("Agents react with an emoji")).toBeTruthy());
    const created = backend.state.calls.find((call) => call.command === "board.item_create")!;
    expect(created.args.item).toMatchObject({ title: "Agents react with an emoji", idea: true, egregoreProjectId: "p1" });
  });

  // Reviewer's source hold (32dd21dd, P1): a refused save never erases the jot;
  // newer typing in the field is kept apart from it.
  it("keeps a jot whose save failed, apart from newer typing, and retries it", async () => {
    renderTab();
    fireEvent.click(await waitFor(() => tab().getByRole("button", { name: /Ideas/ })));
    const bridge = window.lensElectron!;
    const invoke = bridge.invoke.bind(bridge);
    let refuse = true;
    (bridge as { invoke: typeof invoke }).invoke = ((command: string, args?: Record<string, unknown>) =>
      command === "board.item_create" && refuse ? Promise.reject(new Error("store is busy")) : invoke(command, args)) as typeof invoke;
    const input = tab().getByRole("textbox", { name: "New idea" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "First thought" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.change(input, { target: { value: "Second, still typing" } });
    const unsaved = await waitFor(() => {
      const list = tab().getByRole("list", { name: "Ideas not saved yet" });
      expect(within(list).getByText("Not saved")).toBeTruthy();
      return within(list);
    });
    expect(unsaved.getByText("First thought")).toBeTruthy();
    expect(input.value).toBe("Second, still typing");
    expect(tab().getByRole("alert").textContent).toContain("store is busy");
    refuse = false;
    fireEvent.click(unsaved.getByRole("button", { name: "Retry First thought" }));
    await waitFor(() => expect(tab().queryByRole("list", { name: "Ideas not saved yet" })).toBeNull());
    expect(tab().getByText("First thought")).toBeTruthy();
    expect(input.value).toBe("Second, still typing");
  });

  it("retains a refused jot when leaving Ideas and coming back", async () => {
    renderTab();
    fireEvent.click(await waitFor(() => tab().getByRole("button", { name: /Ideas/ })));
    const bridge = window.lensElectron!;
    const invoke = bridge.invoke.bind(bridge);
    (bridge as { invoke: typeof invoke }).invoke = ((command: string, args?: Record<string, unknown>) =>
      command === "board.item_create" ? Promise.reject(new Error("store is busy")) : invoke(command, args)) as typeof invoke;
    const input = tab().getByRole("textbox", { name: "New idea" });
    fireEvent.change(input, { target: { value: "Keep this unsaved idea" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await tab().findByRole("button", { name: "Retry Keep this unsaved idea" });
    fireEvent.click(tab().getByRole("button", { name: "List" }));
    expect(tab().queryByRole("textbox", { name: "New idea" })).toBeNull();
    fireEvent.click(tab().getByRole("button", { name: /Ideas/ }));
    expect(tab().getByRole("button", { name: "Retry Keep this unsaved idea" })).toBeTruthy();
  });

  // Reviewer's source hold (32dd21dd, P2): from Track Overview, the Ideas door opens Ideas.
  it("opens Ideas from Track Overview", async () => {
    backend.seedTrack({ project_id: "p1", name: "Design" });
    renderTab();
    const overview = await waitFor(() => within(tab().getByRole("tablist", { name: "Project tracks" })).getByRole("tab", { name: "Overview" }));
    fireEvent.click(overview);
    await waitFor(() => expect(tab().getByRole("region", { name: "Tracks overview" })).toBeTruthy());
    fireEvent.click(tab().getByRole("button", { name: /Ideas/ }));
    await waitFor(() => expect(tab().getByRole("heading", { name: "Ideas" })).toBeTruthy());
    expect(tab().queryByRole("region", { name: "Tracks overview" })).toBeNull();
    expect(tab().getByText("Pin a hover card")).toBeTruthy();
  });

  // Reviewer's source hold (47565543, P2): on the global board filtered to a
  // project, Track Overview gives way to Ideas from the header's Ideas door.
  it("opens Ideas from Track Overview on the global board filtered to a project", async () => {
    backend.seedTrack({ project_id: "p1", name: "Design" });
    function Global() {
      const [params, setParams] = useState<Record<string, unknown>>({ projectId: "p1", project: "Project One", track: "overview" });
      const update = (patch: Record<string, unknown>) => setParams((current) => ({ ...current, ...patch }));
      const props = {
        contract: { params, capabilities: { layout: { available: true } }, actions: { updateParams: update, close: vi.fn() } },
        pane: { params },
        updateParams: update,
      };
      return (
        <div data-testid="project-tab">
          <ActionBoardHeaderControls {...(props as unknown as Parameters<typeof ActionBoardHeaderControls>[0])} />
          <ActionBoardSurface {...(props as unknown as Parameters<typeof ActionBoardSurface>[0])} />
        </div>
      );
    }
    render(<Bridge><Global /></Bridge>);
    await waitFor(() => expect(tab().getByRole("region", { name: "Tracks overview" })).toBeTruthy());
    const door = tab().getByRole("button", { name: /Ideas/ });
    expect(door.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(door);
    await waitFor(() => expect(tab().getByRole("heading", { name: "Ideas" })).toBeTruthy());
    expect(tab().queryByRole("region", { name: "Tracks overview" })).toBeNull();
    expect(tab().getByText("Pin a hover card")).toBeTruthy();
  });

  // Gate 2 (Visitor, fix 5): in Ideas the only way in is the jot box.
  it("shows no New action and no New ticket in Ideas, only the jot box", async () => {
    renderTab();
    await waitFor(() => expect(tab().getByRole("button", { name: "New action" })).toBeTruthy());
    expect(tab().getByRole("button", { name: "New ticket" })).toBeTruthy();
    fireEvent.click(tab().getByRole("button", { name: /Ideas/ }));
    expect(tab().getByRole("textbox", { name: "New idea" })).toBeTruthy();
    expect(tab().queryByRole("button", { name: "New action" })).toBeNull();
    // Nor the toolbar's New ticket (coordinator's ruling on Reviewer's question).
    expect(tab().queryByRole("button", { name: "New ticket" })).toBeNull();
    fireEvent.click(tab().getByRole("button", { name: "List" }));
    expect(tab().getByRole("button", { name: "New action" })).toBeTruthy();
    expect(tab().getByRole("button", { name: "New ticket" })).toBeTruthy();
    for (const view of ["Board", "Calendar view"]) {
      fireEvent.click(tab().getByRole("button", { name: view }));
      expect(tab().getByRole("button", { name: "New ticket" })).toBeTruthy();
    }
  });

  it("promotes an idea to a ticket in a planning column, and discards another", async () => {
    backend.table.set("i2", item("i2", { ref: "T-5", title: "Drop me", idea: true, updatedAt: 0 }));
    renderTab();
    fireEvent.click(await waitFor(() => tab().getByRole("button", { name: /Ideas/ })));
    await waitFor(() => expect(tab().getByText("Drop me")).toBeTruthy());
    const row = tab().getByText("Pin a hover card").closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "Promote" }));
    const panel = within(screen.getByRole("dialog", { name: "Promote Pin a hover card" }));
    expect(panel.queryByRole("radiogroup", { name: "Kind" })).toBeNull();
    expect(panel.queryByRole("radio", { name: "In Progress" })).toBeNull();
    expect(panel.queryByRole("radio", { name: "Done" })).toBeNull();
    fireEvent.click(panel.getByRole("radio", { name: "Backlog" }));
    fireEvent.click(panel.getByRole("button", { name: "Create ticket" }));
    await waitFor(() => expect(updates().at(-1)?.args).toMatchObject({ id: "i1", patch: { idea: false, kind: "ticket", status: "backlog" } }));
    fireEvent.click(tab().getByRole("button", { name: "Discard Drop me" }));
    await waitFor(() => expect(backend.table.has("i2")).toBe(false));
  });

  it("keeps a note on an idea", async () => {
    renderTab();
    fireEvent.click(await waitFor(() => tab().getByRole("button", { name: /Ideas/ })));
    fireEvent.click(await waitFor(() => tab().getByRole("button", { name: "Pin a hover card" })));
    const note = tab().getByRole("textbox", { name: "Note for Pin a hover card" });
    fireEvent.change(note, { target: { value: "Could reuse the report data." } });
    fireEvent.blur(note);
    await waitFor(() => expect(updates().at(-1)?.args).toMatchObject({ id: "i1", patch: { description: "Could reuse the report data." } }));
  });

  it("takes a ticket off the board from its row menu: Move to Ideas", async () => {
    renderTab();
    await waitFor(() => expect(rowTitles()).toContain("Wire it"));
    const row = screen.getByTestId("project-tab").querySelector('[data-ticket="a1"]') as HTMLElement;
    fireEvent.keyDown(within(row).getByRole("button", { name: "More actions for Wire it" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to Ideas" }));
    await waitFor(() => expect(updates().at(-1)?.args).toMatchObject({ id: "a1", patch: { idea: true } }));
    await waitFor(() => expect(rowTitles()).not.toContain("Wire it"));
  });
});
