// @vitest-environment jsdom
// Story 3 in the real project board (C-104 to C-108, ruling 2): the List
// groups by Stories, a story shows its subtasks and progress, Add subtask
// sits at the end of each story, and Group into a story turns picked loose
// tickets into a new story's subtasks in one write.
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

const root = () => screen.getByTestId("project-tab");
const tab = () => within(root());

async function flush() {
  await act(async () => {
    for (let round = 0; round < 3; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function openStories() {
  render(
    <Bridge>
      <div data-testid="project-tab"><ActionBoardProjectView projectId="p1" projectName="Project One" /></div>
    </Bridge>,
  );
  await waitFor(() => expect(root().querySelectorAll(".board-line").length).toBeGreaterThan(0));
  fireEvent.keyDown(tab().getByRole("button", { name: "View" }), { key: "Enter" });
  fireEvent.keyDown(await screen.findByRole("menuitem", { name: "Group by" }), { key: "ArrowRight" });
  fireEvent.click(await screen.findByRole("menuitemradio", { name: "Stories" }));
  await waitFor(() => expect(tab().getByText("Not in a story")).toBeTruthy());
}

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  resetProjectTabBoardScopesForTest();
  backend.install();
  installLensRuntime(createTestRuntime({
    actionItems: domainActionItemsRuntime(),
    comments: domainCommentsRuntime(),
    projects: { list: domain.listProjects } as unknown as ReturnType<typeof createTestRuntime>["projects"],
  }));
  backend.table.set("s1", item("s1", { ref: "T-10", title: "One window model", kind: "story", status: "in_progress", updatedAt: 9 }));
  backend.table.set("a1", item("a1", { ref: "T-11", title: "Snap", parent_id: "s1", status: "in_review", updatedAt: 8 }));
  backend.table.set("a2", item("a2", { ref: "T-12", title: "Float", parent_id: "s1", status: "todo", updatedAt: 7 }));
  backend.table.set("l1", item("l1", { ref: "T-13", title: "Loose one", status: "todo", updatedAt: 6 }));
  backend.table.set("l2", item("l2", { ref: "T-14", title: "Loose two", status: "in_progress", updatedAt: 5 }));
});

afterEach(async () => {
  cleanup();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("the project board's List by Stories", () => {
  it("shows each story with its subtasks and progress; a subtask is never a top-level row", async () => {
    await openStories();
    const story = root().querySelector('[data-group="story:s1"]') as HTMLElement;
    expect(within(story).getByText("T-10")).toBeTruthy();
    expect(within(story).getByRole("img", { name: "1 of 2 subtasks in review or done" })).toBeTruthy();
    expect(Array.from(story.querySelectorAll(".board-line-words > b")).map((node) => node.textContent)).toEqual(["Snap", "Float"]);
    const loose = root().querySelector('[data-group="loose"]') as HTMLElement;
    expect(Array.from(loose.querySelectorAll(".board-line-words > b")).map((node) => node.textContent).sort()).toEqual(["Loose one", "Loose two"]);
  });

  it("adds a subtask at the end of a story", async () => {
    await openStories();
    const story = root().querySelector('[data-group="story:s1"]') as HTMLElement;
    fireEvent.click(within(story).getByRole("button", { name: "Add subtask" }));
    const field = within(story).getByRole("textbox", { name: "New subtask of One window model" });
    fireEvent.change(field, { target: { value: "Peek" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => {
      const created = backend.state.calls.find((call) => call.command === "board.item_create");
      expect(created?.args.item).toMatchObject({ title: "Peek", parent_id: "s1", egregoreProjectId: "p1" });
    });
  });

  it("groups picked loose tickets into a new story in one write", async () => {
    await openStories();
    const loose = () => root().querySelector('[data-group="loose"]') as HTMLElement;
    fireEvent.click(within(loose()).getByRole("button", { name: "Group into a story…" }));
    const create = within(loose()).getByRole("button", { name: "Create story" });
    expect((create as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(loose()).getByRole("checkbox", { name: "Pick T-13 Loose one" }));
    fireEvent.click(within(loose()).getByRole("checkbox", { name: "Pick T-14 Loose two" }));
    fireEvent.change(within(loose()).getByRole("textbox", { name: "Story name" }), { target: { value: "Window polish" } });
    fireEvent.click(within(loose()).getByRole("button", { name: "Create story" }));
    await waitFor(() => {
      const call = backend.state.calls.find((entry) => entry.command === "projects.action_items_group_into_story");
      // Fenced at the write door with the snapshot each ticket was picked from.
      expect(call?.args).toEqual({ project_id: "p1", title: "Window polish", item_ids: ["l1", "l2"], expected_updated_at: { l1: 6, l2: 5 } });
    });
    await waitFor(() => expect(tab().getByText("Window polish")).toBeTruthy());
    const story = tab().getByText("Window polish").closest("section") as HTMLElement;
    expect(Array.from(story.querySelectorAll(".board-line-words > b")).map((node) => node.textContent).sort()).toEqual(["Loose one", "Loose two"]);
    expect(root().querySelector('[data-group="loose"]')!.querySelectorAll(".board-line")).toHaveLength(0);
  });

  // Reviewer's source hold (32dd21dd, P1): a repeat while a create is in flight
  // sends nothing; one story, and the tickets stay in it.
  it("sends one write for a repeated Create story while the first is in flight", async () => {
    await openStories();
    backend.state.holdGroups = true;
    const loose = () => root().querySelector('[data-group="loose"]') as HTMLElement;
    fireEvent.click(within(loose()).getByRole("button", { name: "Group into a story…" }));
    fireEvent.click(within(loose()).getByRole("checkbox", { name: "Pick T-13 Loose one" }));
    const name = within(loose()).getByRole("textbox", { name: "Story name" });
    fireEvent.change(name, { target: { value: "Window polish" } });
    fireEvent.click(within(loose()).getByRole("button", { name: "Create story" }));
    fireEvent.keyDown(name, { key: "Enter" });
    fireEvent.keyDown(name, { key: "Enter" });
    expect((within(loose()).getByRole("button", { name: "Creating…" }) as HTMLButtonElement).disabled).toBe(true);
    await flush();
    const groups = () => backend.state.calls.filter((entry) => entry.command === "projects.action_items_group_into_story");
    expect(groups()).toHaveLength(1);
    backend.releaseHeldGroups();
    await waitFor(() => expect(tab().getByText("Window polish")).toBeTruthy());
    expect(groups()).toHaveLength(1);
    expect([...backend.table.values()].filter((entry) => entry.kind === "story" && entry.title === "Window polish")).toHaveLength(1);
  });

  it("is refused at the write door when a picked ticket changed meanwhile, and says so", async () => {
    await openStories();
    const loose = () => root().querySelector('[data-group="loose"]') as HTMLElement;
    fireEvent.click(within(loose()).getByRole("button", { name: "Group into a story…" }));
    fireEvent.click(within(loose()).getByRole("checkbox", { name: "Pick T-13 Loose one" }));
    // Another writer edits the ticket after it was picked.
    backend.table.set("l1", { ...backend.table.get("l1")!, updatedAt: 99 });
    fireEvent.change(within(loose()).getByRole("textbox", { name: "Story name" }), { target: { value: "Late" } });
    fireEvent.click(within(loose()).getByRole("button", { name: "Create story" }));
    await waitFor(() => expect(tab().getByRole("alert").textContent).toContain("changed since you picked it"));
    expect(backend.table.get("l1")!.parent_id ?? null).toBeNull();
  });

  it("marks a subtask with its story's chip in the Status grouping", async () => {
    render(
      <Bridge>
        <div data-testid="project-tab"><ActionBoardProjectView projectId="p1" projectName="Project One" /></div>
      </Bridge>,
    );
    await waitFor(() => expect(tab().getAllByRole("button", { name: "Open story T-10" })).toHaveLength(2));
  });
});
