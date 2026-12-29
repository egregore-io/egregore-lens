// @vitest-environment jsdom
// The Action Board detail editor's Track field, task alias and delete, over
// the REAL store, bindings, decoder and bridge. The fake backend behind
// `window.lensElectron` enforces the C37 track invariant and the C39 delete
// refusal for a task that has comment threads.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import {
  readActionBoardItems,
  writeSelectedActionId,
} from "@/ui/extensions/action-board/actionBoardStore";
import { installLensRuntime } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import * as domain from "../implementations/tauriDomains";
import type { PersistedActionItem } from "../implementations/tauriDomains";
import { ActionBoardDetailSurface } from "@/ui/extensions/action-board/ActionBoardSurface";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "./__tests__/fakeActionItemsBackend";

const backend = createFakeActionItemsBackend();
const close = vi.fn();

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

function action(id: string, patch: Partial<PersistedActionItem> = {}): PersistedActionItem {
  return {
    ...EMPTY_DRAFT,
    id,
    ref: "T-4",
    title: "Plan",
    project: "Project One",
    egregoreProjectId: "p1",
    createdAt: 1,
    updatedAt: 1,
    ...patch,
    metadata: {},
  } as PersistedActionItem;
}

function renderDetail({ bridge = true }: { bridge?: boolean } = {}) {
  const detail = (
    <ActionBoardDetailSurface
      {...({ contract: { actions: { close } } } as unknown as Parameters<
        typeof ActionBoardDetailSurface
      >[0])}
    />
  );
  return render(bridge ? <Bridge>{detail}</Bridge> : detail);
}

async function editTab(name: string) {
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
  fireEvent.click(screen.getByRole("tab", { name }));
}

const trackSelect = () => screen.getByRole("combobox", { name: "Track" }) as HTMLSelectElement;
const projectSelect = () => screen.getByRole("combobox", { name: "Egregore project" }) as HTMLSelectElement;
const optionLabels = (select: HTMLSelectElement) => Array.from(select.options).map((option) => option.text);

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function save() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
  });
  await flush();
}

let design: ReturnType<typeof backend.seedTrack>;
let build: ReturnType<typeof backend.seedTrack>;
let other: ReturnType<typeof backend.seedTrack>;

beforeEach(async () => {
  backend.reset();
  window.localStorage.clear();
  backend.install();
  close.mockClear();
  installLensRuntime(
    createTestRuntime({
      actionItems: domainActionItemsRuntime(),
      comments: domainCommentsRuntime(),
      projects: {
        list: async () => ({
          projects: [
            { id: "p1", name: "Project One" },
            { id: "p2", name: "Project Two" },
          ],
        }),
      } as unknown as ReturnType<typeof createTestRuntime>["projects"],
    }),
  );
  design = backend.seedTrack({ project_id: "p1", name: "Design" });
  build = backend.seedTrack({ project_id: "p1", name: "Build" });
  backend.seedTrack({ project_id: "p1", name: "Old ideas", state: "archived" });
  other = backend.seedTrack({ project_id: "p2", name: "Other" });
  backend.table.set("a1", action("a1", { trackId: design.id }));
  writeSelectedActionId("a1");
});

afterEach(async () => {
  cleanup();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("Action Board task detail", () => {
  it("opens read-only with a live comment box, and changes status from the chip", async () => {
    backend.table.set("a1", action("a1", { description: "First line\nSecond line" }));
    renderDetail();
    expect(await screen.findByRole("heading", { name: "Plan" })).toBeTruthy();
    // Each authored line is its own paragraph (the Markdown renderer arrives as its own chunk).
    expect(await screen.findByText("First line")).toBeTruthy();
    expect(screen.getByText("Second line")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Priority" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    const comments = await screen.findByRole("region", { name: /^(Task|Ticket) comments$/ });
    const composer = await within(comments).findByRole("textbox");
    fireEvent.change(composer, { target: { value: "A read-only view can take a comment" } });
    expect((composer as HTMLTextAreaElement).value).toBe("A read-only view can take a comment");
    const status = screen.getByRole("button", { name: /^Change status/ });
    fireEvent.keyDown(status, { key: "Enter" });
    // Detail status menus offer only real planning/lifecycle commands, never raw writes to workflow columns like Done.
    expect(await screen.findByRole("menuitem", { name: "Backlog" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Close as done…" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Done" })).toBeNull();
    expect(backend.state.updateCalls).toHaveLength(0);
    expect(screen.queryByRole("tablist")).toBeNull();
  });

  it("groups fields into tabs, saves explicitly and cancels the next edit", async () => {
    renderDetail();
    await editTab("Details");
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Details", "Planning", "Links", "More"]);
    const title = screen.getByRole("textbox", { name: "Title" });
    fireEvent.change(title, { target: { value: "Edited plan" } });
    fireEvent.click(screen.getByRole("tab", { name: "Links" }));
    expect(screen.getByRole("textbox", { name: "Branch" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    await save();
    expect(await screen.findByRole("heading", { name: "Edited plan" })).toBeTruthy();
    expect(screen.queryByRole("tablist")).toBeNull();
    await editTab("Details");
    fireEvent.change(screen.getByRole("textbox", { name: "Title" }), { target: { value: "Discard me" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.queryByRole("tablist")).toBeNull();
    await editTab("Details");
    expect((screen.getByRole("textbox", { name: "Title" }) as HTMLInputElement).value).toBe("Edited plan");
  });

  it("retains an unsaved edit when the panel unmounts and opens again", async () => {
    const panel = renderDetail();
    await editTab("Details");
    fireEvent.change(screen.getByRole("textbox", { name: "Title" }), { target: { value: "Unfinished title" } });
    panel.unmount();
    renderDetail();
    expect(await screen.findByRole("heading", { name: "Plan" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    await editTab("Details");
    expect((screen.getByRole("textbox", { name: "Title" }) as HTMLInputElement).value).toBe("Unfinished title");
  });
});

describe("Action Board detail: track", () => {
  it("offers only the task's project tracks, and saves a change and a clearing", async () => {
    renderDetail();
    await editTab("Planning");
    await waitFor(() => expect(trackSelect().value).toBe(design.id));
    expect(optionLabels(trackSelect())).toEqual(["No track", "Design", "Build"]);

    fireEvent.change(trackSelect(), { target: { value: build.id } });
    await save();
    await waitFor(() => expect(backend.table.get("a1")?.trackId).toBe(build.id));
    expect(backend.state.updateCalls.at(-1)?.patch.trackId).toBe(build.id);

    await editTab("Planning");
    fireEvent.change(trackSelect(), { target: { value: "" } });
    await save();
    await waitFor(() => expect(backend.table.get("a1")?.trackId).toBeNull());
  });

  it("clears the track when the task moves to another project", async () => {
    renderDetail();
    await editTab("Planning");
    await waitFor(() => expect(trackSelect().value).toBe(design.id));
    await waitFor(() => expect(optionLabels(projectSelect())).toContain("Project Two"));
    fireEvent.change(projectSelect(), { target: { value: "p2" } });
    expect(trackSelect().value).toBe("");
    await waitFor(() => expect(optionLabels(trackSelect())).toEqual(["No track", "Other"]));
    await save();
    await waitFor(() =>
      expect(backend.table.get("a1")).toMatchObject({ egregoreProjectId: "p2", trackId: null }),
    );
    void other;
  });

  it("shows the backend's refusal and keeps the user's choice unsaved", async () => {
    renderDetail({ bridge: false });
    await editTab("Planning");
    await waitFor(() => expect(trackSelect().value).toBe(design.id));
    fireEvent.change(trackSelect(), { target: { value: build.id } });
    // Another window deletes the chosen track; no change event reaches us.
    await domain.deleteActionTrack(build.id);
    await save();

    const alert = await screen.findByRole("alert");
    // The backend's own words, without only the bridge's transport prefix.
    expect(alert.textContent).toBe(`Not saved: action track not found: ${build.id}`);
    expect(backend.table.get("a1")?.trackId).toBe(design.id);
    expect(trackSelect().value).toBe(build.id);
    expect(screen.getByText(/^Not saved yet\./)).toBeTruthy();
  });

  it("disables the track field for a task with no project", async () => {
    backend.table.set("a1", action("a1", { egregoreProjectId: "", project: "", trackId: null }));
    renderDetail();
    await editTab("Planning");
    await waitFor(() => expect(trackSelect().disabled).toBe(true));
    expect(optionLabels(trackSelect())).toEqual(["No track (pick a project first)"]);
  });
});

describe("Action Board detail: alias and delete", () => {
  it("shows the task alias in the header and copies it", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Copy ticket alias T-4" }));
    await flush();
    expect(writeText).toHaveBeenCalledWith("T-4");
  });

  it("deletes a task with no comment threads at once", async () => {
    renderDetail();
    await editTab("More");
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(backend.table.has("a1")).toBe(false));
    expect(screen.queryByRole("dialog")).toBeNull();
    const deletes = backend.state.calls.filter((call) => call.command === "board.item_delete");
    expect(deletes.map((call) => call.args)).toEqual([{ id: "a1" }]);
  });

  it("asks before deleting a task's comment threads, naming the count, and only then passes the flag", async () => {
    await domain.openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await domain.openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    renderDetail();
    await editTab("More");
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));

    const dialog = await screen.findByRole("dialog", { name: "Delete this ticket and its comment threads?" });
    expect(dialog.textContent).toContain("T-4 has 2 comment threads.");
    expect(backend.table.has("a1")).toBe(true);
    const deletes = () =>
      backend.state.calls.filter((call) => call.command === "board.item_delete").map((call) => call.args);
    expect(deletes()).toEqual([{ id: "a1" }]);

    fireEvent.click(within(dialog).getByRole("button", { name: "Delete ticket and 2 comment threads" }));
    await waitFor(() => expect(backend.table.has("a1")).toBe(false));
    expect(deletes()).toEqual([{ id: "a1" }, { id: "a1", deleteThreads: true }]);
    expect(backend.comments.taskThreadCount("a1")).toBe(0);
  });

  it("keeps the task and its threads when the confirmation is cancelled", async () => {
    await domain.openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    renderDetail();
    await editTab("More");
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete this ticket and its comment threads?" });
    expect(dialog.textContent).toContain("T-4 has 1 comment thread.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await flush();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(backend.table.has("a1")).toBe(true);
    expect(backend.comments.taskThreadCount("a1")).toBe(1);
    expect(close).not.toHaveBeenCalled();
  });
});

describe("Action Board detail: cache-write failures are not backend failures", () => {
  function failItemCacheWrites() {
    const original = Storage.prototype.setItem;
    return vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key.includes("items:cache")) throw new DOMException("Quota exceeded", "QuotaExceededError");
      return original.call(this, key, value);
    });
  }

  it("reports a save as saved when only the local cache write fails", async () => {
    renderDetail({ bridge: false });
    await editTab("Planning");
    await waitFor(() => expect(trackSelect().value).toBe(design.id));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const failing = failItemCacheWrites();
    fireEvent.change(trackSelect(), { target: { value: build.id } });
    await save();
    await waitFor(() => expect(backend.table.get("a1")?.trackId).toBe(build.id));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/^Not saved yet\./)).toBeNull();
    expect(warn).toHaveBeenCalled();
    failing.mockRestore();
  });

  it("reports a delete as done when only the local cache write fails", async () => {
    renderDetail({ bridge: false });
    await editTab("More");
    await screen.findByRole("button", { name: "Delete" });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const failing = failItemCacheWrites();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(backend.table.has("a1")).toBe(false));
    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(screen.queryByRole("alert")).toBeNull();
    failing.mockRestore();
    void readActionBoardItems;
  });
});

describe("Action Board detail: the delete-with-threads confirmation", () => {
  const deletes = () =>
    backend.state.calls.filter((call) => call.command === "board.item_delete").map((call) => call.args);

  beforeEach(() => {
    backend.table.set("b1", action("b1", { ref: "T-5", title: "Other task", trackId: null }));
  });

  it("shows a generic refusal for an unknown refusal format and never asks to delete threads", async () => {
    backend.state.failDelete = new Error(
      "projects.action_item_delete: action item a1 has dependent records; pass delete_threads to delete them with it",
    );
    renderDetail();
    await editTab("More");
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "Not deleted: action item a1 has dependent records; pass delete_threads to delete them with it",
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(deletes()).toEqual([{ id: "a1" }]);
    expect(backend.table.has("a1")).toBe(true);
  });

  it("does not read a refusal about another task as this task's threads", async () => {
    backend.state.failDelete = new Error(
      "projects.action_item_delete: action item b1 has 3 comment threads; pass delete_threads to delete them with it",
    );
    renderDetail();
    await editTab("More");
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Not deleted:");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(deletes()).toEqual([{ id: "a1" }]);
  });

  it("closes the confirmation and deletes nothing when the selection changes while it is open", async () => {
    await domain.openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await domain.openCommentThread({ kind: "task", v: 1, taskId: "b1" });
    renderDetail();
    await editTab("More");
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await screen.findByRole("dialog", { name: "Delete this ticket and its comment threads?" });

    await act(async () => {
      writeSelectedActionId("b1");
    });
    await flush();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByRole("heading", { name: "Other task" })).toBeTruthy();
    expect(deletes()).toEqual([{ id: "a1" }]);
    expect(backend.table.has("a1")).toBe(true);
    expect(backend.table.has("b1")).toBe(true);
    expect(backend.comments.taskThreadCount("a1")).toBe(1);
    expect(backend.comments.taskThreadCount("b1")).toBe(1);
  });

  it("drops a refusal that answers after the selection moved, and never retries", async () => {
    await domain.openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    renderDetail();
    await editTab("More");
    await screen.findByRole("button", { name: "Delete" });
    backend.state.holdDeletes = true;
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await flush();
    expect(backend.state.heldDeletes).toHaveLength(1);

    await act(async () => {
      writeSelectedActionId("b1");
    });
    await flush();
    backend.state.holdDeletes = false;
    await act(async () => {
      backend.releaseHeldDeletes();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(deletes()).toEqual([{ id: "a1" }]);
    expect(backend.table.has("a1")).toBe(true);
    expect(backend.table.has("b1")).toBe(true);
    expect(close).not.toHaveBeenCalled();
  });
});
