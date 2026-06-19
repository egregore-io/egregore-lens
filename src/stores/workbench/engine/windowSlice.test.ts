import { test } from "vitest";
import assert from "node:assert/strict";
import {
  createEmptySlots,
  type OpenPaneInput,
  type PaneParams,
  type WorkbenchPane,
} from "@/ui/workbench/protocol";
import {
  registerPaneContribution,
  type PaneContribution,
} from "@/ui/workbench/protocol/paneContributions";
import {
  addOrReplacePane,
  closeFloatingWindowDockTx,
  closePaneTx,
  createWindowStore,
  dockFloatingWindowTx,
  floatPaneTx,
  focusFloatingWindowTx,
  insertPane,
  markActive,
  maximizeFloatingWindowTx,
  minimizeFloatingWindowTx,
  movePaneTx,
  openPaneTx,
  openPanesTx,
  persisted,
  pinPaneTx,
  readPersistedWindowState,
  removePaneFromSlots,
  updatePaneParamsTx,
  writePersistedWindowState,
  type MintedPaneIds,
  type PersistedWindowState,
} from "./windowSlice";

function emptyState(): PersistedWindowState {
  return {
    activePaneId: null,
    floatingPanes: [],
    floatingWindows: [],
    slots: createEmptySlots(),
  };
}

function paneInput(over: Partial<OpenPaneInput> = {}): OpenPaneInput {
  return { slot: "main", chrome: "main", kind: "chat", title: "Pane", ...over };
}

function pane(id: string, over: Partial<WorkbenchPane> = {}): WorkbenchPane {
  return { id, slot: "main", chrome: "main", kind: "chat", title: id, active: false, ...over };
}

// ---- pure helpers ----

test("insertPane + removePaneFromSlots round-trip", () => {
  const withPane = insertPane(createEmptySlots(), pane("p1"));
  assert.equal(withPane.main.length, 1);
  assert.equal(removePaneFromSlots(withPane, "p1").main.length, 0);
});

test("addOrReplacePane replaces by id, not duplicate", () => {
  const once = addOrReplacePane(createEmptySlots(), pane("p1", { title: "a" }));
  const twice = addOrReplacePane(once, pane("p1", { title: "b" }));
  assert.equal(twice.main.length, 1);
  assert.equal(twice.main[0]!.title, "b");
});

test("markActive flags exactly the active pane", () => {
  const slots = insertPane(insertPane(createEmptySlots(), pane("p1")), pane("p2"));
  const marked = markActive(slots, "p2");
  assert.equal(marked.main.find((p) => p.id === "p1")!.active, false);
  assert.equal(marked.main.find((p) => p.id === "p2")!.active, true);
});

// ---- pure transitions (parity with the old commit() action bodies) ----

test("openPaneTx (slotted) inserts + focuses", () => {
  const next = openPaneTx(emptyState(), paneInput({ id: "p1" }), "p1", "f1");
  assert.equal(next.activePaneId, "p1");
  assert.equal(next.slots.main.length, 1);
  assert.equal(next.slots.main[0]!.id, "p1");
  assert.equal(next.slots.main[0]!.active, true);
  assert.equal(next.floatingPanes.length, 0);
});

test("openPaneTx (floating) creates a floating window + removes from slots", () => {
  const next = openPaneTx(emptyState(), paneInput({ id: "p1", floating: true }), "p1", "f1");
  assert.equal(next.floatingPanes.length, 1);
  assert.equal(next.floatingWindows.length, 1);
  assert.equal(next.floatingWindows[0]!.id, "f1");
  assert.equal(next.floatingWindows[0]!.paneId, "p1");
  assert.equal(next.slots.main.length, 0);
});

test("openPaneTx (focus: false) does not steal active", () => {
  const next = openPaneTx(emptyState(), paneInput({ id: "p1", focus: false }), "p1", "f1");
  assert.equal(next.activePaneId, null);
});

test("closePaneTx removes the pane + reassigns active", () => {
  const s = openPaneTx(emptyState(), paneInput({ id: "p1" }), "p1", "f1");
  const next = closePaneTx(s, "p1");
  assert.equal(next.slots.main.length, 0);
  assert.equal(next.activePaneId, null);
});

test("movePaneTx moves to another slot; returns input unchanged when missing", () => {
  const s = openPaneTx(emptyState(), paneInput({ id: "p1" }), "p1", "f1");
  const moved = movePaneTx(s, "p1", "left");
  assert.equal(moved.slots.main.length, 0);
  assert.equal(moved.slots.left.length, 1);
  assert.equal(movePaneTx(s, "nope", "left"), s);
});

test("pinPaneTx pins the pane in slots", () => {
  const s = openPaneTx(emptyState(), paneInput({ id: "p1" }), "p1", "f1");
  assert.equal(pinPaneTx(s, "p1", true).slots.main[0]!.pinned, true);
});

test("updatePaneParamsTx merges params", () => {
  const s = openPaneTx(emptyState(), paneInput({ id: "p1" }), "p1", "f1");
  const next = updatePaneParamsTx(s, "p1", { foo: "bar" } as PaneParams);
  assert.deepEqual(next.slots.main[0]!.params, { foo: "bar" });
});

test("floatPaneTx floats a slotted pane; null when the pane is missing", () => {
  assert.equal(floatPaneTx(emptyState(), "nope", undefined, "f1"), null);
  const s = openPaneTx(emptyState(), paneInput({ id: "p1" }), "p1", "f0");
  const next = floatPaneTx(s, "p1", undefined, "f1");
  assert.ok(next);
  assert.equal(next.floatingWindows.length, 1);
  assert.equal(next.slots.main.length, 0);
});

test("dockFloatingWindowTx docks a floating window into a slot", () => {
  const s = openPaneTx(emptyState(), paneInput({ id: "p1", floating: true }), "p1", "f1");
  const next = dockFloatingWindowTx(s, "f1", "right");
  assert.ok(next);
  assert.equal(next.floatingWindows.length, 0);
  assert.equal(next.slots.right.length, 1);
});

test("closeFloatingWindowDockTx: delegate for closable, dock-back for pinned", () => {
  const closable = openPaneTx(emptyState(), paneInput({ id: "p1", floating: true }), "p1", "f1");
  const delegated = closeFloatingWindowDockTx(closable, "f1");
  assert.ok(delegated && "delegateClosePaneId" in delegated);

  const pinned = pinPaneTx(closable, "p1", true);
  const docked = closeFloatingWindowDockTx(pinned, "f1");
  assert.ok(docked && "next" in docked);
  assert.equal(docked.next.floatingWindows.length, 0);
});

test("minimize / maximize / focus floating-window transitions", () => {
  const s = openPaneTx(emptyState(), paneInput({ id: "p1", floating: true }), "p1", "f1");
  assert.equal(minimizeFloatingWindowTx(s, "f1").floatingWindows[0]!.state, "minimized");
  assert.equal(maximizeFloatingWindowTx(s, "f1").floatingWindows[0]!.state, "maximized");
  const focused = focusFloatingWindowTx(s, "f1");
  assert.ok(focused);
  assert.equal(focused.activePaneId, "p1");
});

test("openPanesTx opens many + closes ids in one commit", () => {
  const minted: MintedPaneIds[] = [
    { paneId: "p1", floatWindowId: "f1" },
    { paneId: "p2", floatWindowId: "f2" },
  ];
  const next = openPanesTx(
    emptyState(),
    [paneInput(), paneInput({ slot: "right" })],
    minted,
  );
  assert.equal(next.slots.main.length, 1);
  assert.equal(next.slots.right.length, 1);
  assert.equal(next.activePaneId, "p2");
});

// ---- store wiring ----

test("store.openPane returns an id and updates state", () => {
  const store = createWindowStore();
  store.setState(emptyState());
  const id = store.getState().actions.openPane(paneInput());
  assert.ok(id);
  assert.equal(store.getState().slots.main.some((p) => p.id === id), true);
});

test("store.openPanes returns ids for each input", () => {
  const store = createWindowStore();
  store.setState(emptyState());
  const ids = store.getState().actions.openPanes([paneInput(), paneInput()]);
  assert.equal(ids.length, 2);
});

test("store.floatPane returns a window id and creates a floating window", () => {
  const store = createWindowStore();
  store.setState(emptyState());
  store.getState().actions.openPane(paneInput({ id: "p1" }));
  const windowId = store.getState().actions.floatPane("p1");
  assert.ok(windowId);
  assert.equal(store.getState().floatingWindows.length, 1);
});

test("store.closeFloatingWindow delegates to closePane for closable panes", () => {
  const store = createWindowStore();
  store.setState(emptyState());
  store.getState().actions.openPane(paneInput({ id: "p1", floating: true }));
  const windowId = store.getState().floatingWindows[0]!.id;
  store.getState().actions.closeFloatingWindow(windowId);
  assert.equal(store.getState().floatingPanes.length, 0);
  assert.equal(store.getState().floatingWindows.length, 0);
});

test("persisted() strips the actions closure", () => {
  const store = createWindowStore();
  const p = persisted(store.getState());
  assert.equal("actions" in p, false);
  assert.deepEqual(
    Object.keys(p).sort(),
    ["activePaneId", "floatingPanes", "floatingWindows", "slots"],
  );
});

test("two engines hold independent window state", () => {
  const a = createWindowStore();
  const b = createWindowStore();
  a.setState(emptyState());
  b.setState(emptyState());
  a.getState().actions.openPane(paneInput({ id: "p1" }));
  assert.equal(a.getState().slots.main.length, 1);
  assert.equal(b.getState().slots.main.length, 0);
});

// ---- persistence (mock localStorage, since vitest runs in node) ----

test("read/write persisted state round-trips through localStorage", () => {
  const stored = new Map<string, string>();
  const globalRef = globalThis as { window?: unknown };
  const prev = globalRef.window;
  globalRef.window = {
    localStorage: {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => {
        stored.set(k, v);
      },
      removeItem: (k: string) => {
        stored.delete(k);
      },
    },
  };
  try {
    const state = openPaneTx(emptyState(), paneInput({ id: "p1" }), "p1", "f1");
    writePersistedWindowState(state);
    const read = readPersistedWindowState();
    assert.equal(read.slots.main.length, 1);
    assert.equal(read.slots.main[0]!.id, "p1");
    assert.equal(read.activePaneId, "p1");
  } finally {
    globalRef.window = prev;
  }
});

test("readPersistedWindowState backfills an empty left slot (rail) without touching populated slots", () => {
  // The rail's left slot is fed from a default-open contribution; register one so
  // createDefaultWorkbenchSlots() yields a left pane in this isolated test env.
  const railContribution: PaneContribution = {
    id: "test-rail",
    kind: "native",
    title: "Test Rail",
    defaultPane: { kind: "projects", slot: "left", open: true },
    Render: () => null,
  };
  registerPaneContribution(railContribution);

  const stored = new Map<string, string>();
  const globalRef = globalThis as { window?: unknown };
  const prev = globalRef.window;
  globalRef.window = {
    localStorage: {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => {
        stored.set(k, v);
      },
      removeItem: (k: string) => {
        stored.delete(k);
      },
    },
  };
  try {
    // Partial-empty persisted state — populated right, EMPTY left — the windowed-
    // engine migration regression. Not all-empty, so the old all-or-nothing reseed
    // (isWorkbenchSlotsEmpty) would NOT have healed it, and the rail (which gates
    // on a non-null contract) would silently never render.
    const state: PersistedWindowState = {
      ...emptyState(),
      slots: insertPane(createEmptySlots(), pane("r1", { slot: "right" })),
    };
    writePersistedWindowState(state);
    const read = readPersistedWindowState();
    assert.ok(read.slots.left.length > 0, "empty left slot is backfilled from defaults");
    assert.equal(read.slots.right.length, 1, "populated right slot is preserved");
    assert.equal(read.slots.right[0]!.id, "r1");
  } finally {
    globalRef.window = prev;
  }
});
