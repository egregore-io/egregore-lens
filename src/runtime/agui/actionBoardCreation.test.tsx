// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExtensionSurfaceRenderProps } from "@/ports";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime } from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { listProjects } from "@/runtime/implementations/tauriDomains";
import { ProjectIntegrationBento } from "@/ui/extensions/projects-dashboard/ProjectIntegrationBento";
import { createActionBoardProjectIntegration } from "@/ui/extensions/action-board/ActionBoardProjectIntegration";
import { ActionBoardNewSurface } from "@/ui/extensions/action-board/ActionBoardCreation";
import { ActionBoardDetailSurface, ActionBoardProjectView } from "@/ui/extensions/action-board/ActionBoardSurface";
import { EMPTY_DRAFT, normalizeActionItem } from "@/ui/extensions/action-board/actionBoardModel";
import { assigneeGroups, EMPTY_LIST_FILTER, filterListItems, filterOptions } from "@/ui/extensions/action-board/actionBoardListModel";
import { globalActionBoardSelection, resetProjectTabBoardScopesForTest } from "@/ui/extensions/action-board/actionBoardStore";
import { ACTION_BOARD_EXTENSION_META, registerActionBoardExtension } from "@/ui/extensions/action-board/register";
import { registerBundledExtension } from "@/stores/extensions/extensionHost";
import { getExtensionSurface } from "@/stores/extensions/extensionStore";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";

const openRail = vi.fn((_ref: string) => "rail-ticket");
vi.mock("@/ui/extensions/host", async (original) => {
  const host = await original<typeof import("@/ui/extensions/host")>();
  return {
    ...host,
    useOpenTaskTabOptional: () => openRail,
    useOpenTaskTabReplacing: () => openRail,
    useProjectCommentDelivery: () => ({ targets: [{ label: "Mara", recipient: { targetId: "a-42" } }] }),
    // T-981 r3: owner names come from the read-only linked-targets hook (the same linked agent).
    useProjectLinkedTargets: () => ({ runtime: {}, loading: false, targets: [{ label: "Mara", recipient: { targetId: "a-42" } }] }),
  };
});
const backend = createFakeActionItemsBackend();
const create = vi.fn(async (item: Parameters<ReturnType<typeof domainActionItemsRuntime>["create"]>[0]) =>
  domainActionItemsRuntime().create({ ...item, ref: "T-27" }));

beforeEach(() => {
  backend.reset();
  backend.install();
  vi.clearAllMocks();
  window.localStorage.clear();
  resetProjectTabBoardScopesForTest();
  installLensRuntime(createTestRuntime({
    actionItems: { ...domainActionItemsRuntime(), create },
    comments: domainCommentsRuntime(),
    projects: { list: listProjects } as never,
  }));
  backend.tracks.set("tr1", { id: "tr1", ref: "TR-1", project_id: "p1", name: "Launch", summary: "",
    position: 0, state: "active", created_at: 1, updated_at: 1 });
  backend.table.set("parent", { ...EMPTY_DRAFT, id: "parent", ref: "T-4", title: "Parent",
    project: "One", egregoreProjectId: "p1", createdAt: 1, updatedAt: 1, labels: ["board"], assignee: { type: "user", id: "a-42" } });
});
// T-981 r2: the Owner picker stores a linked agent by its exact target id (Mara is a-42), the
// comment owner's key; it is shown by name in the picker, the form and the task's owner chip.
afterEach(async () => { cleanup(); await act(async () => undefined); delete window.lensElectron; });

it.each(["project tab", "Overview"])("opens + New from %s in the right rail, cancels or opens the saved alias", async (source) => {
  const extension = registerBundledExtension(ACTION_BOARD_EXTENSION_META, registerActionBoardExtension, { source: "legacy-builtin" });
  function RightRail() {
    const layout = useLayoutPort();
    const surface = layout.state.surfaces[layout.state.regions.right.activeSurfaceId ?? ""];
    if (!surface?.extensionId || surface.extensionSurfaceId !== "action-board-new") return null;
    const Form = getExtensionSurface(surface.extensionId, surface.extensionSurfaceId)?.surface.Render;
    const props = { contract: { params: surface.params, actions: { close: () => layout.closeSurface(surface.id) } } };
    return Form ? <Form {...props as unknown as ExtensionSurfaceRenderProps} /> : null;
  }
  try {
    render(<WorkbenchEngineProvider><LayoutStoreProvider ephemeral>
      {source === "project tab" ? <ActionBoardProjectView projectId="p1" projectName="One" /> :
        <ProjectIntegrationBento state={{ status: "ready", pluginId: "lens.action-board", version: "1", contract: createActionBoardProjectIntegration() }}
          expanded projectId="p1" projectName="One" runtimeLinks={[]} selectedId={null} onSelect={vi.fn()} onNavigate={vi.fn()} />}
      <RightRail />
    </LayoutStoreProvider></WorkbenchEngineProvider>);
    await screen.findByText("Parent");
    fireEvent.click(screen.getByRole("button", { name: "New ticket" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Canceled" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Title")).toBeNull();
    expect(create).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "New ticket" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Real ticket" } });
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Evidence" } });
    fireEvent.click(screen.getByRole("button", { name: "Bug" }));
    fireEvent.click(screen.getByRole("button", { name: "High" }));
    fireEvent.click(screen.getByRole("button", { name: "board" }));
    const assignee = screen.getByRole("option", { name: "Mara" }) as HTMLOptionElement;
    fireEvent.change(screen.getByLabelText("Assignee"), { target: { value: assignee.value } });
    fireEvent.change(screen.getByLabelText("Parent ticket"), { target: { value: "parent" } });
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "in_progress" } });
    await screen.findByRole("option", { name: "Launch" });
    fireEvent.change(screen.getByLabelText("Track"), { target: { value: "tr1" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(openRail).toHaveBeenCalled());
    expect(openRail.mock.calls.at(-1)?.[0]).toBe("T-27");
    expect(create).toHaveBeenCalledTimes(1);
    expect([...backend.table.values()].find(item => item.title === "Real ticket")).toMatchObject({
      description: "Evidence", project: "One", egregoreProjectId: "p1", parent_id: "parent", assignee: { type: "user", id: "a-42" },
      status: "in_progress", priority: "high", trackId: "tr1", labels: ["type:bug", "board"],
    });
    const rows = [...backend.table.values()].map(item => normalizeActionItem(item)!);
    expect(filterOptions(rows).assignees).toEqual(["a-42"]);
    expect(assigneeGroups(rows).map(group => [group.label, group.rows.length])).toEqual([["a-42", 2]]);
    expect(filterListItems(rows, { ...EMPTY_LIST_FILTER, assignees: new Set(["a-42"]) },
      { now: Date.now(), scope: "p1", discussions: new Map() })).toHaveLength(2);
  } finally {
    cleanup();
    await extension.dispose();
  }
});

it("detail assigns the same linked owner as New", async () => {
  const ticket = backend.table.get("parent")!;
  backend.table.set("parent", { ...ticket, assignee: EMPTY_DRAFT.assignee });
  globalActionBoardSelection.write(ticket.id);
  const props = { contract: { actions: { close: vi.fn() } } };
  render(<WorkbenchEngineProvider><LayoutStoreProvider ephemeral>
    <ActionBoardDetailSurface {...props as unknown as ExtensionSurfaceRenderProps} />
  </LayoutStoreProvider></WorkbenchEngineProvider>);
  fireEvent.keyDown(await screen.findByRole("button", { name: "Change owner: none" }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Mara" }));
  await waitFor(() => expect(backend.table.get("parent")?.assignee).toEqual({ type: "user", id: "a-42" }));
  expect(await screen.findByRole("button", { name: "Change owner: Mara" })).toBeTruthy();
});

it.each([
  ["Mara", { type: "user", id: "a-42" }],
  ["Mara (profile)", { type: "profile", id: "Mara" }],
  ["QA", { type: "squad", id: "QA" }],
] as const)("persists the selected owner %s when a linked agent and a stored profile share a name", async (label, expected) => {
  const parent = backend.table.get("parent")!;
  backend.table.set("parent", { ...parent, assignee: { type: "profile", id: "Mara" } });
  backend.table.set("squad", { ...parent, id: "squad", title: "Squad task", assignee: { type: "squad", id: "QA" } });
  const props = { contract: { params: { projectId: "p1", project: "One" }, actions: { close: vi.fn() } } };
  render(<ActionBoardNewSurface {...props as unknown as ExtensionSurfaceRenderProps} />);
  await screen.findByRole("option", { name: "QA" });
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Assigned" } });
  const option = screen.getByRole("option", { name: label }) as HTMLOptionElement;
  fireEvent.change(screen.getByLabelText("Assignee"), { target: { value: option.value } });
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  await waitFor(() => expect([...backend.table.values()].find(item => item.title === "Assigned")?.assignee).toEqual(expected));
});

it.each(["List", "Board"])("quick-add in %s uses the group's status and Escape cancels the next entry", async (view) => {
  render(<ActionBoardProjectView projectId="p1" projectName="One" />);
  await screen.findByText("Parent");
  if (view === "Board") fireEvent.click(screen.getByRole("button", { name: "Board" }));
  fireEvent.click(screen.getByRole("button", { name: /Add a ticket to In progress/i }));
  const input = screen.getByRole("textbox", { name: "New ticket title" });
  fireEvent.change(input, { target: { value: "Second" } });
  fireEvent.submit(input.closest("form")!);
  await waitFor(() => expect(input).toHaveProperty("value", ""));
  expect([...backend.table.values()].find(item => item.title === "Second")).toMatchObject({ status: "in_progress", egregoreProjectId: "p1" });
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.queryByRole("textbox", { name: "New ticket title" })).toBeNull();
  expect(create).toHaveBeenCalledTimes(1);
});

it("keeps a quick-add title through a refusal and shares one write while Enter is pending", async () => {
  render(<ActionBoardProjectView projectId="p1" projectName="One" />);
  await screen.findByText("Parent");
  fireEvent.click(screen.getByRole("button", { name: /Add a ticket to Todo/i }));
  const input = screen.getByRole("textbox", { name: "New ticket title" }) as HTMLInputElement;
  let refuse!: (error: Error) => void;
  create.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject; }));
  fireEvent.change(input, { target: { value: "Retry later" } });
  fireEvent.submit(input.form!);
  fireEvent.submit(input.form!);
  expect(create).toHaveBeenCalledTimes(1);
  expect(input.readOnly).toBe(true);
  await act(async () => refuse(new Error("offline")));
  expect(input.value).toBe("Retry later");
  expect(input.readOnly).toBe(false);
  expect(screen.getByRole("alert").textContent).toMatch(/offline/i);
  fireEvent.submit(input.form!);
  await waitFor(() => expect(input.value).toBe(""));
  expect([...backend.table.values()].filter(item => item.title === "Retry later")).toHaveLength(1);
});

it("renders project tickets in an embed without rail providers and disables its rail-only New button", async () => {
  render(<ActionBoardProjectView projectId="p1" projectName="One" />);
  await screen.findByText("Parent");
  expect(screen.getByRole("button", { name: "New ticket" })).toHaveProperty("disabled", true);
});
