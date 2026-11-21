// @vitest-environment jsdom
// End-to-end delivery of an action-item change into the Action Board store and
// the views that read it, through the REAL path. The backend's `emit_change`
// sends `action_items_changed` only as an AG-UI CUSTOM event on the global
// `agui` channel (lens/domains/projects/action_items.py create/update/delete),
// an SSE-style "data: {...}" string exactly as the Electron preload hands it
// over. Nothing here fakes the decoder, the global bridge, the store, the host
// runtime functions or the Electron transport: the fake is the backend behind
// `window.lensElectron` (its command table and its agui frames).
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LENS_ACTION_ITEMS_REFRESH_EVENT,
  LENS_PROJECTS_REFRESH_EVENT,
} from "@/lib/protocol";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { createActionBoardProjectIntegration } from "@/ui/extensions/action-board/ActionBoardProjectIntegration";
import { ActionBoardRail } from "@/ui/extensions/action-board/ActionBoardRail";
import { ActionBoardHeaderControls } from "@/ui/extensions/action-board/ActionBoardSurface";
import {
  readActionBoardItems,
  refreshActionBoardItems,
  subscribeActionBoardItems,
  updateActionBoardItem,
  usePersistentActionItems,
} from "@/ui/extensions/action-board/actionBoardStore";
import {
  createActionItem,
  deleteActionItem,
  updateActionItem,
} from "@/ui/extensions/host";
import { installLensRuntime } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import * as domain from "../implementations/tauriDomains";
import type { PersistedActionItem } from "../implementations/tauriDomains";

// Only navigation is replaced (the rail needs a NavigationProvider); storage,
// runtime functions and everything else are the real host exports.
vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useNavigation: () => ({ to: vi.fn(), record: vi.fn() }),
}));

type Handler = (payload: unknown) => void;
const channels = new Map<string, Set<Handler>>();
const table = new Map<string, PersistedActionItem>();
const backend = {
  listCalls: 0,
  hold: false,
  held: [] as Array<() => void>,
};

/** What the backend sends after a write: one AG-UI CUSTOM frame on `agui`. */
function emitFrame(name: string, value: Record<string, unknown>) {
  const frame = `data: ${JSON.stringify({ type: "CUSTOM", name, value })}\n\n`;
  for (const handler of channels.get("agui") ?? []) handler(frame);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** The backend command table (projects.action_item*), mirroring action_items.py:
 * the write commits, then emit_change fires, then the command returns. */
async function invoke(command: string, args: Record<string, unknown>) {
  switch (command) {
    case "projects.action_items_list": {
      backend.listCalls += 1;
      const items = [...table.values()]
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map(clone);
      if (backend.hold) await new Promise<void>((resolve) => backend.held.push(resolve));
      return { items };
    }
    case "projects.action_item_create": {
      const item = clone(args.item as PersistedActionItem);
      table.set(item.id, item);
      emitFrame("action_items_changed", { id: item.id, created: true });
      return clone(item);
    }
    case "projects.action_item_update": {
      const id = String(args.id);
      const previous = table.get(id);
      if (!previous) throw new Error(`action item not found: ${id}`);
      const item = { ...previous, ...(args.patch as object), id } as PersistedActionItem;
      table.set(id, item);
      emitFrame("action_items_changed", { id, updated: true });
      return clone(item);
    }
    case "projects.action_item_delete": {
      const id = String(args.id);
      table.delete(id);
      emitFrame("action_items_changed", { id, deleted: true });
      return true;
    }
    default:
      throw new Error(`unexpected command ${command}`);
  }
}

function installElectronBridge() {
  window.lensElectron = {
    invoke: (command: string, args?: Record<string, unknown>) => invoke(command, args ?? {}),
    on: (event: string, handler: Handler) => {
      const set = channels.get(event) ?? new Set<Handler>();
      set.add(handler);
      channels.set(event, set);
      return () => set.delete(handler);
    },
  } as unknown as NonNullable<Window["lensElectron"]>;
}

function releaseHeld() {
  const held = backend.held.splice(0);
  for (const resolve of held) resolve();
}

function action(id: string, patch: Partial<PersistedActionItem> = {}): PersistedActionItem {
  return {
    ...EMPTY_DRAFT,
    id,
    title: id,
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

const ProjectBoard = createActionBoardProjectIntegration().Render;

function ProjectBoardSummary() {
  return (
    <section aria-label="project board">
      <ProjectBoard
        mode="summary"
        projectId="p1"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
      />
    </section>
  );
}

function Rail() {
  return (
    <ActionBoardRail
      activePane={{ params: {} } as never}
      contribution={{ id: "action-board-rail" } as never}
      contract={
        {
          composition: { kind: "single", pane: { params: {} } },
          capabilities: { project: { available: false } },
        } as never
      }
      extension={{ id: "lens.action-board" } as never}
    />
  );
}

function HeaderCount({ filter = "all" }: { filter?: string }) {
  return (
    <ActionBoardHeaderControls
      pane={{ params: { filter } } as never}
      updateParams={() => undefined}
    />
  );
}

function headerCount(): string | null {
  return document.querySelector(".lens-board-header-count")?.textContent ?? null;
}

function railAllCount(): string | null {
  const all = screen.getByRole("button", { name: /^All\s*\d+$/ });
  return all.querySelector(".lens-board-rail-item-count")?.textContent ?? null;
}

function boardTitles(): string[] {
  const board = screen.getByRole("region", { name: "project board" });
  return Array.from(board.querySelectorAll(".lens-project-action-title")).map(
    (node) => node.textContent ?? "",
  );
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  channels.clear();
  table.clear();
  backend.listCalls = 0;
  backend.hold = false;
  backend.held = [];
  window.localStorage.clear();
  installElectronBridge();
  const base = createTestRuntime();
  installLensRuntime(
    createTestRuntime({
      actionItems: {
        list: domain.listActionItems,
        create: domain.createActionItem,
        update: domain.updateActionItem,
        delete: domain.deleteActionItem,
      },
      events: base.events,
    }),
  );
});

afterEach(async () => {
  releaseHeld();
  backend.hold = false;
  cleanup();
  await flush();
  delete window.lensElectron;
});

describe("action_items_changed delivery (backend frame -> decoder -> global bridge -> store)", () => {
  it("bridges sessions_changed, projects_changed and action_items_changed to their window events", async () => {
    const seen: Array<[string, unknown]> = [];
    const record = (name: string) => (event: Event) =>
      seen.push([name, (event as CustomEvent).detail]);
    const onSessions = record("lens:sessions-refresh");
    const onProjects = record(LENS_PROJECTS_REFRESH_EVENT);
    const onActions = record(LENS_ACTION_ITEMS_REFRESH_EVENT);
    window.addEventListener("lens:sessions-refresh", onSessions);
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onProjects);
    window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onActions);
    try {
      render(<Bridge />);
      await waitFor(() => expect(channels.get("agui")?.size).toBe(1));

      act(() => {
        emitFrame("sessions_changed", { id: "s1" });
        emitFrame("projects_changed", { id: "p1", updated: true });
        emitFrame("action_items_changed", { id: "a1", created: true });
      });

      expect(seen).toEqual([
        ["lens:sessions-refresh", { id: "s1" }],
        [LENS_PROJECTS_REFRESH_EVENT, { id: "p1", updated: true }],
        [LENS_ACTION_ITEMS_REFRESH_EVENT, { id: "a1", created: true }],
      ]);
    } finally {
      window.removeEventListener("lens:sessions-refresh", onSessions);
      window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onProjects);
      window.removeEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onActions);
    }
  });

  it("shows an item created by another surface in every open view without a manual refresh", async () => {
    table.set("a1", action("a1", { title: "Existing", updatedAt: 1 }));
    render(
      <Bridge>
        <ProjectBoardSummary />
        <Rail />
        <HeaderCount />
      </Bridge>,
    );
    await waitFor(() => expect(boardTitles()).toEqual(["Existing"]));
    expect(railAllCount()).toBe("1");
    expect(headerCount()).toBe("1");
    const readsBefore = backend.listCalls;

    // Another surface (the wiki's plan-comment sync) writes straight through
    // the host runtime function; only the backend's frame tells the board.
    await act(async () => {
      await createActionItem(action("a2", { title: "From the wiki", updatedAt: 2 }));
    });

    await waitFor(() => expect(boardTitles()).toEqual(["From the wiki", "Existing"]));
    expect(railAllCount()).toBe("2");
    expect(headerCount()).toBe("2");
    expect(backend.listCalls).toBeGreaterThan(readsBefore);
  });

  it("reflects an update and a delete made elsewhere", async () => {
    table.set("a1", action("a1", { title: "Draft plan", updatedAt: 1 }));
    table.set("a2", action("a2", { title: "Ship it", updatedAt: 2 }));
    render(
      <Bridge>
        <ProjectBoardSummary />
        <Rail />
      </Bridge>,
    );
    await waitFor(() => expect(boardTitles()).toEqual(["Ship it", "Draft plan"]));

    await act(async () => {
      await updateActionItem("a1", { title: "Final plan", updatedAt: 3 });
    });
    await waitFor(() => expect(boardTitles()).toEqual(["Final plan", "Ship it"]));

    await act(async () => {
      await deleteActionItem("a2");
    });
    await waitFor(() => expect(boardTitles()).toEqual(["Final plan"]));
    expect(railAllCount()).toBe("1");
  });

  it("coalesces a burst of changes into one trailing read", async () => {
    render(
      <Bridge>
        <ProjectBoardSummary />
      </Bridge>,
    );
    await waitFor(() => expect(backend.listCalls).toBeGreaterThan(0));
    await flush();
    const readsAtRest = backend.listCalls;

    backend.hold = true;
    act(() => emitFrame("action_items_changed", { id: "x", updated: true }));
    await flush();
    expect(backend.listCalls).toBe(readsAtRest + 1);

    // Five more writes land while that read is held.
    for (let index = 0; index < 5; index += 1) {
      table.set(`b${index}`, action(`b${index}`, { title: `Burst ${index}`, updatedAt: 10 + index }));
      act(() => emitFrame("action_items_changed", { id: `b${index}`, created: true }));
    }
    await flush();
    expect(backend.listCalls).toBe(readsAtRest + 1);

    backend.hold = false;
    await act(async () => releaseHeld());
    await waitFor(() => expect(boardTitles()).toHaveLength(5));
    await flush();
    expect(backend.listCalls).toBe(readsAtRest + 2);
    expect(boardTitles()[0]).toBe("Burst 4");
  });

  it("keeps exactly one store listener under StrictMode remounts and none after teardown", async () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const active = () =>
      add.mock.calls.filter(([name]) => name === LENS_ACTION_ITEMS_REFRESH_EVENT).length -
      remove.mock.calls.filter(([name]) => name === LENS_ACTION_ITEMS_REFRESH_EVENT).length;
    try {
      const view = render(
        <StrictMode>
          <Bridge>
            <ProjectBoardSummary />
            <Rail />
            <HeaderCount />
          </Bridge>
        </StrictMode>,
      );
      await flush();
      expect(active()).toBe(1);

      view.unmount();
      expect(active()).toBe(0);

      const reads = backend.listCalls;
      window.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { id: "a1" } }),
      );
      await flush();
      expect(backend.listCalls).toBe(reads);
    } finally {
      add.mockRestore();
      remove.mockRestore();
    }
  });
});

describe("held refreshes while the view changes", () => {
  function ProjectBoardFor({ projectId }: { projectId: string }) {
    return (
      <section aria-label="project board">
        <ProjectBoard
          mode="summary"
          projectId={projectId}
          runtimeLinks={[]}
          selectedId={null}
          onSelect={() => undefined}
        />
      </section>
    );
  }

  it("shows the current project's rows when a read held across a project switch lands", async () => {
    table.set("a1", action("a1", { title: "P1 task", egregoreProjectId: "p1" }));
    table.set("b1", action("b1", { title: "P2 task", egregoreProjectId: "p2" }));
    const view = render(
      <Bridge>
        <ProjectBoardFor projectId="p1" />
      </Bridge>,
    );
    await waitFor(() => expect(boardTitles()).toEqual(["P1 task"]));

    backend.hold = true;
    table.set("b2", action("b2", { title: "P2 new", egregoreProjectId: "p2", updatedAt: 9 }));
    act(() => emitFrame("action_items_changed", { id: "b2", created: true }));
    await flush();
    view.rerender(
      <Bridge>
        <ProjectBoardFor projectId="p2" />
      </Bridge>,
    );
    backend.hold = false;
    await act(async () => releaseHeld());
    await flush();

    expect(boardTitles()).toEqual(["P2 new", "P2 task"]);
  });

  it("applies a read held across a filter change to the current filter", async () => {
    table.set("a1", action("a1", { title: "Open", status: "todo" }));
    const view = render(
      <Bridge>
        <HeaderCount filter="all" />
      </Bridge>,
    );
    await waitFor(() => expect(headerCount()).toBe("1"));

    backend.hold = true;
    table.set("a2", action("a2", { title: "Closed", status: "done", updatedAt: 3 }));
    table.set("a3", action("a3", { title: "Closed too", status: "done", updatedAt: 4 }));
    act(() => emitFrame("action_items_changed", { id: "a2", created: true }));
    await flush();
    view.rerender(
      <Bridge>
        <HeaderCount filter="done" />
      </Bridge>,
    );
    expect(headerCount()).toBe("0");
    backend.hold = false;
    await act(async () => releaseHeld());
    await flush();

    expect(headerCount()).toBe("2");
  });
});

describe("Action Board store refresh fences", () => {
  function Subscriber() {
    const [items, setItems] = useState(readActionBoardItems);
    useEffect(
      () => subscribeActionBoardItems(() => setItems(readActionBoardItems())),
      [],
    );
    return (
      <ul aria-label="subscriber">
        {items.map((item) => (
          <li key={item.id}>{item.title}</li>
        ))}
      </ul>
    );
  }

  function subscriberTitles() {
    return Array.from(
      screen.getByRole("list", { name: "subscriber" }).querySelectorAll("li"),
    ).map((node) => node.textContent);
  }

  it("never lets a late read overwrite a newer one", async () => {
    table.set("a1", action("a1", { title: "Old", updatedAt: 1 }));
    render(
      <Bridge>
        <Subscriber />
      </Bridge>,
    );

    await flush();
    backend.hold = true;
    const first = refreshActionBoardItems();
    await flush();
    // The first read was served "Old" and is still in flight; the item changes
    // and a second refresh is asked for.
    table.set("a1", action("a1", { title: "New", updatedAt: 2 }));
    const second = refreshActionBoardItems();
    await flush();
    backend.hold = false;
    // Answer the newest outstanding read first, the oldest last.
    await act(async () => {
      for (const resolve of backend.held.splice(0).reverse()) {
        resolve();
        await new Promise((done) => setTimeout(done, 0));
      }
      await Promise.all([first, second]);
    });

    expect(readActionBoardItems().map((item) => item.title)).toEqual(["New"]);
    expect(subscriberTitles()).toEqual(["New"]);
    expect(await refreshActionBoardItems()).toEqual(readActionBoardItems());
  });

  it("does not let a read that started before a local edit undo it, and re-reads after the edit persists", async () => {
    table.set("a1", action("a1", { title: "Before", updatedAt: 1 }));

    function Board() {
      const [items, setItems] = usePersistentActionItems();
      return (
        <div>
          <ul aria-label="board items">
            {items.map((item) => (
              <li key={item.id}>{item.title}</li>
            ))}
          </ul>
          <button
            type="button"
            onClick={() =>
              setItems((current) =>
                current.map((item) => ({ ...item, title: "Edited here", updatedAt: 5 })),
              )
            }
          >
            edit
          </button>
        </div>
      );
    }
    const titles = () =>
      Array.from(
        screen.getByRole("list", { name: "board items" }).querySelectorAll("li"),
      ).map((node) => node.textContent);

    render(
      <Bridge>
        <Board />
      </Bridge>,
    );
    await waitFor(() => expect(titles()).toEqual(["Before"]));
    await flush();

    // Another writer changes a different field; its frame starts a read that
    // is served the pre-edit row and then held.
    backend.hold = true;
    act(() => emitFrame("action_items_changed", { id: "a1", updated: true }));
    await flush();
    const heldReads = backend.listCalls;

    // The user edits while that read is held; the edit persists (update ->
    // frame) while reads stay held.
    fireEvent.click(screen.getByRole("button", { name: "edit" }));
    await flush();
    expect(titles()).toEqual(["Edited here"]);
    expect(table.get("a1")?.title).toBe("Edited here");

    // Release only the stale read: it must not put "Before" back.
    await act(async () => {
      const [stale] = backend.held.splice(0, 1);
      stale?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(titles()).toEqual(["Edited here"]);
    expect(readActionBoardItems().map((item) => item.title)).toEqual(["Edited here"]);

    // A trailing read follows the persisted edit and is applied.
    backend.hold = false;
    await act(async () => releaseHeld());
    await flush();
    expect(backend.listCalls).toBeGreaterThan(heldReads);
    expect(titles()).toEqual(["Edited here"]);
  });
});

describe("Action Board store writer", () => {
  function Subscriber() {
    const [items, setItems] = useState(readActionBoardItems);
    useEffect(
      () => subscribeActionBoardItems(() => setItems(readActionBoardItems())),
      [],
    );
    return (
      <ul aria-label="writer subscriber">
        {items.map((item) => (
          <li key={item.id}>{`${item.title}:${item.status}`}</li>
        ))}
      </ul>
    );
  }

  function rows() {
    return Array.from(
      screen.getByRole("list", { name: "writer subscriber" }).querySelectorAll("li"),
    ).map((node) => node.textContent);
  }

  it("returns the backend's item and puts it in the cache for every subscriber before any re-read lands", async () => {
    table.set("a1", action("a1", { title: "Move me", status: "todo" }));
    render(
      <Bridge>
        <Subscriber />
      </Bridge>,
    );
    await act(async () => {
      await refreshActionBoardItems();
    });
    expect(rows()).toEqual(["Move me:todo"]);

    // Hold every read so only the writer itself can change the cache.
    backend.hold = true;
    let returned: PersistedActionItem | undefined;
    await act(async () => {
      returned = await updateActionBoardItem("a1", { status: "blocked" });
    });

    expect(returned).toEqual(table.get("a1"));
    expect(returned?.status).toBe("blocked");
    expect(rows()).toEqual(["Move me:blocked"]);
    expect(readActionBoardItems()[0]?.status).toBe("blocked");
  });

  it("rejects with the backend's error unchanged and leaves the cache as it was", async () => {
    table.set("a1", action("a1", { title: "Keep me", status: "todo" }));
    render(
      <Bridge>
        <Subscriber />
      </Bridge>,
    );
    await act(async () => {
      await refreshActionBoardItems();
    });
    const before = readActionBoardItems();

    let caught: unknown;
    await act(async () => {
      try {
        await updateActionBoardItem("missing", { status: "done" });
      } catch (error) {
        caught = error;
      }
    });

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("action item not found: missing");
    expect(readActionBoardItems()).toBe(before);
    expect(rows()).toEqual(["Keep me:todo"]);
  });
});
