// @vitest-environment jsdom
// The dashboard host hook over the Action Board's decisions source (C35
// "Decisions source"), against a scripted source. The host builds a frozen
// owner per capture (registry contribution, runtime-bound reader, scope);
// it checks currency from host state before subscribing, on every
// notification and before Retry; it admits only the current owner's
// snapshot; and a provider fault is contained as `unavailable` with exactly
// one host-owned report per owner.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectDecisionsOwner, ProjectDecisionsScope, ProjectDecisionsSource } from "@/ports";

const host = vi.hoisted(() => ({
  integrations: [] as Array<{ extension: { id: string }; integration: Record<string, unknown> }>,
  revision: 0,
  listeners: new Set<() => void>(),
  reader: null as unknown,
  report: vi.fn(),
}));

vi.mock("@/ui/extensions/host", () => ({
  listRegisteredProjectIntegrations: () => host.integrations,
  registeredExtensionsRevision: () => host.revision,
  subscribeRegisteredExtensions: (listener: () => void) => {
    host.listeners.add(listener);
    return () => host.listeners.delete(listener);
  },
  useOpenDecisionsReader: () => host.reader,
  surfaceUserActionError: host.report,
}));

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
});
