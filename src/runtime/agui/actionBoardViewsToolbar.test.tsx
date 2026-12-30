// @vitest-environment jsdom
// Story 5 (C-093 to C-102): the board's views. The Projects view is gone
// from the board; the project board has one toolbar (search, quick pills
// with All, the Ideas door, List / Board / Calendar, the List's grouping,
// New ticket); search finds a ticket by its T-ref.
import { standOnPhone } from "@/testing/phone";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import * as phoneBoard from "@/ui/extensions/action-board/usePhoneBoard";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { resetProjectTabBoardScopesForTest } from "@/ui/extensions/action-board/actionBoardStore";
import { ActionBoardHeaderControls, ActionBoardProjectView, ActionBoardSurface } from "@/ui/extensions/action-board/ActionBoardSurface";
import { writeTicketViewPrefs } from "@/ui/extensions/action-board/settings/ticketViewPrefs";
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

/** Opens one part of the menu that says what the board shows. */
async function inView(part: string) {
  fireEvent.keyDown(tab().getByRole("button", { name: "View" }), { key: "Enter" });
  fireEvent.keyDown(await screen.findByRole("menuitem", { name: part }), { key: "ArrowRight" });
}

describe("board views", () => {
  it("the global board offers the list, the kanban and Ideas, never Projects", async () => {
    const props = {
      contract: { params: {}, capabilities: { layout: { available: true } }, actions: { updateParams: vi.fn() } },
      pane: { params: {} },
      updateParams: vi.fn(),
    } as unknown as Parameters<typeof ActionBoardHeaderControls>[0];
    render(<Bridge>
      <ActionBoardHeaderControls {...props} />
      <ActionBoardSurface {...(props as unknown as Parameters<typeof ActionBoardSurface>[0])} />
    </Bridge>);
    for (const name of ["List", "Kanban"]) expect(await screen.findByRole("button", { name })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Projects" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("button", { name: "View" }), { key: "Enter" });
    expect((await screen.findByRole("menuitem", { name: /^Ideas/ })).textContent).toContain("1");
  });

  it("the global board has a calendar under View and opens on it where that is chosen; a project's board has none", async () => {
    const update = vi.fn();
    const props = (params: Record<string, unknown>) => ({
      contract: { params, capabilities: { layout: { available: true } }, actions: { updateParams: update } }, pane: { params }, updateParams: update,
    }) as unknown as Parameters<typeof ActionBoardSurface>[0];
    const { unmount } = render(<Bridge><ActionBoardSurface {...props({})} /></Bridge>);
    fireEvent.keyDown(await screen.findByRole("button", { name: "View" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Calendar" }));
    await waitFor(() => expect(update).toHaveBeenCalledWith(expect.objectContaining({ view: "calendar" })));
    unmount();
    writeTicketViewPrefs({ defaultView: "calendar" });
    render(<Bridge><ActionBoardSurface {...props({})} /></Bridge>);
    expect(await screen.findByRole("button", { name: "Leave Calendar" })).toBeTruthy();
    cleanup();
    render(<Bridge><div data-testid="project-tab"><ActionBoardProjectView projectId="p1" projectName="Project One" /></div></Bridge>);
    fireEvent.keyDown(await tab().findByRole("button", { name: "View" }), { key: "Enter" });
    expect(await screen.findByRole("menuitem", { name: "Show" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Calendar" })).toBeNull();
    writeTicketViewPrefs({ defaultView: "list" });
  });

  it("the project board has one bar: finding, the views, what else is shown, and a new ticket", async () => {
    render(<Bridge><div data-testid="project-tab"><ActionBoardProjectView projectId="p1" projectName="Project One" /></div></Bridge>);
    const bar = within(await tab().findByRole("toolbar", { name: "Action Board" }));
    expect(bar.getByRole("textbox", { name: "Find a ticket" })).toBeTruthy();
    for (const name of ["List", "Kanban", "View", "New ticket"]) expect(bar.getByRole("button", { name })).toBeTruthy();
    await inView("Group by");
    expect((await screen.findAllByRole("menuitemradio")).map((choice) => choice.textContent))
      .toEqual(expect.arrayContaining(["Status", "Stories", "Owner", "Priority", "Type"]));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    // The grouping belongs to the list only.
    fireEvent.click(bar.getByRole("button", { name: "Kanban", hidden: true }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    fireEvent.keyDown(bar.getByRole("button", { name: "View" }), { key: "Enter" });
    expect(await screen.findByRole("menuitem", { name: "Show" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Group by" })).toBeNull();
  });

  it("shows one phone panorama, follows the chosen stage and preserves quick add", async () => {
    standOnPhone();
    vi.spyOn(phoneBoard, "usePhoneBoard").mockReturnValue(true);
    render(<Bridge><div data-testid="project-tab"><ActionBoardProjectView projectId="p1" projectName="Project One" /></div></Bridge>);
    await tab().findByText("Wire it");
    const group = tab().getByRole("group", { name: "Filter by stage" });
    const lane = within(group).getByRole("button", { name: "In review 1" });
    expect(group.querySelectorAll(".ab-strip")).toHaveLength(1);
    const strip = group.querySelector(".ab-strip")!;
    expect(strip.getAttribute("data-stage")).toBe("all");
    fireEvent.click(lane);
    expect(strip.getAttribute("data-stage")).toBe("review");
    expect(lane.getAttribute("aria-pressed")).toBe("true");
    expect(tab().queryByText("Wire it")).toBeNull();
    expect(tab().getByText("Ship it")).toBeTruthy();
    fireEvent.click(lane);
    expect(strip.getAttribute("data-stage")).toBe("open");
    expect(tab().getByText("Wire it")).toBeTruthy();
    // The stages stand below one another, each with its own way to a new ticket.
    expect(tab().getByRole("button", { name: "Add a ticket to Todo" })).toBeTruthy();
  });

  it("shows one stage at a time, keeps the project scope and can reveal completed tickets", async () => {
    backend.table.set("done", item("done", { title: "Delivered", status: "done" }));
    backend.table.set("other", item("other", { title: "Other project", egregoreProjectId: "p2", status: "todo" }));
    render(<Bridge><div data-testid="project-tab"><ActionBoardProjectView projectId="p1" projectName="Project One" /></div></Bridge>);
    await tab().findByText("Wire it");
    const showOnly = async (stage: RegExp) => {
      await inView("Show");
      fireEvent.click(await screen.findByRole("menuitemradio", { name: stage }));
    };
    expect(tab().queryByText("Delivered")).toBeNull();
    await showOnly(/^To do/);
    expect(tab().getByText("Wire it")).toBeTruthy();
    expect(tab().queryByText("Other project")).toBeNull();
    expect(tab().queryByText("Ship it")).toBeNull();
    fireEvent.click(tab().getByRole("button", { name: "Leave To do" }));
    expect(tab().getByText("Ship it")).toBeTruthy();
    await showOnly(/^Done/);
    expect(tab().getByText("Delivered")).toBeTruthy();
    expect(tab().queryByText("Ship it")).toBeNull();
    expect(backend.state.calls.some(call => call.command === "board.item_update")).toBe(false);
  });

  it("finds a ticket by its T-ref", async () => {
    render(<Bridge><div data-testid="project-tab"><ActionBoardProjectView projectId="p1" projectName="Project One" /></div></Bridge>);
    await waitFor(() => expect(tab().getByText("Wire it")).toBeTruthy());
    fireEvent.change(tab().getByRole("textbox", { name: "Find a ticket" }), { target: { value: "T-52" } });
    await waitFor(() => expect(tab().queryByText("Wire it")).toBeNull());
    expect(tab().getByText("Ship it")).toBeTruthy();
  });

  // Reviewer's R2 hold (narrow toolbar, 736): a query left behind kept the field
  // open over the pills after blur, so clicks on All and Filter hit search.
  // The field is open only while focused; a query left behind shows as a
  // marked icon named for it; focus reopens it with the query; Escape empties it.
  it("search opens only while focused, and a query left behind shows on its icon", async () => {
    standOnPhone();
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
