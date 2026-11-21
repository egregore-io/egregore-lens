// @vitest-environment jsdom
// The Action Board task detail hosts the core CommentThreads panel (C40) for
// the selected task, through the extension host door. Everything is real
// (store, runtime bindings, comments port, decoder, global bridge) except the
// backend behind `window.lensElectron`.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { writeSelectedActionId } from "@/ui/extensions/action-board/actionBoardStore";
import { ActionBoardDetailSurface } from "@/ui/extensions/action-board/ActionBoardSurface";
import { installLensRuntime } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import * as domain from "../implementations/tauriDomains";
import type { PersistedActionItem } from "../implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "./__tests__/fakeActionItemsBackend";

const backend = createFakeActionItemsBackend();

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

function task(id: string, ref: string, title: string): PersistedActionItem {
  return {
    ...EMPTY_DRAFT,
    id,
    ref,
    title,
    project: "Project One",
    egregoreProjectId: "p1",
    createdAt: 1,
    updatedAt: 1,
    metadata: {},
  } as PersistedActionItem;
}

function install(comments: ReturnType<typeof createTestRuntime>["comments"] | null = domainCommentsRuntime()) {
  installLensRuntime(
    createTestRuntime({
      actionItems: domainActionItemsRuntime(),
      ...(comments ? { comments } : {}),
      projects: {
        list: async () => ({ projects: [{ id: "p1", name: "Project One" }] }),
      } as unknown as ReturnType<typeof createTestRuntime>["projects"],
    }),
  );
}

function renderDetail() {
  return render(
    <Bridge>
      <ActionBoardDetailSurface
        {...({ contract: { actions: { close: vi.fn() } } } as unknown as Parameters<
          typeof ActionBoardDetailSurface
        >[0])}
      />
    </Bridge>,
  );
}

const panel = () => screen.getByRole("region", { name: "Task comments" });

/** The detail renders once the store has loaded the selected item. */
async function renderDetailWithPanel() {
  const view = renderDetail();
  await screen.findByRole("region", { name: "Task comments" });
  return view;
}
const title = () => screen.getByRole("textbox", { name: "Title" }) as HTMLInputElement;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function select(id: string) {
  await act(async () => {
    writeSelectedActionId(id);
  });
  await flush();
}

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  backend.install();
  backend.table.set("a1", task("a1", "T-1", "Plan release"));
  backend.table.set("b1", task("b1", "T-2", "Write notes"));
  writeSelectedActionId("a1");
});

afterEach(async () => {
  cleanup();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("Action Board task detail: comment threads", () => {
  it("shows the selected task's threads with its alias and title", async () => {
    install();
    const thread = await domain.openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await domain.appendComment(thread.id, { kind: "note", body: "About the release" });
    renderDetail();
    await waitFor(() => expect(within(panel()).getByText("About the release")).toBeTruthy());
    const chip = within(panel()).getByLabelText("Comment subject");
    expect(chip.textContent).toContain("T-1");
    expect(chip.textContent).toContain("Plan release");
    expect(
      backend.state.calls.find((call) => call.command === "comments.threads_list")?.args,
    ).toMatchObject({ subject: { kind: "task", taskId: "a1" } });
  });

  it("switches subject with the selected task and never mixes threads or drafts", async () => {
    install();
    await domain.appendComment((await domain.openCommentThread({ kind: "task", v: 1, taskId: "a1" })).id, {
      kind: "note",
      body: "Only about A",
    });
    await domain.appendComment((await domain.openCommentThread({ kind: "task", v: 1, taskId: "b1" })).id, {
      kind: "note",
      body: "Only about B",
    });
    await renderDetailWithPanel();
    const boxA = await within(panel()).findByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.change(boxA, { target: { value: "Draft for A" } });

    await select("b1");
    await waitFor(() => expect(within(panel()).getByText("Only about B")).toBeTruthy());
    expect(within(panel()).queryByText("Only about A")).toBeNull();
    expect(within(panel()).getByLabelText("Comment subject").textContent).toContain("T-2");
    expect(
      (within(panel()).getByRole("textbox", { name: "Comment on TH-2" }) as HTMLTextAreaElement).value,
    ).toBe("");
    expect(within(panel()).queryByDisplayValue("Draft for A")).toBeNull();

    await select("a1");
    await waitFor(() => expect(within(panel()).getByText("Only about A")).toBeTruthy());
    expect(within(panel()).queryByText("Only about B")).toBeNull();
    expect(
      (within(panel()).getByRole("textbox", { name: "Comment on TH-1" }) as HTMLTextAreaElement).value,
    ).toBe("Draft for A");
  });

  it("keeps the detail editor's own draft through comment refreshes", async () => {
    install();
    const thread = await domain.openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    renderDetail();
    await waitFor(() => expect(title().value).toBe("Plan release"));
    fireEvent.change(title(), { target: { value: "Plan the release well" } });
    expect(screen.getByText("Unsaved")).toBeTruthy();

    await act(async () => {
      await domain.appendComment(thread.id, { kind: "note", body: "From another window" });
    });
    await waitFor(() => expect(within(panel()).getByText("From another window")).toBeTruthy());
    expect(title().value).toBe("Plan the release well");
    expect(screen.getByText("Unsaved")).toBeTruthy();
    expect(backend.table.get("a1")?.title).toBe("Plan release");
  });

  it("saves a comment here without sending it anywhere", async () => {
    install();
    await renderDetailWithPanel();
    const box = await within(panel()).findByRole("textbox", { name: "Start a thread" });
    const before = backend.state.calls.length;
    fireEvent.change(box, { target: { value: "Check the totals" } });
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(within(panel()).getByText("Check the totals")).toBeTruthy());
    expect(within(panel()).getByText("Saved here. Not sent to an agent yet.")).toBeTruthy();
    const commands = backend.state.calls.slice(before).map((call) => call.command);
    expect(commands).toContain("comments.entry_append");
    expect(commands.filter((command) => /send|admit|relay|receipt|deliver|chat\./.test(command))).toEqual([]);
  });

  it("keeps the detail editor working when the comments port fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    install({
      ...domainCommentsRuntime(),
      listThreads: () => {
        throw new Error("comments store is offline");
      },
    } as ReturnType<typeof createTestRuntime>["comments"]);
    await renderDetailWithPanel();
    const alert = await within(panel()).findByRole("alert");
    expect(alert.textContent).toContain("Could not load comments.");
    expect(alert.textContent).toContain("comments store is offline");

    await waitFor(() => expect(title().value).toBe("Plan release"));
    fireEvent.change(title(), { target: { value: "Still editable" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    await waitFor(() => expect(backend.table.get("a1")?.title).toBe("Still editable"));
  });
});
