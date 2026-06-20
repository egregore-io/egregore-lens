import { describe, expect, it, vi } from "vitest";
import { canGoBack, canGoForward, createNavigationStore, recordTx } from "./navigationStore";
import type { ViewRef } from "./viewRef";

const session = (id: string): ViewRef => ({ kind: "session", sessionId: id });

describe("recordTx", () => {
  it("appends and advances index", () => {
    let s = { stack: [] as ViewRef[], index: -1 };
    s = recordTx(s, session("a"));
    s = recordTx(s, session("b"));
    expect(s.stack.map((r) => (r.kind === "session" ? r.sessionId : ""))).toEqual(["a", "b"]);
    expect(s.index).toBe(1);
  });

  it("de-dupes the current entry", () => {
    let s = { stack: [] as ViewRef[], index: -1 };
    s = recordTx(s, session("a"));
    s = recordTx(s, session("a"));
    expect(s.stack).toHaveLength(1);
    expect(s.index).toBe(0);
  });

  it("truncates forward history on a new record after going back", () => {
    let s = { stack: [] as ViewRef[], index: -1 };
    s = recordTx(s, session("a"));
    s = recordTx(s, session("b"));
    s = { ...s, index: 0 }; // simulate a Back
    s = recordTx(s, session("c"));
    expect(s.stack.map((r) => (r.kind === "session" ? r.sessionId : ""))).toEqual(["a", "c"]);
    expect(s.index).toBe(1);
  });
});

describe("canGoBack / canGoForward", () => {
  it("reflect the index position", () => {
    const s = { stack: [session("a"), session("b")], index: 1 };
    expect(canGoBack(s)).toBe(true);
    expect(canGoForward(s)).toBe(false);
    expect(canGoBack({ ...s, index: 0 })).toBe(false);
    expect(canGoForward({ ...s, index: 0 })).toBe(true);
  });
});

describe("createNavigationStore().navigate (base behavior)", () => {
  it("moves the index and enters the target", () => {
    const store = createNavigationStore();
    store.getState().actions.record(session("a"));
    store.getState().actions.record(session("b"));
    const effects = { deactivateView: vi.fn(), enterView: vi.fn() };
    store.getState().actions.navigate(-1, effects);
    expect(store.getState().index).toBe(0);
    expect(effects.enterView).toHaveBeenCalledWith(session("a"), expect.any(Function));
  });

  it("no-ops at the ends", () => {
    const store = createNavigationStore();
    store.getState().actions.record(session("a"));
    const effects = { deactivateView: vi.fn(), enterView: vi.fn() };
    store.getState().actions.navigate(-1, effects);
    expect(store.getState().index).toBe(0);
    expect(effects.enterView).not.toHaveBeenCalled();
  });
});

describe("navigate — takeover exit (coding-back regression)", () => {
  const takeover = (viewDefId: string): ViewRef => ({ kind: "takeover", viewDefId, params: {} });

  it("Back out of a takeover deactivates the view and does NOT re-enter the target", () => {
    // Dashboard chat session, then entered the project coding takeover.
    const store = createNavigationStore();
    store.getState().actions.record(session("dash"));
    store.getState().actions.record(takeover("coding"));
    expect(store.getState().index).toBe(1);

    const effects = { deactivateView: vi.fn(), enterView: vi.fn() };
    store.getState().actions.navigate(-1, effects);

    expect(effects.deactivateView).toHaveBeenCalledWith("coding"); // ← the fix
    expect(effects.enterView).not.toHaveBeenCalled(); // deactivation restores the snapshot
    expect(store.getState().index).toBe(0);
  });

  it("Back into (not out of) a takeover still enters the target normally", () => {
    const store = createNavigationStore();
    store.getState().actions.record(takeover("coding"));
    store.getState().actions.record(session("after"));
    const effects = { deactivateView: vi.fn(), enterView: vi.fn() };
    store.getState().actions.navigate(-1, effects); // exiting a SESSION, target is a takeover
    expect(effects.deactivateView).not.toHaveBeenCalled();
    expect(effects.enterView).toHaveBeenCalledWith(takeover("coding"), expect.any(Function));
  });
});

describe("openView", () => {
  it("records the ref AND materializes via enterView", () => {
    const store = createNavigationStore();
    const effects = { deactivateView: vi.fn(), enterView: vi.fn() };
    store.getState().actions.openView({ kind: "session", sessionId: "a" }, effects);
    expect(store.getState().stack).toHaveLength(1);
    expect(store.getState().index).toBe(0);
    expect(effects.enterView).toHaveBeenCalledWith(
      { kind: "session", sessionId: "a" },
      expect.any(Function),
    );
  });
  it("de-dupes the current view but still materializes", () => {
    const store = createNavigationStore();
    const effects = { deactivateView: vi.fn(), enterView: vi.fn() };
    store.getState().actions.openView({ kind: "session", sessionId: "a" }, effects);
    store.getState().actions.openView({ kind: "session", sessionId: "a" }, effects);
    expect(store.getState().stack).toHaveLength(1);
    expect(effects.enterView).toHaveBeenCalledTimes(2);
  });
});

describe("navigate / openView — rollback on failed materialization", () => {
  it("navigate rolls the index back when enterView reports failure", () => {
    const store = createNavigationStore();
    store.getState().actions.record(session("a"));
    store.getState().actions.record(session("b")); // index 1
    // Simulate a failed async session load: enterView invokes its onError.
    const effects = {
      deactivateView: vi.fn(),
      enterView: (_ref: ViewRef, onError?: () => void) => onError?.(),
    };
    store.getState().actions.navigate(-1, effects); // → index 0, then rolled back to 1
    expect(store.getState().index).toBe(1);
  });

  it("navigate keeps the new index when enterView succeeds (no onError call)", () => {
    const store = createNavigationStore();
    store.getState().actions.record(session("a"));
    store.getState().actions.record(session("b"));
    const effects = { deactivateView: vi.fn(), enterView: vi.fn() };
    store.getState().actions.navigate(-1, effects);
    expect(store.getState().index).toBe(0);
  });

  it("openView restores the prior stack + index when enterView reports failure", () => {
    const store = createNavigationStore();
    store.getState().actions.record(session("a")); // index 0, stack [a]
    const effects = {
      deactivateView: vi.fn(),
      enterView: (_ref: ViewRef, onError?: () => void) => onError?.(),
    };
    store.getState().actions.openView(session("b"), effects); // append b, then roll back
    expect(
      store.getState().stack.map((r) => (r.kind === "session" ? r.sessionId : "")),
    ).toEqual(["a"]);
    expect(store.getState().index).toBe(0);
  });
});
