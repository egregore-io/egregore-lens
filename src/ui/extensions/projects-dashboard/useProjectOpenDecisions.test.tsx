// @vitest-environment jsdom
// The dashboard host hook over the Action Board's decisions source (C35
// "Decisions source"), against a scripted source. The host builds a frozen
// owner per capture (registry contribution, runtime-bound reader, scope);
// it checks currency from host state before subscribing, on every
// notification and before Retry; it admits only the current owner's
// snapshot; and a provider fault is contained as `unavailable` with exactly
// one host-owned report per owner.
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdmittedDecision, DecidedDecision } from "./projectDecisions";
import type { ProjectDecisionsOwner, ProjectDecisionsScope, ProjectDecisionsSource } from "@/ports";

const host = vi.hoisted(() => ({
  integrations: [] as Array<{ extension: { id: string }; integration: Record<string, unknown> }>,
  revision: 0,
  listeners: new Set<() => void>(),
  reader: null as unknown,
  writer: null as unknown,
  report: vi.fn(),
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ui/extensions/host")>();
  return {
    ...actual,
    listRegisteredProjectIntegrations: () => host.integrations,
    registeredExtensionsRevision: () => host.revision,
    subscribeRegisteredExtensions: (listener: () => void) => {
      host.listeners.add(listener);
      return () => host.listeners.delete(listener);
    },
    useOpenDecisionsReader: () => host.reader,
    useDecisionWriter: () => host.writer,
    surfaceUserActionError: host.report,
  };
});

import { useProjectOpenDecisions, type ProjectOpenDecisions } from "./useProjectOpenDecisions";

const reader = vi.fn(async () => ({
  decisions: [],
  counts: { open: 0, decided: 0, withdrawn: 0 },
  has_more: false,
  next_cursor: null,
}));

type Scripted = ProjectDecisionsSource & {
  owners: ProjectDecisionsOwner[];
  notify: Map<ProjectDecisionsOwner, () => void>;
  unsubscribed: ProjectDecisionsOwner[];
};

function scriptedSource(snapshot?: (owner: ProjectDecisionsOwner) => unknown): Scripted {
  const source: Scripted = {
    owners: [],
    notify: new Map(),
    unsubscribed: [],
    subscribe: vi.fn((owner: ProjectDecisionsOwner, listener: () => void) => {
      source.owners.push(owner);
      source.notify.set(owner, listener);
      return () => source.unsubscribed.push(owner);
    }),
    getSnapshot: vi.fn((owner: ProjectDecisionsOwner) =>
      snapshot ? snapshot(owner) : { owner, state: "current", decisions: [], openTotal: 0, readAt: 1 },
    ) as never,
    refresh: vi.fn(),
  };
  return source;
}

function register(decisions: unknown, extra: Record<string, unknown> = {}) {
  const integration = {
    id: "action-board",
    contract: "lens.project-action-board",
    version: 1,
    title: "Action Board",
    ...(decisions === undefined ? {} : { decisions }),
    ...extra,
  };
  host.integrations.splice(0, Infinity, { extension: { id: "lens.action-board" }, integration });
  return integration;
}

function bumpRegistry() {
  host.revision += 1;
  for (const listener of [...host.listeners]) listener();
}

const seen: ProjectOpenDecisions[] = [];
function Probe({ scope }: { scope: ProjectDecisionsScope | null }) {
  seen.push(useProjectOpenDecisions(scope));
  return null;
}
const p1: ProjectDecisionsScope = { kind: "project", projectId: "p1" };
const p2: ProjectDecisionsScope = { kind: "project", projectId: "p2" };

beforeEach(() => {
  host.integrations.splice(0);
  host.revision = 0;
  host.listeners.clear();
  host.reader = reader;
  host.writer = null;
  host.report.mockReset();
  reader.mockClear();
  seen.length = 0;
});

afterEach(cleanup);

describe("useProjectOpenDecisions", () => {
  it("subscribes a frozen owner whose reader reads its own scope only", async () => {
    const source = scriptedSource();
    register(source);
    render(<Probe scope={p1} />);
    expect(source.owners).toHaveLength(1);
    const [owner] = source.owners;
    expect(Object.isFrozen(owner)).toBe(true);
    expect(owner.scope).toEqual(p1);
    expect(owner.limit).toBe(5);
    await owner.readFirstPage();
    expect(reader).toHaveBeenCalledWith({ projectId: "p1" }, 5);
    expect(seen.at(-1)?.view).toEqual({ state: "current", decisions: [], openTotal: 0, readAt: 1 });
    expect(seen.at(-1)?.retry).toBeNull();
  });

  it("re-captures a re-registered Action Board and ignores the old capture's notifications", () => {
    const first = scriptedSource();
    register(first);
    render(<Probe scope={p1} />);
    const second = scriptedSource();
    act(() => {
      register(second);
      bumpRegistry();
    });
    expect(first.unsubscribed).toEqual(first.owners);
    expect(second.owners).toHaveLength(1);
    expect(second.owners[0]).not.toBe(first.owners[0]);
    const renders = seen.length;
    act(() => first.notify.get(first.owners[0])!());
    expect(seen.length).toBe(renders);
  });

  it("builds a new owner for every scope change, so p1 -> p2 -> p1 never revives the first", () => {
    const source = scriptedSource();
    register(source);
    const view = render(<Probe scope={p1} />);
    view.rerender(<Probe scope={p2} />);
    view.rerender(<Probe scope={p1} />);
    expect(source.owners).toHaveLength(3);
    expect(new Set(source.owners).size).toBe(3);
    expect(source.owners.map((owner) => owner.scope)).toEqual([p1, p2, p1]);
    expect(source.unsubscribed).toEqual(source.owners.slice(0, 2));
  });

  it("contains a throwing subscribe as unavailable with exactly one host-worded report", () => {
    const source = scriptedSource();
    source.subscribe = vi.fn(() => {
      throw new Error("provider secret");
    });
    register(source);
    const view = render(<Probe scope={p1} />);
    view.rerender(<Probe scope={p1} />);
    expect(seen.at(-1)?.view).toEqual({ state: "unavailable" });
    expect(host.report).toHaveBeenCalledTimes(1);
    const [error, options] = host.report.mock.calls[0];
    expect(error).toBeInstanceOf(Error);
    expect(String(error.message)).toBe("[projects] Action Board decisions source subscribe threw.");
    expect(options).toMatchObject({
      area: "projects.decisions",
      action: "lens.action-board:decisions.read",
      message: "Could not show decisions",
      details: { reason: "subscribe threw" },
      toast: false,
    });
    expect(JSON.stringify(host.report.mock.calls)).not.toContain("provider secret");
  });

  it("contains a throwing getSnapshot and a refused snapshot with one report per owner", () => {
    const throwing = scriptedSource(() => {
      throw new Error("provider secret");
    });
    register(throwing);
    const view = render(<Probe scope={p1} />);
    view.rerender(<Probe scope={p1} />);
    expect(seen.at(-1)?.view).toEqual({ state: "unavailable" });
    expect(host.report).toHaveBeenCalledTimes(1);
    expect(host.report.mock.calls[0][1].details).toEqual({ reason: "getSnapshot threw" });

    host.report.mockReset();
    const foreign = scriptedSource(() => ({ owner: {}, state: "loading" }));
    act(() => {
      register(foreign);
      bumpRegistry();
    });
    view.rerender(<Probe scope={p1} />);
    expect(seen.at(-1)?.view).toEqual({ state: "unavailable" });
    expect(host.report).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(host.report.mock.calls)).not.toContain("provider secret");
  });

  it("ignores a notification after cleanup", () => {
    const source = scriptedSource();
    register(source);
    const view = render(<Probe scope={p1} />);
    const notify = source.notify.get(source.owners[0])!;
    view.unmount();
    const reads = vi.mocked(source.getSnapshot).mock.calls.length;
    expect(() => act(() => notify())).not.toThrow();
    expect(vi.mocked(source.getSnapshot).mock.calls.length).toBe(reads);
  });

  it("is unavailable without subscribing when there is no reader, no scope or a not-ready activation", () => {
    const source = scriptedSource();
    register(source);
    host.reader = null;
    render(<Probe scope={p1} />);
    expect(seen.at(-1)?.view).toEqual({ state: "unavailable" });
    cleanup();
    host.reader = reader;
    render(<Probe scope={null} />);
    expect(seen.at(-1)?.view).toEqual({ state: "unavailable" });
    cleanup();
    register(source, {
      activation: {
        getSnapshot: () => ({ status: "loading" }),
        subscribe: () => () => undefined,
        activate: vi.fn(),
        retry: vi.fn(),
      },
    });
    render(<Probe scope={p1} />);
    expect(seen.at(-1)?.view).toEqual({ state: "unavailable" });
    expect(source.subscribe).not.toHaveBeenCalled();
    expect(host.report).not.toHaveBeenCalled();
  });

  it("is unavailable without a report when the Action Board or its source is missing", () => {
    render(<Probe scope={p1} />);
    expect(seen.at(-1)?.view).toEqual({ state: "unavailable" });
    cleanup();
    register(undefined);
    render(<Probe scope={p1} />);
    expect(seen.at(-1)?.view).toEqual({ state: "unavailable" });
    // Only the official owner's contribution is read.
    const foreign = scriptedSource();
    host.integrations.splice(0, Infinity, {
      extension: { id: "lens.not-the-board" },
      integration: { id: "action-board", decisions: foreign },
    });
    cleanup();
    render(<Probe scope={p1} />);
    expect(foreign.subscribe).not.toHaveBeenCalled();
    expect(host.report).not.toHaveBeenCalled();
  });

  it("offers Retry only when failed or stale, and refreshes once after the currency check", () => {
    let state: unknown = "failed";
    const source = scriptedSource((owner) =>
      state === "failed"
        ? { owner, state: "failed", error: "offline" }
        : { owner, state: "stale", decisions: [], openTotal: 2, readAt: 1, error: "offline" },
    );
    register(source);
    const view = render(<Probe scope={p1} />);
    expect(seen.at(-1)?.view).toEqual({ state: "failed", error: "offline" });
    act(() => seen.at(-1)!.retry!());
    expect(source.refresh).toHaveBeenCalledTimes(1);
    expect(source.refresh).toHaveBeenCalledWith(source.owners[0]);
    state = "stale";
    view.rerender(<Probe scope={p1} />);
    expect(seen.at(-1)?.view).toMatchObject({ state: "stale", openTotal: 2 });
    // Retired without a registry notification: Retry no longer reaches it.
    register(scriptedSource());
    act(() => seen.at(-1)!.retry!());
    expect(source.refresh).toHaveBeenCalledTimes(1);
  });

  describe("writes", () => {
    const openRow = {
      id: "d1", ref: "D-3", project_id: "p1", track_id: null, title: "Ship?", context: "", area: "",
      options: [{ key: "a", label: "Ship now", description: "" }, { key: "b", label: "Wait", description: "" }],
      recommended_key: "a", recommendation: "", state: "open", origin: "local_user",
      asked_by: { type: "user", id: "user", label: "User" }, answer: null, revision: 4,
      created_at: 1, updated_at: 1, decided_at: null,
    };
    const decidedRow = {
      ...openRow, id: "d0", ref: "D-2", state: "decided", revision: 7, decided_at: 50,
      answer: { id: "e1", decision_id: "d0", number: 1, action: "answer", option_key: "b", option_label: "Wait",
        text: null, note: "", by: { type: "user", id: "user", label: "User" }, source: "local_user",
        decision_revision: 7, created_at: 50 },
    };
    function page(decided: unknown[]) {
      return { decisions: decided, counts: { open: 1, decided: decided.length, withdrawn: 0 }, has_more: false, next_cursor: null };
    }
    function writer(over: Record<string, unknown> = {}) {
      return {
        answer: vi.fn(async () => ({ status: "ok", decision: {} })),
        reopen: vi.fn(async () => ({ status: "ok", decision: {} })),
        withdraw: vi.fn(async () => ({ status: "ok", decision: { revision: 5 } })),
        listDecided: vi.fn(async () => page([decidedRow])),
        ...over,
      };
    }
    it("keeps portfolio decision actions live without fetching the decided history", async () => {
      const w = writer();
      host.writer = w;
      register(scriptedSource((owner) => ({ owner, state: "current", decisions: [openRow], openTotal: 1, readAt: 1 })));
      function Portfolio() {
        seen.push(useProjectOpenDecisions(p1, true, false));
        return null;
      }
      render(<Portfolio />);
      expect(seen.at(-1)?.decided.state).toBe("unavailable");
      await act(() => seen.at(-1)!.answer!(shown(), { kind: "option", key: "b" }));
      expect(w.answer).toHaveBeenCalledOnce();
      expect(w.listDecided).not.toHaveBeenCalled();
    });

    function mounted(w: ReturnType<typeof writer> | null) {
      host.writer = w;
      const source = scriptedSource((owner) => ({ owner, state: "current", decisions: [openRow], openTotal: 1, readAt: 1 }));
      register(source);
      render(<Probe scope={p1} />);
      return source;
    }
    const shown = () => {
      const view = seen.at(-1)!.view;
      if (view.state !== "current") throw new Error("not current");
      return view.decisions[0] as AdmittedDecision;
    };

    it("offers no write without a writer, and reads no decided list", () => {
      mounted(null);
      expect(seen.at(-1)?.answer).toBeNull();
      expect(seen.at(-1)?.reopen).toBeNull();
      expect(seen.at(-1)?.decided).toEqual({ state: "unavailable" });
    });

    it("answers at the id and revision shown, then re-reads the open and the decided lists", async () => {
      const w = writer();
      const source = mounted(w);
      await waitFor(() => expect(seen.at(-1)?.decided.state).toBe("current"));
      expect(w.listDecided).toHaveBeenCalledWith({ projectId: "p1" }, 100);
      const outcome = await act(() => seen.at(-1)!.answer!(shown(), { kind: "option", key: "b" }));
      expect(outcome).toEqual({ ok: true });
      expect(w.answer).toHaveBeenCalledWith("d1", 4, { via: "change", option_key: "b" });
      expect(source.refresh).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(w.listDecided).toHaveBeenCalledTimes(2));
    });

    it("refuses a captured reopen when its contribution was replaced before the next render", async () => {
      const w = writer();
      mounted(w);
      await waitFor(() => expect(seen.at(-1)?.decided.state).toBe("current"));
      const reopen = seen.at(-1)!.reopen!;
      register(scriptedSource());
      const outcome = await act(() => reopen({id: "d0", ref: "D-2", revision: 7}));
      expect(outcome.ok).toBe(false);
      expect(w.reopen).not.toHaveBeenCalled();
    });

    it("sends written words as text, and reopens at the decided row's revision", async () => {
      const w = writer();
      mounted(w);
      await waitFor(() => expect(seen.at(-1)?.decided.state).toBe("current"));
      await act(() => seen.at(-1)!.answer!(shown(), { kind: "text", text: "Neither" }));
      expect(w.answer).toHaveBeenCalledWith("d1", 4, { via: "change", text: "Neither" });
      const decided = seen.at(-1)!.decided;
      if (decided.state !== "current") throw new Error("not current");
      const row = decided.decisions[0] as DecidedDecision;
      expect(row).toEqual({ id: "d0", ref: "D-2", title: "Ship?", answer: "(b) Wait", selectedOption: { key: "b", label: "Wait" }, note: "", decidedAt: 50, revision: 7 });
      await act(() => seen.at(-1)!.reopen!(row));
      expect(w.reopen).toHaveBeenCalledWith("d0", 7);
    });

    it("F4B: a notice stays with the project it was made in and never shows in another", async () => {
      const w = writer({ listDecided: vi.fn(async () => page([])) });
      host.writer = w;
      const source = scriptedSource((owner) => ({
        owner, state: "current", openTotal: 1, readAt: 1,
        decisions: [{ ...openRow, project_id: owner.scope.kind === "project" ? owner.scope.projectId : null }],
      }));
      register(source);
      const view = render(<Probe scope={p1} />);
      act(() => seen.at(-1)!.setNotice({ tone: "done", text: "D-3 removed from the board.", undo: { id: "d1", ref: "D-3", revision: 5 } }));
      expect(seen.at(-1)?.notice?.text).toBe("D-3 removed from the board.");
      view.rerender(<Probe scope={p2} />);
      expect(seen.at(-1)?.notice).toBeNull();
      view.rerender(<Probe scope={p1} />);
      expect(seen.at(-1)?.notice).toBeNull();
    });

    it("runs the caller's step after the answer is recorded and BEFORE the lists are read again", async () => {
      const w = writer();
      const source = mounted(w);
      await waitFor(() => expect(seen.at(-1)?.decided.state).toBe("current"));
      const order: string[] = [];
      (source.refresh as ReturnType<typeof vi.fn>).mockImplementation(() => { order.push("refresh"); });
      w.answer.mockImplementation(async () => { order.push("answer"); return { status: "ok", decision: {} }; });
      await act(() => seen.at(-1)!.answer!(shown(), { kind: "option", key: "a" }, async () => { order.push("tell"); }));
      expect(order).toEqual(["answer", "tell", "refresh"]);
      // A refused answer never runs it.
      w.answer.mockImplementation(async () => ({ status: "conflict", decision: {} }));
      const told = vi.fn(async () => undefined);
      await act(() => seen.at(-1)!.answer!(shown(), { kind: "option", key: "a" }, told));
      expect(told).not.toHaveBeenCalled();
    });

    it("keeps the answering card in the view until the caller's step ends, even when the store no longer lists it", async () => {
      const w = writer();
      host.writer = w;
      let open: unknown[] = [openRow];
      const source = scriptedSource((owner) => ({ owner, state: "current", decisions: open, openTotal: open.length, readAt: open.length + 1 }));
      register(source);
      render(<Probe scope={p1} />);
      let finish: () => void = () => undefined;
      const rows = () => {
        const view = seen.at(-1)!.view;
        return view.state === "current" ? view.decisions.map((row) => row.id) : view.state;
      };
      let pending: Promise<unknown> = Promise.resolve();
      await act(async () => {
        pending = seen.at(-1)!.answer!(shown(), { kind: "option", key: "a" }, () => new Promise<void>((resolve) => { finish = resolve; }));
        await Promise.resolve();
      });
      // The store announces the answer: the open list is read again and is empty.
      open = [];
      act(() => source.notify.get(source.owners[0])!());
      expect(rows()).toEqual(["d1"]);
      await act(async () => { finish(); await pending; });
      expect(rows()).toEqual([]);
    });

    it("removes at the id and revision shown and returns the revision the store left it at", async () => {
      const w = writer();
      const source = mounted(w);
      const outcome = await act(() => seen.at(-1)!.remove!(shown()));
      expect(outcome).toEqual({ ok: true, revision: 5 });
      expect(w.withdraw).toHaveBeenCalledWith("d1", 4);
      expect(source.refresh).toHaveBeenCalledTimes(1);
    });

    it("reports a conflict and a refusal in words, records nothing as decided, and re-reads", async () => {
      const w = writer({ answer: vi.fn(async () => ({ status: "conflict", decision: {} })) });
      const source = mounted(w);
      const conflict = await act(() => seen.at(-1)!.answer!(shown(), { kind: "option", key: "a" }));
      expect(conflict).toEqual({
        ok: false,
        message: "D-3 changed while you were looking at it. It was read again; nothing was recorded.",
      });
      expect(source.refresh).toHaveBeenCalledTimes(1);
      w.answer.mockRejectedValueOnce(new Error("D-3 is decided; reopen it before answering again"));
      const refused = await act(() => seen.at(-1)!.answer!(shown(), { kind: "option", key: "a" }));
      expect(refused).toEqual({ ok: false, message: "D-3 is decided; reopen it before answering again" });
      expect(source.refresh).toHaveBeenCalledTimes(2);
    });

    it("shows a failed decided read as unknown, and keeps the last list as not current after one", async () => {
      const w = writer({ listDecided: vi.fn(async () => { throw new Error("store busy"); }) });
      mounted(w);
      await waitFor(() => expect(seen.at(-1)?.decided).toEqual({ state: "failed", error: "store busy" }));
      cleanup();
      seen.length = 0;
      const w2 = writer();
      mounted(w2);
      await waitFor(() => expect(seen.at(-1)?.decided.state).toBe("current"));
      w2.listDecided.mockRejectedValueOnce(new Error("store busy"));
      await act(() => seen.at(-1)!.answer!(shown(), { kind: "option", key: "a" }));
      await waitFor(() => expect(seen.at(-1)?.decided.state).toBe("stale"));
      const stale = seen.at(-1)!.decided;
      if (stale.state !== "stale") throw new Error("not stale");
      expect(stale.decisions).toHaveLength(1);
      expect(stale.error).toBe("store busy");
    });

    it("never shows one project's decided rows in another after a write settles late", async () => {
      let release: (value: unknown) => void = () => undefined;
      const rowFor = (id: string, projectId: string) => ({ ...decidedRow, id, project_id: projectId });
      const w = writer({
        answer: vi.fn(() => new Promise((resolve) => { release = resolve; })),
        listDecided: vi.fn(async (scope: { projectId: string | null }) => page([rowFor(`d-${scope.projectId}`, scope.projectId!)])),
      });
      host.writer = w;
      const source = scriptedSource((owner) => ({
        owner, state: "current", openTotal: 1, readAt: 1,
        decisions: [{ ...openRow, project_id: owner.scope.kind === "project" ? owner.scope.projectId : null }],
      }));
      register(source);
      const view = render(<Probe scope={p1} />);
      await waitFor(() => expect(seen.at(-1)?.decided.state).toBe("current"));
      const pending = seen.at(-1)!.answer!(shown(), { kind: "option", key: "a" });
      view.rerender(<Probe scope={p2} />);
      const ids = () => {
        const decided = seen.at(-1)!.decided;
        return decided.state === "current" ? decided.decisions.map((row) => row.id) : decided.state;
      };
      await waitFor(() => expect(ids()).toEqual(["d-p2"]));
      const refreshed = (source.refresh as ReturnType<typeof vi.fn>).mock.calls.length;
      await act(async () => {
        release({ status: "ok", decision: {} });
        await pending;
      });
      await act(async () => { await Promise.resolve(); });
      expect(ids()).toEqual(["d-p2"]);
      const decidedCalls = w.listDecided.mock.calls as unknown as Array<[{ projectId: string | null }]>;
      expect(decidedCalls.filter(([scope]) => scope.projectId === "p1")).toHaveLength(1);
      expect((source.refresh as ReturnType<typeof vi.fn>).mock.calls.length).toBe(refreshed);
    });

    it("re-reads a failed decided list on Retry and offers its own retry", async () => {
      const w = writer({ listDecided: vi.fn(async () => { throw new Error("store busy"); }) });
      host.writer = w;
      let failing = true;
      const source = scriptedSource((owner) =>
        failing ? { owner, state: "failed", error: "store busy" } : { owner, state: "current", decisions: [openRow], openTotal: 1, readAt: 2 },
      );
      register(source);
      render(<Probe scope={p1} />);
      await waitFor(() => expect(seen.at(-1)?.decided.state).toBe("failed"));
      expect(seen.at(-1)?.retryDecided).not.toBeNull();
      w.listDecided.mockImplementation(async () => page([decidedRow]));
      failing = false;
      act(() => seen.at(-1)!.retry!());
      await waitFor(() => expect(seen.at(-1)?.decided.state).toBe("current"));
      expect(seen.at(-1)?.retryDecided).toBeNull();
    });

    it("reads and shows no decided list while the Action Board source is faulted or gone", async () => {
      const w = writer();
      host.writer = w;
      const source = scriptedSource(() => { throw new Error("provider exploded"); });
      register(source);
      render(<Probe scope={p1} />);
      await act(async () => { await Promise.resolve(); });
      expect(seen.at(-1)?.view).toEqual({ state: "unavailable" });
      expect(seen.at(-1)?.decided).toEqual({ state: "unavailable" });
      expect(seen.at(-1)?.answer).toBeNull();
      expect(w.listDecided).not.toHaveBeenCalled();
    });

    it("refuses a decided page holding another project's row or an open row as unknown, never a shorter list", async () => {
      const w = writer({ listDecided: vi.fn(async () => page([decidedRow, { ...decidedRow, id: "dx", project_id: "p2" }])) });
      mounted(w);
      await waitFor(() => expect(seen.at(-1)?.decided.state).toBe("failed"));
    });
  });
});
