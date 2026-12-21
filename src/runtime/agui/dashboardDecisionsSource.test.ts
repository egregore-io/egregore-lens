// @vitest-environment jsdom
// The Action Board's read-only `decisions` source for the Projects dashboard
// (C35 port, C38 listener, C43 data). The store is real; the backend is the
// shared fake behind lensElectron, read through the real runtime binding, or
// a scripted reader where a read has to be held or shaped. Every owner is a
// host-made frozen object: its identity is the generation, its reader is
// bound to one runtime, and it reads the first page of OPEN decisions only.
// Reads happen only while an owner is subscribed, on the store's one window
// listener, single-flight with one trailing read. A released owner's late
// answer is dropped; a new owner never inherits a predecessor's rows; a
// failed re-read keeps the last rows visibly stale; nothing is stored.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import type {
  ProjectDecisionsOwner,
  ProjectDecisionsScope,
  ProjectDecisionsSnapshot,
} from "@/ports";
import { createActionBoardProjectIntegration } from "@/ui/extensions/action-board/ActionBoardProjectIntegration";
import {
  readDashboardDecisions,
  refreshDashboardDecisions,
  subscribeActionBoardItems,
  subscribeActionBoardTracks,
  subscribeDashboardDecisions,
  type ActionTracksSource,
} from "@/ui/extensions/action-board/actionBoardStore";
import type {
  ActionDecision,
  ActionDecisionsListInput,
  ActionDecisionsListResult,
} from "../implementations/tauriDomains";
import { createFakeActionItemsBackend, domainActionItemsRuntime } from "./__tests__/fakeActionItemsBackend";

const backend = createFakeActionItemsBackend();
const runtime = domainActionItemsRuntime();
const LIMIT = 5;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function input(scope: ProjectDecisionsScope): ActionDecisionsListInput {
  return scope.kind === "all"
    ? { state: "open", limit: LIMIT }
    : { project_id: scope.projectId, state: "open", limit: LIMIT };
}

/** As the host builds one: frozen, its reader bound, no argument to widen. */
function owner(
  scope: ProjectDecisionsScope = { kind: "all" },
  read: (input: ActionDecisionsListInput) => Promise<ActionDecisionsListResult> = (args) =>
    runtime.listDecisions(args),
): ProjectDecisionsOwner {
  return Object.freeze({
    scope: Object.freeze({ ...scope }),
    limit: LIMIT,
    readFirstPage: () => read(input(scope)),
  });
}

function seed(count: number, projectId?: string) {
  for (let index = 0; index < count; index += 1) {
    backend.seedDecision({ title: `Question ${index + 1}`, ...(projectId ? { project_id: projectId } : {}) });
  }
}

function page(decisions: ActionDecision[], open: number): ActionDecisionsListResult {
  return { decisions, counts: { open, decided: 0, withdrawn: 0 }, has_more: open > decisions.length, next_cursor: open > decisions.length ? "9" : null };
}

function decision(ref: string, title: string, projectId: string | null = null): ActionDecision {
  return {
    id: `id-${ref}`,
    ref,
    project_id: projectId,
    track_id: null,
    title,
    context: "",
    area: "",
    options: [],
    recommended_key: null,
    recommendation: "",
    state: "open",
    origin: "local_user",
    asked_by: { type: "user", id: "user", label: "User" },
    answer: null,
    revision: 1,
    created_at: 1,
    updated_at: 1,
    decided_at: null,
  };
}

function decisionReads() {
  return backend.state.calls.filter((call) => call.command === "projects.action_decisions_list");
}

function changed() {
  window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { kind: "decision" } }));
}

async function flush() {
  for (let round = 0; round < 4; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

function refs(snapshot: ProjectDecisionsSnapshot | null): string[] {
  return snapshot && "decisions" in snapshot ? snapshot.decisions.map((row) => row.ref) : [];
}

const unsubscribes: Array<() => void> = [];
function subscribe(target: ProjectDecisionsOwner, listener: () => void = () => undefined) {
  const stop = subscribeDashboardDecisions(target, listener);
  unsubscribes.push(stop);
  return stop;
}

beforeEach(() => {
  backend.reset();
  backend.install();
  window.localStorage.clear();
});

afterEach(async () => {
  for (const stop of unsubscribes.splice(0)) stop();
  await flush();
  vi.restoreAllMocks();
  delete window.lensElectron;
});

describe("dashboard decisions source", () => {
  it("is the contribution's decisions source, beside its action items", () => {
    const contribution = createActionBoardProjectIntegration();
    expect(contribution.decisions).toEqual({
      subscribe: subscribeDashboardDecisions,
      getSnapshot: readDashboardDecisions,
      refresh: refreshDashboardDecisions,
    });
  });

  it("reads the first page of open decisions with the backend's true total", async () => {
    seed(4, "p1");
    seed(3);
    const all = owner();
    expect(readDashboardDecisions(all)).toBeNull();
    subscribe(all);
    expect(readDashboardDecisions(all)).toMatchObject({ owner: all, state: "loading" });
    await vi.waitFor(() => expect(readDashboardDecisions(all)?.state).toBe("current"));
    const snapshot = readDashboardDecisions(all)!;
    expect(refs(snapshot)).toEqual(["D-1", "D-2", "D-3", "D-4", "D-5"]);
    expect(snapshot).toMatchObject({ owner: all, openTotal: 7 });
    expect(typeof (snapshot as { readAt: number }).readAt).toBe("number");
    expect(Object.isFrozen(snapshot)).toBe(true);
    // Exactly the open first page: no cursor is ever sent.
    expect(decisionReads().map((call) => call.args)).toEqual([{ state: "open", limit: 5 }]);

    const p1 = owner({ kind: "project", projectId: "p1" });
    subscribe(p1);
    await vi.waitFor(() => expect(readDashboardDecisions(p1)?.state).toBe("current"));
    expect(readDashboardDecisions(p1)).toMatchObject({ openTotal: 4 });
    expect(decisionReads().at(-1)?.args).toEqual({ project_id: "p1", state: "open", limit: 5 });
  });

  it("follows every bounded page for a Projects Center owner", async () => {
    seed(12, "p1");
    const scope = { kind: "project", projectId: "p1" } as const;
    const home = { ...owner(scope), readNextPage: (cursor: string) => runtime.listDecisions({ ...input(scope), cursor }) };
    subscribe(home);
    await vi.waitFor(() => expect(refs(readDashboardDecisions(home))).toHaveLength(12));
    expect(decisionReads()).toHaveLength(3);
  });

  it("keeps the backend's total when a page holds fewer rows than it", async () => {
    const short = owner({ kind: "all" }, async () => page([decision("D-1", "One"), decision("D-2", "Two")], 7));
    subscribe(short);
    await vi.waitFor(() => expect(readDashboardDecisions(short)?.state).toBe("current"));
    expect(refs(readDashboardDecisions(short))).toEqual(["D-1", "D-2"]);
    expect(readDashboardDecisions(short)).toMatchObject({ openTotal: 7 });
  });

  it("holds the store's one window listener for items, tracks and dashboard owners", async () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const active = () =>
      add.mock.calls.filter(([name]) => name === LENS_ACTION_ITEMS_REFRESH_EVENT).length -
      remove.mock.calls.filter(([name]) => name === LENS_ACTION_ITEMS_REFRESH_EVENT).length;
    const tracks = { ...runtime } as ActionTracksSource;
    const stopItems = subscribeActionBoardItems(() => undefined);
    const stopTracks = subscribeActionBoardTracks(tracks, () => undefined);
    const a = owner();
    const b = owner({ kind: "project", projectId: "p1" });
    const stopA = subscribeDashboardDecisions(a, () => undefined);
    const stopB = subscribeDashboardDecisions(b, () => undefined);
    expect(active()).toBe(1);
    stopA();
    stopA();
    const again = subscribeDashboardDecisions(a, () => undefined);
    expect(active()).toBe(1);
    again();
    stopB();
    stopItems();
    stopTracks();
    expect(active()).toBe(0);
    await flush();
  });

  it("re-reads every subscribed owner once per burst, single-flight, in start order", async () => {
    const reads: Array<ReturnType<typeof deferred<ActionDecisionsListResult>>> = [];
    const scripted = owner({ kind: "all" }, () => {
      const next = deferred<ActionDecisionsListResult>();
      reads.push(next);
      return next.promise;
    });
    const seen: string[][] = [];
    subscribe(scripted, () => seen.push(refs(readDashboardDecisions(scripted))));
    expect(reads).toHaveLength(1);
    changed();
    changed();
    changed();
    expect(reads).toHaveLength(1);
    reads[0].resolve(page([decision("D-1", "First")], 1));
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    reads[1].resolve(page([decision("D-1", "First"), decision("D-2", "Second")], 2));
    await flush();
    expect(reads).toHaveLength(2);
    expect(seen).toEqual([["D-1"], ["D-1", "D-2"]]);
    expect(readDashboardDecisions(scripted)).toMatchObject({ state: "current", openTotal: 2 });
  });

  it("drops a released owner's late answer and notifies nobody", async () => {
    const held = deferred<ActionDecisionsListResult>();
    const a = owner({ kind: "all" }, () => held.promise);
    const listener = vi.fn();
    const stop = subscribeDashboardDecisions(a, listener);
    stop();
    held.resolve(page([decision("D-1", "Late")], 1));
    await flush();
    expect(listener).not.toHaveBeenCalled();
    expect(readDashboardDecisions(a)).toBeNull();
  });

  it("starts a new owner of the same scope at loading, never with its predecessor's rows", async () => {
    seed(2);
    const first = owner();
    subscribe(first);
    await vi.waitFor(() => expect(readDashboardDecisions(first)?.state).toBe("current"));
    backend.state.holdDecisionReads = true;
    const second = owner();
    subscribe(second);
    expect(readDashboardDecisions(second)).toEqual({ owner: second, state: "loading" });
    backend.state.holdDecisionReads = false;
    backend.releaseHeldDecisionReads();
    await vi.waitFor(() => expect(readDashboardDecisions(second)?.state).toBe("current"));
  });

  it("never shows a replaced runtime's held answer under the rebuilt owner", async () => {
    const held = deferred<ActionDecisionsListResult>();
    const onFirst = owner({ kind: "all" }, () => held.promise);
    const stopFirst = subscribeDashboardDecisions(onFirst, () => undefined);
    stopFirst();
    const onSecond = owner({ kind: "all" }, async () => page([decision("D-2", "From R2")], 1));
    const seen: string[][] = [];
    subscribe(onSecond, () => seen.push(refs(readDashboardDecisions(onSecond))));
    held.resolve(page([decision("D-1", "From R1")], 1));
    await flush();
    expect(readDashboardDecisions(onSecond)).toMatchObject({ state: "current", openTotal: 1 });
    expect(refs(readDashboardDecisions(onSecond))).toEqual(["D-2"]);
    expect(seen.flat()).not.toContain("D-1");
    expect(readDashboardDecisions(onFirst)).toBeNull();
  });

  it("fails a first read with no rows or total, and keeps the last rows visibly stale after a success", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    seed(3);
    backend.state.failDecisionList = new Error("projects.action_decisions_list: database is locked");
    const all = owner();
    subscribe(all);
    await vi.waitFor(() => expect(readDashboardDecisions(all)?.state).toBe("failed"));
    expect(readDashboardDecisions(all)).toEqual({ owner: all, state: "failed", error: "database is locked" });

    backend.state.failDecisionList = null;
    refreshDashboardDecisions(all);
    await vi.waitFor(() => expect(readDashboardDecisions(all)?.state).toBe("current"));
    const current = readDashboardDecisions(all) as Extract<ProjectDecisionsSnapshot, { decisions: unknown }>;
    expect(current.openTotal).toBe(3);

    backend.state.failDecisionList = new Error("projects.action_decisions_list: Backend offline");
    changed();
    await vi.waitFor(() => expect(readDashboardDecisions(all)?.state).toBe("stale"));
    expect(readDashboardDecisions(all)).toEqual({
      owner: all,
      state: "stale",
      decisions: current.decisions,
      openTotal: 3,
      readAt: current.readAt,
      error: "Backend offline",
    });

    backend.state.failDecisionList = null;
    changed();
    await vi.waitFor(() => expect(readDashboardDecisions(all)?.state).toBe("current"));
    expect(readDashboardDecisions(all)).not.toHaveProperty("error");
  });

  it("reads nothing after the last unsubscribe, ignores refresh for an owner it does not hold, and stores nothing", async () => {
    seed(1);
    const all = owner();
    const stop = subscribeDashboardDecisions(all, () => undefined);
    await vi.waitFor(() => expect(readDashboardDecisions(all)?.state).toBe("current"));
    stop();
    const before = decisionReads().length;
    changed();
    refreshDashboardDecisions(all);
    refreshDashboardDecisions(owner());
    await flush();
    expect(decisionReads()).toHaveLength(before);
    expect(window.localStorage.length).toBe(0);
  });
});
