// @vitest-environment jsdom
// The Action Board detail editor's draft belongs to the user's current edit.
// Refreshes reach it through the REAL path (backend frame -> decoder -> global
// bridge -> store -> usePersistentActionItems): the echo of the editor's own
// save, a burst of refreshes, or another writer's change must never overwrite
// a field the user has edited since the value the editor last sent or saw,
// while untouched fields keep following the store. The backend is the fake
// behind `window.lensElectron`; it stamps its own updatedAt like the real one.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { writeSelectedActionId } from "@/ui/extensions/action-board/actionBoardStore";
import { ActionBoardDetailSurface } from "@/ui/extensions/action-board/ActionBoardSurface";
import { updateActionItem } from "@/ui/extensions/host";
import { installLensRuntime } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import type { PersistedActionItem } from "../implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
} from "./__tests__/fakeActionItemsBackend";

const backend = createFakeActionItemsBackend();

function action(id: string, patch: Partial<PersistedActionItem> = {}): PersistedActionItem {
  return {
    ...EMPTY_DRAFT,
    id,
    title: "Plan",
    description: "Notes",
    project: "Project One",
    egregoreProjectId: "p1",
    createdAt: 1,
    updatedAt: 1,
    ...patch,
    metadata: {},
  } as PersistedActionItem;
}

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

function renderDetail() {
  return render(
    <Bridge>
      <ActionBoardDetailSurface
        {...({
          contract: { actions: { close: vi.fn() } },
        } as unknown as Parameters<typeof ActionBoardDetailSurface>[0])}
      />
    </Bridge>,
  );
}

const title = () => screen.getByRole("textbox", { name: "Title" }) as HTMLInputElement;
const description = () =>
  screen.getByRole("textbox", { name: "Description" }) as HTMLTextAreaElement;
const saveButton = () => screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    fireEvent.change(element, { target: { value } });
  });
}

async function save() {
  await act(async () => {
    fireEvent.click(saveButton());
  });
  await flush();
}

async function writeElsewhere(patch: Partial<PersistedActionItem>) {
  await act(async () => {
    await updateActionItem("a1", patch);
  });
  await flush();
}

async function releaseReads() {
  backend.state.hold = false;
  await act(async () => backend.releaseHeld());
  await flush();
  await flush();
}

beforeEach(async () => {
  backend.reset();
  window.localStorage.clear();
  backend.install();
  installLensRuntime(
    createTestRuntime({
      actionItems: domainActionItemsRuntime(),
      projects: {
        list: async () => ({ projects: [] }),
      } as unknown as ReturnType<typeof createTestRuntime>["projects"],
    }),
  );
  backend.table.set("a1", action("a1"));
  writeSelectedActionId("a1");
  renderDetail();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
  await waitFor(() => expect(title().value).toBe("Plan"));
  await flush();
});

afterEach(async () => {
  backend.state.hold = false;
  backend.releaseHeld();
  cleanup();
  await flush();
  delete window.lensElectron;
});

describe("Action Board detail draft ownership", () => {
  it("keeps typing made after a save when the save's own result arrives, and saves it next", async () => {
    await type(title(), "Plan v2");
    backend.state.hold = true;
    await save();
    expect(backend.table.get("a1")?.title).toBe("Plan v2");

    // Reopen the editor while the read carrying the accepted save's echo is held.
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    await type(title(), "Plan v2 and more");
    await releaseReads();

    expect(title().value).toBe("Plan v2 and more");
    expect(saveButton().disabled).toBe(false);
    expect(screen.getByText("Unsaved")).toBeTruthy();

    await save();
    expect(backend.table.get("a1")?.title).toBe("Plan v2 and more");
  });

  it("leaves the draft equal to the saved content, clean, with the caret in place, after its own echo", async () => {
    await type(title(), "Plan v2");
    backend.state.hold = true;
    await save();
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    const input = title();
    input.focus();
    input.setSelectionRange(2, 4);

    await releaseReads();

    expect(title()).toBe(input);
    expect(input.value).toBe("Plan v2");
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 4]);
    expect(saveButton().disabled).toBe(true);
    expect(screen.queryByText("Unsaved")).toBeNull();
  });

  it("adopts another writer's change to a field the user has not touched", async () => {
    await type(title(), "Draft title");
    await writeElsewhere({ description: "From the agent" });

    expect(description().value).toBe("From the agent");
    expect(title().value).toBe("Draft title");
    expect(screen.getByText("Unsaved")).toBeTruthy();
    expect(screen.queryByRole("status", { name: "Changed elsewhere" })).toBeNull();
  });

  it("keeps the user's text when another writer changes the field being edited, and shows it", async () => {
    await type(title(), "Mine");
    await writeElsewhere({ title: "Theirs" });

    expect(title().value).toBe("Mine");
    const notice = screen.getByRole("status", { name: "Changed elsewhere" });
    expect(notice.textContent).toContain("Title");
    expect(notice.textContent).toContain("Theirs");

    await save();
    expect(backend.table.get("a1")?.title).toBe("Mine");
    expect(screen.queryByRole("status", { name: "Changed elsewhere" })).toBeNull();
  });

  it("can take the other writer's version of the field instead", async () => {
    await type(title(), "Mine");
    await writeElsewhere({ title: "Theirs" });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Use other version of Title" }));
    });

    expect(title().value).toBe("Theirs");
    expect(saveButton().disabled).toBe(true);
    expect(screen.queryByRole("status", { name: "Changed elsewhere" })).toBeNull();
  });

  it("keeps post-save typing through a burst of refreshes while adopting the other fields", async () => {
    await type(title(), "Plan v2");
    backend.state.hold = true;
    await save();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    await type(title(), "Plan v2 more");
    await releaseReads();

    for (const text of ["d1", "d2", "d3"]) {
      await writeElsewhere({ description: text });
    }
    act(() => {
      for (let index = 0; index < 3; index += 1) {
        backend.emitFrame("action_items_changed", { id: "a1", updated: true });
      }
    });
    await flush();
    await flush();

    expect(title().value).toBe("Plan v2 more");
    expect(description().value).toBe("d3");
    expect(screen.queryByRole("status", { name: "Changed elsewhere" })).toBeNull();

    await save();
    expect(backend.table.get("a1")).toMatchObject({ title: "Plan v2 more", description: "d3" });
  });
});
