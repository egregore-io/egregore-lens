// @vitest-environment jsdom
// Story 5 (C-093 to C-102): the board's views. The Projects view is gone
// from the board; the project board has one toolbar (search, quick pills
// with All, the Ideas door, List / Board / Calendar, the List's grouping,
// New ticket); search finds a ticket by its T-ref.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import * as phoneBoard from "@/ui/extensions/action-board/usePhoneBoard";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { resetProjectTabBoardScopesForTest } from "@/ui/extensions/action-board/actionBoardStore";
import { ActionBoardHeaderControls, ActionBoardProjectView, ActionBoardSurface } from "@/ui/extensions/action-board/ActionBoardSurface";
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
    actionItems: domainActionItemsRuntime(),
    comments: domainCommentsRuntime(),
    projects: { list: domain.listProjects } as unknown as ReturnType<typeof createTestRuntime>["projects"],
  }));
  backend.table.set("a1", item("a1", { ref: "T-41", title: "Wire it", status: "todo", updatedAt: 3 }));
  backend.table.set("a2", item("a2", { ref: "T-52", title: "Ship it", status: "in_review", updatedAt: 2 }));
  backend.table.set("i1", item("i1", { ref: "T-60", title: "An idea", idea: true, updatedAt: 1 }));
});

afterEach(async () => {
  cleanup();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("board views", () => {
  it("the global board offers List, Board and Calendar and the Ideas door, never Projects", async () => {
    const props = {
      contract: { params: {}, capabilities: { layout: { available: true } }, actions: { updateParams: vi.fn() } },
      pane: { params: {} },
      updateParams: vi.fn(),
    } as unknown as Parameters<typeof ActionBoardHeaderControls>[0];
    render(<Bridge>
      <ActionBoardHeaderControls {...props} />
      <ActionBoardSurface {...(props as unknown as Parameters<typeof ActionBoardSurface>[0])} />
    </Bridge>);
    for (const name of ["List", "Board", "Calendar"]) expect(screen.getByRole("button", { name })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Projects" })).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: "Ideas: 1" })).toBeTruthy());
  });

  it("the project toolbar holds search, the pills, Ideas, the views, the grouping and New ticket", async () => {
    render(<Bridge><div data-testid="project-tab"><ActionBoardProjectView projectId="p1" projectName="Project One" /></div></Bridge>);
    const toolbar = await waitFor(() => within(tab().getByRole("toolbar", { name: "Project One board" })));
    expect(toolbar.getByRole("textbox", { name: "Search tickets" })).toBeTruthy();
    await waitFor(() => expect(toolbar.getByRole("button", { name: "All: 2 counted" })).toBeTruthy());
    for (const name of [/need you/, /in review/, /blocked/, /stale/]) expect(toolbar.getByRole("button", { name })).toBeTruthy();
    expect(toolbar.getByRole("button", { name: "Ideas: 1" })).toBeTruthy();
    for (const name of ["List", "Board", "Calendar view"]) expect(toolbar.getByRole("button", { name })).toBeTruthy();
    expect(within(toolbar.getByRole("group", { name: "Group by" })).getAllByRole("button").map((b) => b.textContent))
      .toEqual(["Status", "Stories", "Owner", "Priority", "Type"]);
    expect(toolbar.getByRole("button", { name: "New ticket" })).toBeTruthy();
    // The grouping belongs to the List only.
    fireEvent.click(toolbar.getByRole("button", { name: "Board" }));
    expect(toolbar.queryByRole("group", { name: "Group by" })).toBeNull();
  });

  it("shows one phone panorama, follows the chosen stage and preserves quick add", async () => {
    vi.spyOn(phoneBoard, "usePhoneBoard").mockReturnValue(true);
    render(<Bridge><div data-testid="project-tab"><ActionBoardProjectView projectId="p1" projectName="Project One" /></div></Bridge>);
    await tab().findByText("Wire it");
    const group = tab().getByRole("group", { name: "Filter by stage" });
    const lane = within(group).getByRole("button", { name: "In review 1" });
    expect(group.querySelectorAll(".ab-strip")).toHaveLength(1);
    const strip = group.querySelector(".ab-strip")!;
    expect(strip.getAttribute("data-stage")).toBe("open");
    fireEvent.click(lane);
    expect(strip.getAttribute("data-stage")).toBe("review");
    expect(lane.getAttribute("aria-pressed")).toBe("true");
    expect(tab().queryByText("Wire it")).toBeNull();
    expect(tab().getByText("Ship it")).toBeTruthy();
    fireEvent.click(lane);
    expect(strip.getAttribute("data-stage")).toBe("open");
    expect(tab().getByText("Wire it")).toBeTruthy();
    expect(within(group).getByRole("button", { name: "Add a ticket to Todo" })).toBeTruthy();
  });

  it("filters in place by stage, keeps the project scope and can reveal completed tickets", async () => {
    backend.table.set("done", item("done", { title: "Delivered", status: "done" }));
    backend.table.set("other", item("other", { title: "Other project", egregoreProjectId: "p2", status: "todo" }));
    render(<Bridge><div data-testid="project-tab"><ActionBoardProjectView projectId="p1" projectName="Project One" /></div></Bridge>);
    await tab().findByText("Wire it");
    const lanes = within(tab().getByRole("group", { name: "Filter by stage" }));
    expect(document.querySelector(".ab-strip")).toBeNull();
    const todo = lanes.getByRole("button", { name: "To do 1" });
    expect(tab().queryByText("Delivered")).toBeNull();
    fireEvent.click(todo);
    expect(tab().getByText("Wire it")).toBeTruthy();
    expect(tab().queryByText("Other project")).toBeNull();
    expect(tab().queryByText("Ship it")).toBeNull();
    fireEvent.click(todo);
    expect(tab().getByText("Ship it")).toBeTruthy();
    fireEvent.click(tab().getByRole("button", { name: "Done 1" }));
    expect(tab().getByText("Delivered")).toBeTruthy();
    expect(tab().queryByText("Ship it")).toBeNull();
    expect(backend.state.calls.some(call => call.command === "board.item_update")).toBe(false);
  });

  it("finds a ticket by its T-ref", async () => {
    render(<Bridge><div data-testid="project-tab"><ActionBoardProjectView projectId="p1" projectName="Project One" /></div></Bridge>);
    await waitFor(() => expect(tab().getByText("Wire it")).toBeTruthy());
    fireEvent.change(tab().getByRole("textbox", { name: "Search tickets" }), { target: { value: "T-52" } });
    await waitFor(() => expect(tab().queryByText("Wire it")).toBeNull());
    expect(tab().getByText("Ship it")).toBeTruthy();
  });

  // Reviewer's R2 hold (narrow toolbar, 736): a query left behind kept the field
  // open over the pills after blur, so clicks on All and Filter hit search.
  // The field is open only while focused; a query left behind shows as a
  // marked icon named for it; focus reopens it with the query; Escape empties it.
  it("search opens only while focused, and a query left behind shows on its icon", async () => {
    render(<Bridge><div data-testid="project-tab"><ActionBoardProjectView projectId="p1" projectName="Project One" /></div></Bridge>);
    await waitFor(() => expect(tab().getByText("Wire it")).toBeTruthy());
    const input = tab().getByRole("textbox", { name: "Search tickets" }) as HTMLInputElement;
    const wrap = input.closest(".lens-board-search-wrap") as HTMLElement;
    expect(wrap.hasAttribute("data-open")).toBe(false);
    expect(wrap.hasAttribute("data-query")).toBe(false);
    fireEvent.focus(input);
    expect(wrap.hasAttribute("data-open")).toBe(true);
    fireEvent.change(input, { target: { value: "T-52" } });
    await waitFor(() => expect(tab().queryByText("Wire it")).toBeNull());
    fireEvent.blur(input);
    // Blurred with a query: closed, marked, named for the query.
    expect(wrap.hasAttribute("data-open")).toBe(false);
    expect(wrap.getAttribute("data-query")).toBe("true");
    expect(wrap.getAttribute("title")).toBe("Search: T-52");
    expect(tab().getByRole("textbox", { name: "Search: T-52" })).toBe(input);
    // Clicking the icon focuses the field: open again, the query kept.
    fireEvent.focus(input);
    expect(wrap.hasAttribute("data-open")).toBe(true);
    expect(input.value).toBe("T-52");
    // Escape empties it; the list comes back.
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(input.value).toBe(""));
    expect(wrap.hasAttribute("data-query")).toBe(false);
    expect(tab().getByRole("textbox", { name: "Search tickets" })).toBe(input);
    await waitFor(() => expect(tab().getByText("Wire it")).toBeTruthy());
  });
});
