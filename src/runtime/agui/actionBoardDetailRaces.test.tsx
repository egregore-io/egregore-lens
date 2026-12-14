// @vitest-environment jsdom
// Editors and errors settle only the request they belong to (C37/C38):
// overlapping detail saves, a refusal answering after the selection moved,
// and track editors whose text changed while their save was out. Ported
// from the owner's review probes, plus the same class of case for rename and
// the Add track form.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import {
  refreshActionBoardItems,
  writeSelectedActionId,
} from "@/ui/extensions/action-board/actionBoardStore";
import { ActionBoardDetailSurface } from "@/ui/extensions/action-board/ActionBoardSurface";
import { ActionBoardTrackBar, ActionBoardTrackHeader } from "@/ui/extensions/action-board/ActionBoardTracks";
import { installLensRuntime } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import type { ActionTrack, PersistedActionItem } from "../implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "./__tests__/fakeActionItemsBackend";

const backend = createFakeActionItemsBackend();
/** Every held update, settled at teardown so no persist stays pending into the next test. */
const allHeld: Array<{ reject: (error: Error) => void }> = [];

afterEach(async () => {
  for (const held of allHeld.splice(0)) held.reject(new Error("test teardown"));
  cleanup();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  delete window.lensElectron;
  vi.restoreAllMocks();
});

const track: ActionTrack = {
  id: "tr1",
  ref: "TR-1",
  project_id: "p1",
  name: "Design",
  summary: "Original",
  state: "active",
  position: 0,
  created_at: 1,
  updated_at: 1,
};

function setupBackend(items: Array<Partial<PersistedActionItem> & { id: string }>) {
  backend.reset();
  window.localStorage.clear();
  backend.install();
  installLensRuntime(
    createTestRuntime({
      actionItems: domainActionItemsRuntime(),
      comments: domainCommentsRuntime(),
      projects: { list: async () => ({ projects: [] }) } as unknown as ReturnType<
        typeof createTestRuntime
      >["projects"],
    }),
  );
  for (const item of items) {
    backend.table.set(item.id, { ...EMPTY_DRAFT, createdAt: 1, updatedAt: 1, metadata: {}, ...item } as PersistedActionItem);
  }
}

/** Hold every projects.action_item_update; the test answers each. */
function holdUpdates() {
  const original = window.lensElectron!.invoke;
  const pending: Array<{
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    patch: Record<string, unknown>;
  }> = [];
  window.lensElectron!.invoke = ((command: string, args: Record<string, unknown>) =>
    command === "board.item_update"
      ? new Promise<unknown>((resolve, reject) => {
          const held = { resolve, reject, patch: args.patch as Record<string, unknown> };
          pending.push(held);
          allHeld.push(held);
        })
      : original(command, args)) as typeof original;
  return pending;
}

function renderDetail() {
  return render(
    <ActionBoardDetailSurface
      {...({ contract: { actions: { close: vi.fn() } } } as unknown as Parameters<
        typeof ActionBoardDetailSurface
      >[0])}
    />,
  );
}

const title = () => screen.getByRole("textbox", { name: "Title" }) as HTMLInputElement;

describe("detail saves settle only their own request", () => {
  it("keeps the second submitted draft when the first save succeeds and the second is refused", async () => {
    setupBackend([{ id: "a", title: "Original" }]);
    const pending = holdUpdates();
    writeSelectedActionId("a");
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    await waitFor(() => expect(title().value).toBe("Original"));
    fireEvent.change(title(), { target: { value: "First" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(pending).toHaveLength(1));
    fireEvent.change(title(), { target: { value: "Second" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => {
      const stored = { ...backend.table.get("a")!, ...pending[0].patch, updatedAt: 2 } as PersistedActionItem;
      backend.table.set("a", stored);
      pending[0].resolve(stored);
    });
    expect(title().value).toBe("Second");
    await act(async () => {
      pending[1].reject(new Error("Second refused"));
    });
    expect(title().value).toBe("Second");
    expect(screen.getByText("Unsaved")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("Not saved: Second refused");
  });

  it("does not show an older save's refusal once a newer save was submitted", async () => {
    setupBackend([{ id: "a", title: "Original" }]);
    const pending = holdUpdates();
    writeSelectedActionId("a");
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    await waitFor(() => expect(title().value).toBe("Original"));
    fireEvent.change(title(), { target: { value: "First" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(pending).toHaveLength(1));
    fireEvent.change(title(), { target: { value: "Second" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => {
      pending[0].reject(new Error("First refused"));
    });
    expect(screen.queryByText("Not saved: First refused")).toBeNull();
    expect(title().value).toBe("Second");
  });

  it("keeps a pending save private when the task is reopened and restores a refused draft", async () => {
    setupBackend([{ id: "a", title: "Stored title" }, { id: "b", title: "Other task" }]);
    const pending = holdUpdates();
    writeSelectedActionId("a");
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    fireEvent.change(title(), { target: { value: "Submitted draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(pending).toHaveLength(1));
    act(() => writeSelectedActionId("b"));
    expect(await screen.findByRole("heading", { name: "Other task" })).toBeTruthy();
    act(() => writeSelectedActionId("a"));
    expect(await screen.findByRole("heading", { name: "Stored title" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    await act(async () => pending[0].reject(new Error("Refused")));
    expect(screen.getByText("Unsaved")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    expect(title().value).toBe("Submitted draft");
  });

  it("does not show a prior task's save refusal on the newly selected task", async () => {
    setupBackend([
      { id: "a", title: "Alpha" },
      { id: "b", title: "Beta" },
    ]);
    const pending = holdUpdates();
    writeSelectedActionId("a");
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    await waitFor(() => expect(title().value).toBe("Alpha"));
    fireEvent.change(title(), { target: { value: "Alpha draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(pending).toHaveLength(1));
    act(() => writeSelectedActionId("b"));
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    await waitFor(() => expect(title().value).toBe("Beta"));
    await act(async () => {
      pending[0].reject(new Error("Alpha save refused"));
    });
    expect(screen.queryByText("Not saved: Alpha save refused")).toBeNull();
    expect(title().value).toBe("Beta");
    expect(screen.queryByText("Unsaved")).toBeNull();
  });
});

describe("detail saves settle by request revision, never by equal values", () => {
  const description = () => screen.getByRole("textbox", { name: "Description" }) as HTMLTextAreaElement;

  async function saveNow(pending: unknown[], count: number) {
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(pending).toHaveLength(count));
  }

  /** The backend accepts a held save: the row becomes what it sent. */
  async function accept(held: { resolve: (value: unknown) => void; patch: Record<string, unknown> }, updatedAt: number) {
    await act(async () => {
      const stored = { ...backend.table.get("a")!, ...held.patch, updatedAt } as PersistedActionItem;
      backend.table.set("a", stored);
      held.resolve(stored);
    });
  }

  async function refuse(held: { reject: (error: Error) => void }, message: string) {
    await act(async () => {
      held.reject(new Error(message));
    });
  }

  /** Another writer changes only the description; the board re-reads. */
  async function otherWriterRefresh(updatedAt: number, patch: Partial<PersistedActionItem> = {}) {
    await act(async () => {
      backend.table.set("a", { ...backend.table.get("a")!, ...patch, updatedAt } as PersistedActionItem);
      await refreshActionBoardItems();
    });
  }

  it("does not let an older refusal take back typing made after a newer accepted save (owner's witness)", async () => {
    setupBackend([{ id: "a", title: "Original" }]);
    const pending = holdUpdates();
    writeSelectedActionId("a");
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    await waitFor(() => expect(title().value).toBe("Original"));
    fireEvent.change(title(), { target: { value: "First" } });
    await saveNow(pending, 1);
    fireEvent.change(description(), { target: { value: "New description" } });
    await saveNow(pending, 2);
    await accept(pending[1], 2);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    fireEvent.change(title(), { target: { value: "Original" } });
    expect(screen.getByText("Unsaved")).toBeTruthy();

    await refuse(pending[0], "Older request refused");
    expect(screen.getByText("Unsaved")).toBeTruthy();
    expect(screen.queryByText("Not saved: Older request refused")).toBeNull();

    // A refresh adopts only what the user does not own.
    await otherWriterRefresh(3, { acceptance_criteria: "From elsewhere" });
    expect(title().value).toBe("Original");
    expect(description().value).toBe("New description");
    expect((screen.getByRole("textbox", { name: "Acceptance criteria" }) as HTMLTextAreaElement).value).toBe(
      "From elsewhere",
    );
    expect(screen.getByText("Unsaved")).toBeTruthy();
  });

  it("keeps the newer refused text when the older save is accepted after it", async () => {
    setupBackend([{ id: "a", title: "Original" }]);
    const pending = holdUpdates();
    writeSelectedActionId("a");
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    await waitFor(() => expect(title().value).toBe("Original"));
    fireEvent.change(title(), { target: { value: "First" } });
    await saveNow(pending, 1);
    fireEvent.change(title(), { target: { value: "Second" } });
    await saveNow(pending, 2);

    await refuse(pending[1], "Second refused");
    expect(title().value).toBe("Second");
    expect(screen.getByText("Unsaved")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("Not saved: Second refused");

    await accept(pending[0], 2);
    expect(title().value).toBe("Second");
    expect(screen.getByText("Unsaved")).toBeTruthy();

    await otherWriterRefresh(3, { description: "Theirs" });
    expect(title().value).toBe("Second");
    expect(description().value).toBe("Theirs");
    expect(screen.getByText("Unsaved")).toBeTruthy();
  });

  it("settles three overlapping saves out of order by revision", async () => {
    setupBackend([{ id: "a", title: "Original" }]);
    const pending = holdUpdates();
    writeSelectedActionId("a");
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    await waitFor(() => expect(title().value).toBe("Original"));
    for (const [index, text] of ["A", "B", "C"].entries()) {
      fireEvent.change(title(), { target: { value: text } });
      await saveNow(pending, index + 1);
    }
    // The middle save lands, the newest is refused, the oldest is refused last.
    await accept(pending[1], 2);
    expect(title().value).toBe("C");
    expect(screen.queryByText("Unsaved")).toBeNull();
    await refuse(pending[2], "C refused");
    expect(title().value).toBe("C");
    expect(screen.getByText("Unsaved")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("Not saved: C refused");
    await refuse(pending[0], "A refused");
    expect(title().value).toBe("C");
    expect(screen.getByText("Unsaved")).toBeTruthy();
    expect(screen.queryByText("Not saved: A refused")).toBeNull();

    // The store holds B (the accepted save); the user still owns C.
    await otherWriterRefresh(4, { description: "Theirs" });
    expect(backend.table.get("a")?.title).toBe("B");
    expect(title().value).toBe("C");
    expect(description().value).toBe("Theirs");
    expect(screen.getByText("Unsaved")).toBeTruthy();
  });

  it("ends clean when the newest of three saves lands and the older ones are refused", async () => {
    setupBackend([{ id: "a", title: "Original" }]);
    const pending = holdUpdates();
    writeSelectedActionId("a");
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    await waitFor(() => expect(title().value).toBe("Original"));
    for (const [index, text] of ["A", "B", "C"].entries()) {
      fireEvent.change(title(), { target: { value: text } });
      await saveNow(pending, index + 1);
    }
    await accept(pending[2], 2);
    await refuse(pending[0], "A refused");
    await refuse(pending[1], "B refused");
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    expect(title().value).toBe("C");
    expect(screen.queryByText("Unsaved")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    await otherWriterRefresh(3, { description: "Theirs" });
    expect(title().value).toBe("C");
    expect(description().value).toBe("Theirs");
  });

  it("keeps the newest save's refused text unsaved and adopts only unowned fields after it", async () => {
    setupBackend([{ id: "a", title: "Original" }]);
    const pending = holdUpdates();
    writeSelectedActionId("a");
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    await waitFor(() => expect(title().value).toBe("Original"));
    fireEvent.change(title(), { target: { value: "Only try" } });
    await saveNow(pending, 1);
    await refuse(pending[0], "Refused");
    expect(title().value).toBe("Only try");
    expect(screen.getByText("Unsaved")).toBeTruthy();
    await otherWriterRefresh(2, { description: "Theirs", title: "Original" });
    expect(title().value).toBe("Only try");
    expect(description().value).toBe("Theirs");
    expect(screen.getByText("Unsaved")).toBeTruthy();
  });

  it("keeps an untouched field that was carried by two refused saves the user's when the first carried an edit", async () => {
    setupBackend([{ id: "a", title: "Original" }]);
    const pending = holdUpdates();
    writeSelectedActionId("a");
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    await waitFor(() => expect(title().value).toBe("Original"));
    fireEvent.change(title(), { target: { value: "First" } });
    await saveNow(pending, 1);
    // The second save edits only the description; it carries the title along.
    fireEvent.change(description(), { target: { value: "More" } });
    await saveNow(pending, 2);
    await refuse(pending[0], "First refused");
    await refuse(pending[1], "Second refused");
    expect(title().value).toBe("First");
    expect(description().value).toBe("More");
    expect(screen.getByText("Unsaved")).toBeTruthy();
    await otherWriterRefresh(2, { acceptance_criteria: "Theirs" });
    expect(title().value).toBe("First");
    expect(description().value).toBe("More");
  });
});

describe("an accepted save settles from its own result, never from a stale cache", () => {
  const description = () => screen.getByRole("textbox", { name: "Description" }) as HTMLTextAreaElement;

  function failItemCacheWrites() {
    const setItem = Storage.prototype.setItem;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    return vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key.includes("items:cache")) throw new DOMException("Quota exceeded", "QuotaExceededError");
      setItem.call(this, key, value);
    });
  }

  it("keeps the accepted title when the cache cannot store it, and a later partial save sends it (owner's witness)", async () => {
    setupBackend([{ id: "a", title: "Original" }]);
    writeSelectedActionId("a");
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    await waitFor(() => expect(title().value).toBe("Original"));
    const failing = failItemCacheWrites();
    fireEvent.change(title(), { target: { value: "Accepted title" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    await waitFor(() => expect(backend.table.get("a")?.title).toBe("Accepted title"));
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    expect(title().value).toBe("Accepted title");
    expect(screen.queryByText("Unsaved")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    failing.mockRestore();
    fireEvent.change(description(), { target: { value: "Next edit" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    await waitFor(() => expect(backend.table.get("a")?.description).toBe("Next edit"));
    expect(backend.table.get("a")?.title).toBe("Accepted title");
  });

  it("does not fall back to the stale cache when a later save is refused", async () => {
    setupBackend([{ id: "a", title: "Original" }]);
    const pending = holdUpdates();
    writeSelectedActionId("a");
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    await waitFor(() => expect(title().value).toBe("Original"));
    failItemCacheWrites();
    fireEvent.change(title(), { target: { value: "Accepted title" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => {
      const stored = { ...backend.table.get("a")!, ...pending[0].patch, updatedAt: 2 } as PersistedActionItem;
      backend.table.set("a", stored);
      pending[0].resolve(stored);
    });
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    fireEvent.change(description(), { target: { value: "Refused part" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => {
      pending[1].reject(new Error("refused"));
    });
    expect(title().value).toBe("Accepted title");
    expect(description().value).toBe("Refused part");
    expect(screen.getByText("Unsaved")).toBeTruthy();
  });

  it("does not let an older accepted result override a newer save or the user's later edit", async () => {
    setupBackend([{ id: "a", title: "Original" }]);
    const pending = holdUpdates();
    writeSelectedActionId("a");
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    await waitFor(() => expect(title().value).toBe("Original"));
    fireEvent.change(title(), { target: { value: "First" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(pending).toHaveLength(1));
    fireEvent.change(title(), { target: { value: "Second" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(pending).toHaveLength(2));
    fireEvent.change(description(), { target: { value: "Typing on" } });
    // The newer save lands first, then the older one's late answer.
    await act(async () => {
      pending[1].resolve({ ...backend.table.get("a")!, ...pending[1].patch, updatedAt: 3 });
    });
    await act(async () => {
      pending[0].resolve({ ...backend.table.get("a")!, ...pending[0].patch, updatedAt: 2 });
    });
    expect(title().value).toBe("Second");
    expect(description().value).toBe("Typing on");
    expect(screen.getByText("Unsaved")).toBeTruthy();
  });
});

describe("a refusal restores its predecessor's accepted result, not what it sent", () => {
  const description = () => screen.getByRole("textbox", { name: "Description" }) as HTMLTextAreaElement;

  /** Hold every update; the test lets the fake backend apply one when it wants. */
  function holdUpdatesWithArgs() {
    const apply = window.lensElectron!.invoke;
    const pending: Array<{
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      args: Record<string, unknown>;
    }> = [];
    window.lensElectron!.invoke = ((command: string, args: Record<string, unknown>) =>
      command === "board.item_update"
        ? new Promise<unknown>((resolve, reject) => {
            const held = { resolve, reject, args };
            pending.push(held);
            allHeld.push(held);
          })
        : apply(command, args)) as typeof apply;
    const commit = async (index: number) => {
      await act(async () => {
        // Simulate an independently completed ticket while a field edit is pending.
        if (index === 0) backend.table.get("a")!.completedAt = 123456;
        pending[index].resolve(await apply("board.item_update", pending[index].args));
      });
    };
    return { pending, commit };
  }

  it("keeps the backend's completion time from an older accepted save when the newer one is refused (owner's witness)", async () => {
    setupBackend([{ id: "a", title: "Original" }]);
    const { pending, commit } = holdUpdatesWithArgs();
    writeSelectedActionId("a");
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    await waitFor(() => expect(title().value).toBe("Original"));
    fireEvent.click(screen.getByRole("tab", { name: "Planning" }));
    expect(screen.queryByRole("combobox", { name: "Status" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    fireEvent.change(title(), { target: { value: "Updated" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(pending).toHaveLength(1));
    fireEvent.change(description(), { target: { value: "Second request" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(pending).toHaveLength(2));
    await commit(0);
    const completedAt = backend.table.get("a")!.completedAt;
    expect(completedAt).toBeTypeOf("number");
    await act(async () => {
      pending[1].reject(new Error("Second request refused"));
    });
    expect(description().value).toBe("Second request");
    expect(screen.getByText("Unsaved")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(pending).toHaveLength(3));
    expect((pending[2].args.patch as Record<string, unknown>).completedAt).toBeUndefined();
    await commit(2);
    expect(backend.table.get("a")!.completedAt).toBe(completedAt);
    expect(backend.table.get("a")!.description).toBe("Second request");
  });

  it("takes a field the backend set on its own from the accepted result (control)", async () => {
    setupBackend([{ id: "a", title: "Original" }]);
    const { pending, commit } = holdUpdatesWithArgs();
    writeSelectedActionId("a");
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    await waitFor(() => expect(title().value).toBe("Original"));
    fireEvent.click(screen.getByRole("tab", { name: "Planning" }));
    expect(screen.queryByRole("combobox", { name: "Status" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    fireEvent.change(title(), { target: { value: "Updated" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(pending).toHaveLength(1));
    // Sent without a completion time; the backend assigns one.
    expect((pending[0].args.patch as Record<string, unknown>).completedAt).toBeUndefined();
    await commit(0);
    expect(backend.table.get("a")!.completedAt).toBe(123456);
    expect(screen.queryByText("Unsaved")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "More fields" })); // Edit is in place; the full form is behind More fields
    fireEvent.change(description(), { target: { value: "Later" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(pending).toHaveLength(2));
    expect((pending[1].args.patch as Record<string, unknown>).completedAt).toBeUndefined();
  });
});

describe("track editors settle only their own visit and submit", () => {
  const original = { ...track, name: "Original name", summary: "Original summary" };

  function renderHeader(update: ReturnType<typeof vi.fn>, current = original, onError = vi.fn()) {
    const view = render(
      <ActionBoardTrackHeader api={{ update } as never} items={[]} projectName="One" track={current} onDeleted={vi.fn()} onError={onError} />,
    );
    return { view, onError };
  }

  function held() {
    const answers: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
    const update = vi.fn(() => new Promise((resolve, reject) => answers.push({ resolve, reject })));
    return { update, answers };
  }

  for (const field of ["name", "summary"] as const) {
    const opener = field === "name" ? "Rename" : "Edit summary";
    const label = field === "name" ? "Track name" : "Track summary";
    const box = () => screen.getByRole("textbox", { name: label }) as HTMLInputElement;

    it(`keeps a reopened ${field} editor when an earlier visit's save is accepted (owner's probe)`, async () => {
      const { update, answers } = held();
      renderHeader(update);
      fireEvent.click(screen.getByRole("button", { name: opener }));
      fireEvent.change(box(), { target: { value: "First request" } });
      fireEvent.click(screen.getByRole("button", { name: `Save ${field}` }));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(screen.getByRole("button", { name: opener }));
      fireEvent.change(box(), { target: { value: "Unsubmitted second draft" } });
      await act(async () => {
        answers[0].resolve({ ...original, [field]: "First request" });
      });
      expect(box().value).toBe("Unsubmitted second draft");
    });

    it(`shows no refusal from an earlier ${field} visit on the reopened editor`, async () => {
      const { update, answers } = held();
      const { onError } = renderHeader(update);
      fireEvent.click(screen.getByRole("button", { name: opener }));
      fireEvent.change(box(), { target: { value: "First request" } });
      fireEvent.click(screen.getByRole("button", { name: `Save ${field}` }));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(screen.getByRole("button", { name: opener }));
      fireEvent.change(box(), { target: { value: "Second visit" } });
      onError.mockClear();
      await act(async () => {
        answers[0].reject(new Error("refused"));
      });
      expect(onError.mock.calls.filter(([text]) => typeof text === "string" && text)).toEqual([]);
      expect(box().value).toBe("Second visit");
    });

    it(`lets only the newest ${field} submit of one visit settle the editor`, async () => {
      const { update, answers } = held();
      const { onError } = renderHeader(update);
      fireEvent.click(screen.getByRole("button", { name: opener }));
      fireEvent.change(box(), { target: { value: "A" } });
      fireEvent.click(screen.getByRole("button", { name: `Save ${field}` }));
      fireEvent.change(box(), { target: { value: "B" } });
      fireEvent.click(screen.getByRole("button", { name: `Save ${field}` }));
      // The older submit answers first, either way: the newer one owns the editor.
      await act(async () => {
        answers[0].reject(new Error("older refused"));
      });
      expect(box().value).toBe("B");
      expect(onError.mock.calls.filter(([text]) => typeof text === "string" && text)).toEqual([]);
      await act(async () => {
        answers[1].resolve({ ...original, [field]: "B" });
      });
      expect(screen.queryByRole("textbox", { name: label })).toBeNull();
    });
  }

  it("does not re-base a reopened summary editor on an earlier visit's accepted save", async () => {
    const { update, answers } = held();
    const { view } = renderHeader(update);
    const box = () => screen.getByRole("textbox", { name: "Track summary" }) as HTMLTextAreaElement;
    fireEvent.click(screen.getByRole("button", { name: "Edit summary" }));
    fireEvent.change(box(), { target: { value: "First request" } });
    fireEvent.click(screen.getByRole("button", { name: "Save summary" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit summary" }));
    fireEvent.change(box(), { target: { value: "Second visit" } });
    await act(async () => {
      answers[0].resolve({ ...original, summary: "First request" });
    });
    // The stored summary is now the earlier visit's text: for this visit that
    // is a change made elsewhere, shown as such, not adopted as its base.
    view.rerender(
      <ActionBoardTrackHeader api={{ update } as never} items={[]} projectName="One" track={{ ...original, summary: "First request" }} onDeleted={vi.fn()} onError={vi.fn()} />,
    );
    expect(box().value).toBe("Second visit");
    expect(screen.getByText(/Changed elsewhere to "First request"/)).toBeTruthy();
  });

  it("keeps a reopened Add track form when an earlier visit's create lands", async () => {
    const answers: Array<(value: ActionTrack) => void> = [];
    const create = vi.fn(() => new Promise<ActionTrack>((resolve) => answers.push(resolve)));
    const onError = vi.fn();
    render(
      <ActionBoardTrackBar
        api={{ create, status: { state: "current" } } as never}
        activeTab="all"
        onSelectTab={vi.fn()}
        projectId="p1"
        tracks={[]}
        notice={null}
        error={null}
        onNotice={vi.fn()}
        onError={onError}
      />,
    );
    const box = () => screen.getByRole("textbox", { name: "New track name" }) as HTMLInputElement;
    fireEvent.click(screen.getByRole("button", { name: "Add track" }));
    fireEvent.change(box(), { target: { value: "QA" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Add track" }));
    await act(async () => {
      answers[0]({ ...track, id: "tr9", name: "QA" });
    });
    // The reopened form is another visit: the old create neither closes nor clears it.
    expect(box().value).toBe("QA");
  });
});

describe("track editors settle only the submitted text", () => {
  it("keeps summary text typed while the save was out", async () => {
    let resolve!: (value: ActionTrack) => void;
    const update = vi.fn(() => new Promise<ActionTrack>((done) => (resolve = done)));
    render(
      <ActionBoardTrackHeader
        api={{ update } as never}
        items={[]}
        projectName="One"
        track={track}
        onDeleted={vi.fn()}
        onError={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit summary" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Track summary" }), { target: { value: "First edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Save summary" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Track summary" }), {
      target: { value: "Later edit that was never saved" },
    });
    await act(async () => {
      resolve({ ...track, summary: "First edit" });
    });
    expect((screen.getByRole("textbox", { name: "Track summary" }) as HTMLTextAreaElement).value).toBe(
      "Later edit that was never saved",
    );
    expect(update).toHaveBeenCalledWith("tr1", { summary: "First edit" });
  });

  it("closes the summary editor when the saved text is still what is shown", async () => {
    const update = vi.fn(async () => ({ ...track, summary: "Done" }));
    render(
      <ActionBoardTrackHeader api={{ update } as never} items={[]} projectName="One" track={track} onDeleted={vi.fn()} onError={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit summary" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Track summary" }), { target: { value: "Done" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save summary" }));
    });
    expect(screen.queryByRole("textbox", { name: "Track summary" })).toBeNull();
  });

  it("keeps the summary editor open when the text was edited back to the submitted text while out", async () => {
    let resolve!: (value: ActionTrack) => void;
    const update = vi.fn(() => new Promise<ActionTrack>((done) => (resolve = done)));
    render(
      <ActionBoardTrackHeader api={{ update } as never} items={[]} projectName="One" track={track} onDeleted={vi.fn()} onError={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit summary" }));
    const box = () => screen.getByRole("textbox", { name: "Track summary" }) as HTMLTextAreaElement;
    fireEvent.change(box(), { target: { value: "Same" } });
    fireEvent.click(screen.getByRole("button", { name: "Save summary" }));
    fireEvent.change(box(), { target: { value: "Same plus" } });
    fireEvent.change(box(), { target: { value: "Same" } });
    await act(async () => {
      resolve({ ...track, summary: "Same" });
    });
    // An edit happened after the submit: the editor is still the user's.
    expect(box().value).toBe("Same");
  });

  it("keeps a new name typed while the rename was out", async () => {
    let resolve!: (value: ActionTrack) => void;
    const update = vi.fn(() => new Promise<ActionTrack>((done) => (resolve = done)));
    render(
      <ActionBoardTrackHeader api={{ update } as never} items={[]} projectName="One" track={track} onDeleted={vi.fn()} onError={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Track name" }), { target: { value: "Shape" } });
    fireEvent.click(screen.getByRole("button", { name: "Save name" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Track name" }), { target: { value: "Shape it" } });
    await act(async () => {
      resolve({ ...track, name: "Shape" });
    });
    expect((screen.getByRole("textbox", { name: "Track name" }) as HTMLInputElement).value).toBe("Shape it");
  });

  it("keeps a track name typed while Add track was out", async () => {
    let resolve!: (value: ActionTrack) => void;
    const create = vi.fn(() => new Promise<ActionTrack>((done) => (resolve = done)));
    const onSelectTab = vi.fn();
    render(
      <ActionBoardTrackBar
        api={{ create, status: { state: "current" } } as never}
        activeTab="all"
        onSelectTab={onSelectTab}
        projectId="p1"
        tracks={[]}
        notice={null}
        error={null}
        onNotice={vi.fn()}
        onError={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add track" }));
    fireEvent.change(screen.getByRole("textbox", { name: "New track name" }), { target: { value: "QA" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.change(screen.getByRole("textbox", { name: "New track name" }), { target: { value: "QA2" } });
    await act(async () => {
      resolve({ ...track, id: "tr9", name: "QA" });
    });
    expect((screen.getByRole("textbox", { name: "New track name" }) as HTMLInputElement).value).toBe("QA2");
    expect(onSelectTab).toHaveBeenCalledWith("tr9");
  });
});
