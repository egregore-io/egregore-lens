// @vitest-environment jsdom
//
// T-969 / T-910 story 2: a chat tab bound to a session OWNS it. Its project
// picker and context ring show only what THIS visit of THIS session proves.
// (Before T-910 these ran against FloatingChatWindow, which tabs replaced.)
// The transport speaks the real wire: projects.set_session_project answers
// `true` and emits projects_changed; the session list carries project_id.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionMeta } from "@/ports";

type Handler = (payload: unknown) => void;
type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(error: Error): void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const wire = vi.hoisted(() => ({
  /** session id -> a held PACT read for that session's transcript. */
  pactGates: new Map<string, Promise<unknown>>(),
  /** key ("<id>" latest, "<id>:before" earlier page) -> the PACT window served. */
  pactPages: new Map<string, unknown>(),
  /** Every live AG-UI reader the panes opened, with its sink. */
  aguiReaders: [] as Array<{ sessionId: string; sink: Record<string, (...args: never[]) => unknown> }>,
  /** session id -> stored meta fields (the backend's truth). */
  disk: new Map<string, { project_id: string | null; last_input_tokens?: number }>(),
  handlers: new Map<string, Set<Handler>>(),
  /** When set, the next sessions.list answers from this gate. */
  listGates: [] as Array<{ promise: Promise<unknown>; resolve(value: unknown): void }>,
  /** When set, the next set_session_project waits on this gate. */
  writeGates: [] as Array<{ promise: Promise<unknown>; resolve(value: unknown): void; reject(e: Error): void }>,
}));

function sessionRows(): SessionMeta[] {
  return [...wire.disk.entries()].map(
    ([id, fields]) => ({ id, title: id, is_running: false, ...fields }) as unknown as SessionMeta,
  );
}

function emit(event: string, payload: unknown) {
  for (const handler of wire.handlers.get(event) ?? []) handler(payload);
}

const runtime = vi.hoisted(() => ({
  projects: {
    get: vi.fn(async () => ({ sessions: [] })),
    list: vi.fn(async () => ({
      projects: [
        { id: "proj-egregore", name: "Egregore" },
        { id: "proj-lens", name: "Lens" },
      ],
    })),
    setSessionProject: vi.fn(),
  },
  events: {
    subscribe: vi.fn(async (event: string, handler: Handler) => {
      const set = wire.handlers.get(event) ?? new Set<Handler>();
      set.add(handler);
      wire.handlers.set(event, set);
      return () => set.delete(handler);
    }),
  },
  chat: {
    sendMessage: vi.fn(async () => ({ task_id: "task-1" })),
    stopSend: vi.fn(async () => ({ stopped: true })),
    respondControl: vi.fn(async () => ({ success: true })),
  },
  sessions: {
    list: vi.fn(),
    getPactStream: vi.fn(async (sessionId: string, opts?: { anchor_row_id?: string | null; anchor_seq?: number | null }) => {
      // An earlier-page read carries an anchor; it is keyed "<id>:before".
      const key = opts?.anchor_row_id || opts?.anchor_seq ? `${sessionId}:before` : sessionId;
      const held = wire.pactGates.get(key);
      if (held) return held;
      const page = wire.pactPages.get(key);
      if (page) return page;
      return {
      schema: "pact.stream.v1",
      session_id: sessionId,
      branch_id: null,
      surface: "chat",
      direction: "before",
      anchor: {},
      cursors: {},
      rows: [],
      has_before: false,
      has_after: false,
      };
    }),
  },
  providers: { list: vi.fn(async () => ({ groups: [] })) },
}));

// The runtime the panes see; a test may replace it (same session ids, new
// runtime object) to model a runtime swap.
const runtimeHolder = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@/runtime", () => ({
  useLensRuntime: () => runtimeHolder.current,
  useLensRuntimeOptional: () => runtimeHolder.current,
}));
vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({
    listProviders: vi.fn().mockResolvedValue({ groups: [] }),
    getSubscriptionUsage: vi.fn().mockResolvedValue({ available: false, buckets: [] }),
  }),
}));
vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => ({
    sessionId: "sess-main",
    activeSessionMeta: null,
    inFlight: false,
    overseerStatus: null,
    pendingMessages: [],
    removeQueuedMessage: vi.fn(),
    sendQueuedMessages: vi.fn(),
    snapshot: null,
    stop: vi.fn(),
    toolCalls: [],
  }),
}));
vi.mock("@/stores/session/sessions/runtime/aguiChannelReader", () => ({
  subscribeAguiChannelReader: vi.fn(
    async (input: { sessionId: string; sink: Record<string, (...args: never[]) => unknown> }) => {
      wire.aguiReaders.push({ sessionId: input.sessionId, sink: input.sink });
      return () => {};
    },
  ),
}));
vi.mock("@/stores/controlRequests/controlRequests", () => ({
  useControlRequests: () => [],
  respondToControlRequest: vi.fn(),
}));
const surfaceUserActionError = vi.hoisted(() => vi.fn());
vi.mock("@/stores/userActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/userActions")>()),
  surfaceUserActionError: (...args: unknown[]) => surfaceUserActionError(...args),
}));
vi.mock("@/stores/workbench/layout/layoutStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/workbench/layout/layoutStore")>()),
  useLayoutPortOptional: () => ({ openSurface: vi.fn() }),
}));
vi.mock("@/stores/workbench/windows", () => ({
  useWindowPort: () => ({ openSurface: vi.fn() }),
}));
vi.mock("./conciergeWikiLinks", () => ({
  useConciergeWikiMarkdown: () => ({
    assistantMarkdownComponents: undefined,
    assistantMarkdownTransform: undefined,
  }),
}));
vi.mock("./lens-copilot", () => ({
  LensChatHistory: () => <div data-testid="mock-history" />,
}));

import { ChatSurface } from "./ChatSurface";
import { resetComposerDraftsForTests } from "./composer/ComposerDraft";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import { renderHook } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { useNativeSessionOwnership } from "@/stores/session/chatPanes/nativeSessionOwnership";
import type { ChatContract } from "@/ui/workbench/contracts";
import { useEgregoreSessionChatPane } from "@/stores/session/chatPanes/useEgregoreSessionChatPane";

/** A chat tab bound to `sessionId` (the scaffold "chat" surface, as a tab). */
function ChatTab({ sessionId, paneId = "chat-tab" }: { sessionId: string; paneId?: string }) {
  const pane: WorkbenchPane = {
    id: paneId,
    slot: "main" as WorkbenchPane["slot"],
    chrome: {} as WorkbenchPane["chrome"],
    kind: "chat" as WorkbenchPane["kind"],
    title: `Session ${sessionId}`,
    active: true,
    sessionId,
    chatBinding: { resolverId: "egregore.session", target: { sessionId } },
  };
  return (
    <div data-chat-tab-session={sessionId}>
      <ChatSurface pane={pane} paneId={paneId} />
    </div>
  );
}


beforeEach(() => {
  runtimeHolder.current = runtime;
  wire.disk.clear();
  wire.pactGates.clear();
  wire.pactPages.clear();
  wire.aguiReaders.length = 0;
  wire.handlers.clear();
  wire.listGates.length = 0;
  wire.writeGates.length = 0;
  surfaceUserActionError.mockReset();
  runtime.sessions.list.mockReset();
  runtime.sessions.getPactStream.mockClear();
  runtime.projects.setSessionProject.mockReset();
  runtime.sessions.list.mockImplementation(async () => {
    const gate = wire.listGates.shift();
    if (gate) return gate.promise;
    return { sessions: sessionRows(), current_session_id: null };
  });
  // The real backend: write, emit projects_changed, answer `true`.
  runtime.projects.setSessionProject.mockImplementation(
    async (sessionId: string, options: { project_id?: string | null }) => {
      const gate = wire.writeGates.shift();
      if (gate) await gate.promise;
      const row = wire.disk.get(sessionId) ?? { project_id: null };
      wire.disk.set(sessionId, { ...row, project_id: options.project_id ?? null });
      emit("projects_changed", {
        session_id: sessionId,
        project_id: options.project_id ?? null,
        session_project_set: true,
      });
      return true;
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const picker = () => screen.getByTestId("composer-project-picker");

/** The visit's own session read has landed: the picker is no longer unconfirmed. */
async function settled() {
  await waitFor(() => expect(runtime.sessions.list).toHaveBeenCalled());
  await waitFor(() => expect(picker().textContent).not.toContain("unconfirmed"));
}

async function choose(name: string) {
  fireEvent.pointerDown(picker(), { button: 0, ctrlKey: false });
  fireEvent.click(await screen.findByRole("menuitem", { name }));
}

function gate<T>(list: Array<Deferred<T>>) {
  const d = deferred<T>();
  list.push(d);
  return d;
}

describe("a bound chat tab owns its project (real wire: `true` + projects_changed)", () => {
  it("assigns and then clears its project, shown once the session list confirms it", async () => {
    wire.disk.set("sess-a", { project_id: null });
    render(<ChatTab sessionId="sess-a" />);
    await settled();
    await waitFor(() => expect(picker().textContent).toContain("No project"));

    await choose("Lens");
    await waitFor(() => expect(picker().textContent).toContain("Lens"));
    expect(runtime.projects.setSessionProject).toHaveBeenLastCalledWith("sess-a", {
      project_id: "proj-lens",
    });

    await choose("No project");
    await waitFor(() => expect(picker().textContent).toContain("No project"));
    expect(runtime.projects.setSessionProject).toHaveBeenLastCalledWith("sess-a", {
      project_id: null,
    });
    expect(wire.disk.get("sess-a")?.project_id).toBeNull();
    expect(surfaceUserActionError).not.toHaveBeenCalled();
  });

  it("follows a projects_changed event for its own session, and ignores another session's", async () => {
    wire.disk.set("sess-a", { project_id: null });
    wire.disk.set("sess-other", { project_id: null });
    render(<ChatTab sessionId="sess-a" />);
    await settled();

    wire.disk.set("sess-other", { project_id: "proj-lens" });
    await act(async () => emit("projects_changed", { session_id: "sess-other" }));
    await waitFor(() => expect(picker().textContent).toContain("No project"));

    wire.disk.set("sess-a", { project_id: "proj-egregore" });
    await act(async () => emit("projects_changed", { session_id: "sess-a" }));
    await waitFor(() => expect(picker().textContent).toContain("Egregore"));
  });

  it("drops A's write completion after the window moved to B: B's picker, rows and errors stay B's", async () => {
    wire.disk.set("sess-a", { project_id: null });
    wire.disk.set("sess-b", { project_id: null });
    const view = render(<ChatTab sessionId="sess-a" />);
    await settled();
    const write = gate(wire.writeGates as Array<Deferred<unknown>>);
    await choose("Lens");

    view.rerender(<ChatTab sessionId="sess-b" />);
    await waitFor(() => expect(document.querySelector('[data-chat-tab-session="sess-b"]')).not.toBeNull());
    const transcriptReads = runtime.sessions.getPactStream.mock.calls.length;

    await act(async () => write.resolve(undefined));
    await waitFor(() => expect(picker().textContent).toContain("No project"));
    expect(runtime.sessions.getPactStream.mock.calls.length).toBe(transcriptReads);
    expect(surfaceUserActionError).not.toHaveBeenCalled();
  });

  it("does not surface A's refusal in B", async () => {
    wire.disk.set("sess-a", { project_id: null });
    wire.disk.set("sess-b", { project_id: null });
    const view = render(<ChatTab sessionId="sess-a" />);
    await settled();
    const write = gate(wire.writeGates as Array<Deferred<unknown>>);
    await choose("Lens");
    view.rerender(<ChatTab sessionId="sess-b" />);
    await waitFor(() => expect(document.querySelector('[data-chat-tab-session="sess-b"]')).not.toBeNull());
    await act(async () => write.reject(new Error("project write refused")));
    expect(surfaceUserActionError).not.toHaveBeenCalled();
    await waitFor(() => expect(picker().textContent).toContain("No project"));
  });

  it("A→B→A: the first visit's completion is not accepted by the third; A's own event then is", async () => {
    wire.disk.set("sess-a", { project_id: null });
    wire.disk.set("sess-b", { project_id: null });
    const view = render(<ChatTab sessionId="sess-a" />);
    await settled();
    const write = gate(wire.writeGates as Array<Deferred<unknown>>);
    await choose("Lens");
    view.rerender(<ChatTab sessionId="sess-b" />);
    await waitFor(() => expect(document.querySelector('[data-chat-tab-session="sess-b"]')).not.toBeNull());
    view.rerender(<ChatTab sessionId="sess-a" />);
    await waitFor(() => expect(document.querySelector('[data-chat-tab-session="sess-a"]')).not.toBeNull());

    const listReads = runtime.sessions.list.mock.calls.length;
    // Hold back the write's own projects_changed so only the completion path
    // is under test.
    const handlers = wire.handlers.get("projects_changed");
    wire.handlers.delete("projects_changed");
    await act(async () => write.resolve(undefined));
    if (handlers) wire.handlers.set("projects_changed", handlers);
    // The first visit's completion reads and publishes nothing.
    expect(runtime.sessions.list.mock.calls.length).toBe(listReads);
    await waitFor(() => expect(picker().textContent).toContain("No project"));

    // This visit learns the truth from its own session's change event.
    await act(async () => emit("projects_changed", { session_id: "sess-a" }));
    await waitFor(() => expect(picker().textContent).toContain("Lens"));
  });

  it("an older read never replaces a newer verified project", async () => {
    wire.disk.set("sess-a", { project_id: null });
    render(<ChatTab sessionId="sess-a" />);
    await settled();
    // Silence the write's own events: this checks the write read-backs alone.
    wire.handlers.delete("projects_changed");

    // First choice: its read-back is held, then answers with the OLD state.
    const firstRead = gate(wire.listGates as Array<Deferred<unknown>>);
    await choose("Lens");
    await waitFor(() => expect(runtime.projects.setSessionProject).toHaveBeenCalledTimes(1));
    const staleSnapshot = { sessions: sessionRows(), current_session_id: null };

    // Second choice: its read-back answers at once with the newer state.
    await choose("Egregore");
    await waitFor(() => expect(picker().textContent).toContain("Egregore"));

    await act(async () => firstRead.resolve(staleSnapshot));
    expect(picker().textContent).toContain("Egregore");
    expect(wire.disk.get("sess-a")?.project_id).toBe("proj-egregore");
  });
});

describe("a bound chat tab's meta is fenced to the visit at render", () => {
  it("B shows nothing of A's project or tokens, even with the usage popover open, then shows B's own", async () => {
    wire.disk.set("sess-a", { project_id: "proj-lens", last_input_tokens: 4321 });
    const view = render(<ChatTab sessionId="sess-a" />);
    await waitFor(() => expect(picker().textContent).toContain("Lens"));
    fireEvent.click(screen.getByRole("button", { name: "Context remaining · Not reported" }));
    await waitFor(() =>
      expect(screen.getByTestId("composer-context-summary").textContent).toContain("4,321"),
    );

    // B is unresolved: its session list answer is held.
    const bList = gate(wire.listGates as Array<Deferred<unknown>>);
    view.rerender(<ChatTab sessionId="sess-b" />);
    // Once the switch has rendered, B shows nothing of A, with the usage
    // popover open on B's ring. (That no single render leaks A's meta is
    // proved render by render in the next test.)
    expect(screen.queryByText(/4,321/)).toBeNull();
    expect(picker().textContent).toContain("Project unconfirmed");
    if (!screen.queryByRole("dialog", { name: "Usage limits and context" })) {
      fireEvent.click(screen.getByRole("button", { name: "Context remaining · Not reported" }));
    }
    expect(screen.getByRole("dialog", { name: "Usage limits and context" })).toBeTruthy();
    expect(screen.queryByTestId("composer-context-summary")).toBeNull();
    expect(screen.queryByText(/4,321/)).toBeNull();

    await act(async () =>
      bList.resolve({
        sessions: [
          { id: "sess-b", title: "sess-b", is_running: false, project_id: "proj-egregore", last_input_tokens: 99 },
        ],
        current_session_id: null,
      }),
    );
    await waitFor(() => expect(picker().textContent).toContain("Egregore"));
    const ring = screen.getByRole("button", { name: "Context remaining · Not reported" });
    if (!screen.queryByTestId("composer-context-summary")) fireEvent.click(ring);
    await waitFor(() =>
      expect(screen.getByTestId("composer-context-summary").textContent).toContain("99 input tokens"),
    );
    expect(screen.queryByText(/4,321/)).toBeNull();
  });

  // Every render counts, not just the settled one: a frame that shows A's
  // project or tokens under B's binding is a leak even if an effect clears it.
  it("no render for B's binding carries A's project, tokens or lifecycle meta", async () => {
    wire.disk.set("sess-a", { project_id: "proj-lens", last_input_tokens: 4321 });
    const bList = deferred<unknown>();
    const renders: ChatContract[] = [];
    const binding = (sessionId: string) => ({
      resolverId: "egregore.session",
      target: { sessionId },
    });
    const view = renderHook(
      ({ sessionId }: { sessionId: string }) => {
        const contract = useEgregoreSessionChatPane({
          binding: binding(sessionId),
          paneId: "chat-tab",
          title: sessionId,
        });
        renders.push(contract);
        return contract;
      },
      { initialProps: { sessionId: "sess-a" } },
    );
    await waitFor(() =>
      expect(view.result.current.core.composer.projectScope?.current?.id).toBe("proj-lens"),
    );
    expect(view.result.current.addOns.telemetry?.context.summary).toContain("4,321");

    wire.listGates.push(bList as never);
    renders.length = 0;
    view.rerender({ sessionId: "sess-b" });
    const forB = renders.filter((contract) => contract.core.identity.sessionId === "sess-b");
    expect(forB.length).toBeGreaterThan(0);
    for (const contract of forB) {
      expect(contract.core.composer.projectScope?.current ?? null).toBeNull();
      expect(contract.addOns.telemetry?.context.summary).toBeUndefined();
      expect(contract.core.lifecycle.activeSessionMeta).toBeNull();
    }

    await act(async () =>
      bList.resolve({
        sessions: [
          { id: "sess-b", title: "sess-b", is_running: false, project_id: "proj-egregore", last_input_tokens: 99 },
        ],
        current_session_id: null,
      }),
    );
    await waitFor(() =>
      expect(view.result.current.core.composer.projectScope?.current?.id).toBe("proj-egregore"),
    );
    expect(view.result.current.addOns.telemetry?.context.summary).toContain("99 input tokens");
    view.unmount();
  });

  it("a runtime replaced under the same session id carries none of the old runtime's meta into any render", async () => {
    wire.disk.set("sess-a", { project_id: "proj-lens", last_input_tokens: 4321 });
    const renders: Array<{ runtime: unknown; contract: ChatContract }> = [];
    const view = renderHook(() => {
      const contract = useEgregoreSessionChatPane({
        binding: { resolverId: "egregore.session", target: { sessionId: "sess-a" } },
        paneId: "chat-tab",
        title: "sess-a",
      });
      renders.push({ runtime: runtimeHolder.current, contract });
      return contract;
    });
    await waitFor(() =>
      expect(view.result.current.core.composer.projectScope?.current?.id).toBe("proj-lens"),
    );
    expect(view.result.current.addOns.telemetry?.context.summary).toContain("4,321");

    // Runtime B: same session id, its roster read held (never answers here).
    const held = deferred<unknown>();
    const runtimeB = {
      ...runtime,
      sessions: { ...runtime.sessions, list: vi.fn(() => held.promise) },
    };
    runtimeHolder.current = runtimeB;
    renders.length = 0;
    view.rerender();
    await act(async () => {});
    const underB = renders.filter((entry) => entry.runtime === runtimeB);
    expect(underB.length).toBeGreaterThan(0);
    for (const { contract } of underB) {
      expect(contract.core.composer.projectScope?.current ?? null).toBeNull();
      expect(contract.addOns.telemetry?.context.summary).toBeUndefined();
      expect(contract.core.lifecycle.activeSessionMeta).toBeNull();
    }
    view.unmount();
  });
});

describe("a bound chat tab's project choices are serialized by intent and fenced by visit", () => {
  it("a rapid assign→clear made while the assignment is pending is not dropped", async () => {
    wire.disk.set("sess-a", { project_id: null });
    render(<ChatTab sessionId="sess-a" />);
    await settled();
    const lensWrite = gate(wire.writeGates as Array<Deferred<unknown>>);
    await choose("Lens");
    // The assignment is still pending: the picker still shows "No project".
    await waitFor(() => expect(picker().textContent).toContain("No project"));
    await choose("No project");

    await act(async () => lensWrite.resolve(undefined));
    await waitFor(() => expect(runtime.projects.setSessionProject).toHaveBeenCalledTimes(2));
    expect(runtime.projects.setSessionProject).toHaveBeenLastCalledWith("sess-a", {
      project_id: null,
    });
    await waitFor(() => expect(wire.disk.get("sess-a")?.project_id).toBeNull());
    await waitFor(() => expect(picker().textContent).toContain("No project"));
  });

  it("a queued choice not yet sent is never sent after the window moves to another session", async () => {
    wire.disk.set("sess-a", { project_id: null });
    wire.disk.set("sess-b", { project_id: null });
    const view = render(<ChatTab sessionId="sess-a" />);
    await settled();
    const lensWrite = gate(wire.writeGates as Array<Deferred<unknown>>);
    await choose("Lens");
    await choose("Egregore"); // queued behind the pending Lens write
    expect(runtime.projects.setSessionProject).toHaveBeenCalledTimes(1);

    view.rerender(<ChatTab sessionId="sess-b" />);
    await waitFor(() => expect(document.querySelector('[data-chat-tab-session="sess-b"]')).not.toBeNull());
    // The dispatched Lens write may finish against its own session.
    await act(async () => lensWrite.resolve(undefined));
    await act(async () => {});
    expect(runtime.projects.setSessionProject).toHaveBeenCalledTimes(1);
    expect(wire.disk.get("sess-a")?.project_id).toBe("proj-lens");
    expect(wire.disk.get("sess-b")?.project_id).toBeNull();
  });

  it("a queued choice not yet sent is never sent after the runtime is replaced", async () => {
    wire.disk.set("sess-a", { project_id: null });
    const view = render(<ChatTab sessionId="sess-a" />);
    await settled();
    const lensWrite = gate(wire.writeGates as Array<Deferred<unknown>>);
    await choose("Lens");
    await choose("Egregore");
    runtimeHolder.current = { ...runtime };
    view.rerender(<ChatTab sessionId="sess-a" />);
    await act(async () => lensWrite.resolve(undefined));
    await act(async () => {});
    expect(runtime.projects.setSessionProject).toHaveBeenCalledTimes(1);
    expect(wire.disk.get("sess-a")?.project_id).toBe("proj-lens");
  });

  it("A's failing read-back is not reported in B", async () => {
    wire.disk.set("sess-a", { project_id: null });
    wire.disk.set("sess-b", { project_id: null });
    const view = render(<ChatTab sessionId="sess-a" />);
    await settled();
    // Only the write's own read-back may take the held list answer.
    wire.handlers.delete("projects_changed");
    const readBack = gate(wire.listGates as Array<Deferred<unknown>>);
    await choose("Lens");
    await waitFor(() => expect(runtime.projects.setSessionProject).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(wire.listGates).toHaveLength(0));

    view.rerender(<ChatTab sessionId="sess-b" />);
    await waitFor(() => expect(document.querySelector('[data-chat-tab-session="sess-b"]')).not.toBeNull());
    await act(async () => readBack.reject(new Error("session list unavailable")));
    await act(async () => {});
    expect(surfaceUserActionError).not.toHaveBeenCalled();
    await waitFor(() => expect(picker().textContent).toContain("No project"));
  });

  it("a failing read-back in a live visit reports an unconfirmed assignment, not a failed one", async () => {
    wire.disk.set("sess-a", { project_id: null });
    render(<ChatTab sessionId="sess-a" />);
    await settled();
    wire.handlers.delete("projects_changed");
    const readBack = gate(wire.listGates as Array<Deferred<unknown>>);
    await choose("Lens");
    await waitFor(() => expect(wire.listGates).toHaveLength(0));
    await act(async () => readBack.reject(new Error("session list unavailable")));
    await waitFor(() => expect(surfaceUserActionError).toHaveBeenCalledTimes(1));
    expect(surfaceUserActionError.mock.calls[0]![1]).toMatchObject({
      message: "The project was set, but its confirmation could not be read.",
    });
  });

  it("after an acknowledged write whose read-back failed, the project is unconfirmed and Clear is still sent", async () => {
    wire.disk.set("sess-a", { project_id: null });
    render(<ChatTab sessionId="sess-a" />);
    await settled();
    const handlers = wire.handlers.get("projects_changed");
    wire.handlers.delete("projects_changed");
    const readBack = gate(wire.listGates as Array<Deferred<unknown>>);
    await choose("Lens");
    await waitFor(() => expect(wire.listGates).toHaveLength(0));
    await act(async () => readBack.reject(new Error("session list unavailable")));
    await waitFor(() => expect(surfaceUserActionError).toHaveBeenCalledTimes(1));
    // Committed but unread: shown as unconfirmed, never as a known value.
    expect(wire.disk.get("sess-a")?.project_id).toBe("proj-lens");
    await waitFor(() => expect(picker().textContent).toContain("(unconfirmed)"));

    await choose("No project");
    await waitFor(() => expect(runtime.projects.setSessionProject).toHaveBeenCalledTimes(2));
    expect(runtime.projects.setSessionProject).toHaveBeenLastCalledWith("sess-a", { project_id: null });
    await waitFor(() => expect(wire.disk.get("sess-a")?.project_id).toBeNull());
    await waitFor(() => expect(picker().textContent).toBe("No project"));

    // A later projects_changed read resolves it too.
    if (handlers) wire.handlers.set("projects_changed", handlers);
    wire.disk.set("sess-a", { project_id: "proj-egregore" });
    await act(async () => emit("projects_changed", { session_id: "sess-a" }));
    await waitFor(() => expect(picker().textContent).toBe("Egregore"));
  });

  it("a session not yet read is never deduped: choosing No project while unread still sends it", async () => {
    wire.disk.set("sess-a", { project_id: null });
    wire.disk.set("sess-b", { project_id: "proj-lens" });
    const view = render(<ChatTab sessionId="sess-a" />);
    await settled();
    // B's own read is held: its project is unknown, not "No project".
    const bList = gate(wire.listGates as Array<Deferred<unknown>>);
    view.rerender(<ChatTab sessionId="sess-b" />);
    await waitFor(() => expect(document.querySelector('[data-chat-tab-session="sess-b"]')).not.toBeNull());
    expect(picker().textContent).toContain("Project unconfirmed");

    await choose("No project");
    await waitFor(() =>
      expect(runtime.projects.setSessionProject).toHaveBeenCalledWith("sess-b", { project_id: null }),
    );
    await waitFor(() => expect(wire.disk.get("sess-b")?.project_id).toBeNull());
    bList.resolve({ sessions: sessionRows(), current_session_id: null });
  });

  it("a draft's rapid choice while the previous one is still being applied is not dropped", async () => {
    const applying: Array<Deferred<void>> = [];
    const newChat = vi.fn(() => {
      const d = deferred<void>();
      applying.push(d);
      return d.promise;
    });
    const view = renderHook(() =>
      useNativeSessionOwnership({ sessionId: null, projectId: null, newChat }),
    );
    let first!: Promise<void>;
    await act(async () => {
      first = Promise.resolve(view.result.current.projectScope!.select({ id: "proj-lens", name: "Lens" }));
    });
    let second!: Promise<void>;
    await act(async () => {
      second = Promise.resolve(view.result.current.projectScope!.select(null));
    });
    expect(newChat).toHaveBeenCalledTimes(2);
    expect(newChat).toHaveBeenLastCalledWith({ projectId: null });
    await act(async () => {
      for (const d of applying) d.resolve();
      await Promise.all([first, second]);
    });
    expect(view.result.current.projectScope!.current).toBeNull();
  });
});

describe("an old runtime's roster callback during the handoff to a new runtime", () => {
  it("is refused: no B render takes A's running signal and no A read starts", async () => {
    wire.disk.set("sess-a", { project_id: "proj-lens", last_input_tokens: 4321 });
    // Runtime A keeps its own sessions_changed subscribers.
    const aHandlers = new Set<Handler>();
    const runtimeA = {
      ...runtime,
      events: {
        subscribe: vi.fn(async (event: string, handler: Handler) => {
          if (event !== "sessions_changed") return () => {};
          aHandlers.add(handler);
          return () => aHandlers.delete(handler);
        }),
      },
      sessions: { ...runtime.sessions, list: vi.fn(async () => ({ sessions: sessionRows(), current_session_id: null })) },
    };
    const heldB = deferred<unknown>();
    const runtimeB = {
      ...runtime,
      events: { subscribe: vi.fn(async () => () => {}) },
      sessions: { ...runtime.sessions, list: vi.fn(() => heldB.promise) },
    };
    runtimeHolder.current = runtimeA;
    const renders: Array<{ runtime: unknown; contract: ChatContract }> = [];
    let fired = false;
    const view = renderHook(
      ({ fireOld }: { fireOld: boolean }) => {
        const contract = useEgregoreSessionChatPane({
          binding: { resolverId: "egregore.session", target: { sessionId: "sess-a" } },
          paneId: "chat-tab",
          title: "sess-a",
        });
        renders.push({ runtime: runtimeHolder.current, contract });
        // Runs after B commits, before the old subscription is retired.
        useLayoutEffect(() => {
          if (!fireOld || fired) return;
          fired = true;
          for (const handler of [...aHandlers]) handler({ id: "sess-a", running: true });
        });
        return contract;
      },
      { initialProps: { fireOld: false } },
    );
    await waitFor(() => expect(aHandlers.size).toBeGreaterThan(0));
    await waitFor(() =>
      expect(view.result.current.core.composer.projectScope?.current?.id).toBe("proj-lens"),
    );
    const aReadsBefore = runtimeA.sessions.list.mock.calls.length;

    runtimeHolder.current = runtimeB;
    renders.length = 0;
    view.rerender({ fireOld: true });
    await act(async () => {});
    expect(fired).toBe(true);
    const underB = renders.filter((entry) => entry.runtime === runtimeB);
    expect(underB.length).toBeGreaterThan(0);
    for (const { contract } of underB) {
      expect(contract.core.lifecycle.inFlight).toBe(false);
      expect(contract.core.lifecycle.activeSessionMeta).toBeNull();
    }
    expect(runtimeA.sessions.list.mock.calls.length).toBe(aReadsBefore);
    view.unmount();
  });

  it("an old live reader firing during the handoff writes no running state or rows into the new visit", async () => {
    wire.disk.set("sess-live-a", { project_id: null });
    wire.disk.set("sess-live-b", { project_id: null });
    const renders: Array<{ sessionId: string; contract: ChatContract }> = [];
    let fired = false;
    const view = renderHook(
      ({ sessionId, fireOld }: { sessionId: string; fireOld: boolean }) => {
        const contract = useEgregoreSessionChatPane({
          binding: { resolverId: "egregore.session", target: { sessionId } },
          paneId: "chat-tab",
          title: sessionId,
        });
        renders.push({ sessionId, contract });
        // After B commits, before A's reader is retired: A's reader fires.
        useLayoutEffect(() => {
          if (!fireOld || fired) return;
          fired = true;
          for (const reader of wire.aguiReaders.filter((r) => r.sessionId === "sess-live-a")) {
            (reader.sink.onRunStart as (runId: string) => void)("run-old");
            (reader.sink.onTextDelta as (id: string, channel: string, delta: string) => void)(
              "msg-old",
              "text",
              "live text only in A",
            );
          }
        });
        return contract;
      },
      { initialProps: { sessionId: "sess-live-a", fireOld: false } },
    );
    await waitFor(() =>
      expect(wire.aguiReaders.some((r) => r.sessionId === "sess-live-a")).toBe(true),
    );
    renders.length = 0;
    view.rerender({ sessionId: "sess-live-b", fireOld: true });
    await act(async () => {});
    expect(fired).toBe(true);
    const underB = renders.filter((entry) => entry.sessionId === "sess-live-b");
    expect(underB.length).toBeGreaterThan(0);
    for (const { contract } of underB) {
      expect(contract.core.lifecycle.inFlight).toBe(false);
      expect(JSON.stringify(contract.core.transcript.messages)).not.toContain("live text only in A");
    }
    view.unmount();
  });

  it("a late transcript refresh for A settling after the switch publishes no error into B", async () => {
    wire.disk.set("sess-tx-a", { project_id: null });
    wire.disk.set("sess-tx-b", { project_id: null });
    const aRead = deferred<unknown>();
    wire.pactGates.set("sess-tx-a", aRead.promise);
    const renders: Array<{ sessionId: string; contract: ChatContract }> = [];
    const view = renderHook(
      ({ sessionId }: { sessionId: string }) => {
        const contract = useEgregoreSessionChatPane({
          binding: { resolverId: "egregore.session", target: { sessionId } },
          paneId: "chat-tab",
          title: sessionId,
        });
        renders.push({ sessionId, contract });
        return contract;
      },
      { initialProps: { sessionId: "sess-tx-a" } },
    );
    await waitFor(() =>
      expect(runtime.sessions.getPactStream).toHaveBeenCalledWith("sess-tx-a", expect.anything()),
    );
    view.rerender({ sessionId: "sess-tx-b" });
    await waitFor(() =>
      expect(runtime.sessions.getPactStream).toHaveBeenCalledWith("sess-tx-b", expect.anything()),
    );
    await act(async () => {});
    renders.length = 0;
    await act(async () => aRead.reject(new Error("A's transcript read failed")));
    await act(async () => {});
    expect(view.result.current.core.lifecycle.bootError).toBeNull();
    for (const { contract } of renders.filter((entry) => entry.sessionId === "sess-tx-b")) {
      expect(contract.core.lifecycle.bootError).toBeNull();
    }
    view.unmount();
  });

  it("a late transcript refresh for A settling after the switch publishes no rows into B", async () => {
    wire.disk.set("sess-rows-a", { project_id: null });
    wire.disk.set("sess-rows-b", { project_id: null });
    const aRead = deferred<unknown>();
    wire.pactGates.set("sess-rows-a", aRead.promise);
    const view = renderHook(
      ({ sessionId }: { sessionId: string }) =>
        useEgregoreSessionChatPane({
          binding: { resolverId: "egregore.session", target: { sessionId } },
          paneId: "chat-tab",
          title: sessionId,
        }),
      { initialProps: { sessionId: "sess-rows-a" } },
    );
    await waitFor(() =>
      expect(runtime.sessions.getPactStream).toHaveBeenCalledWith("sess-rows-a", expect.anything()),
    );
    view.rerender({ sessionId: "sess-rows-b" });
    await waitFor(() =>
      expect(runtime.sessions.getPactStream).toHaveBeenCalledWith("sess-rows-b", expect.anything()),
    );
    await act(async () => {});
    await act(async () =>
      aRead.resolve({
        schema: "pact.stream.v1",
        session_id: "sess-rows-a",
        branch_id: null,
        surface: "chat",
        direction: "before",
        anchor: {},
        cursors: {},
        rows: [
          {
            row_id: "a-row-1",
            kind: "message",
            seq: 1,
            created_at_ms: 1,
            payload: {
              message: { id: "a-msg-1", role: "assistant", content: "only in A", timestamp: 1 },
            },
          },
        ],
        has_before: false,
        has_after: false,
      }),
    );
    await act(async () => {});
    expect(JSON.stringify(view.result.current.core.transcript.messages)).not.toContain("only in A");
    view.unmount();
  });
});

describe("after an acknowledged write whose read-back failed (project unconfirmed)", () => {
  async function commitLensUnread() {
    wire.disk.set("sess-a", { project_id: null });
    render(<ChatTab sessionId="sess-a" />);
    await settled();
    wire.handlers.delete("projects_changed");
    const readBack = gate(wire.listGates as Array<Deferred<unknown>>);
    await choose("Lens");
    await waitFor(() => expect(wire.listGates).toHaveLength(0));
    await act(async () => readBack.reject(new Error("session list unavailable")));
    await waitFor(() => expect(surfaceUserActionError).toHaveBeenCalledTimes(1));
    expect(wire.disk.get("sess-a")?.project_id).toBe("proj-lens");
  }

  // Bravo's case: the assignment landed, its confirmation was not read.
  it("Clear is sent after the read-back failed", async () => {
    await commitLensUnread();
    await choose("No project");
    await waitFor(() =>
      expect(runtime.projects.setSessionProject).toHaveBeenLastCalledWith("sess-a", { project_id: null }),
    );
    await waitFor(() => expect(wire.disk.get("sess-a")?.project_id).toBeNull());
  });

  it("choosing the unconfirmed project again is sent, not treated as already set", async () => {
    await commitLensUnread();
    await choose("Lens");
    await waitFor(() => expect(runtime.projects.setSessionProject).toHaveBeenCalledTimes(2));
    expect(runtime.projects.setSessionProject).toHaveBeenLastCalledWith("sess-a", { project_id: "proj-lens" });
  });

  // The shown value is an unconfirmed "no project" while the session really
  // holds Lens: only the confirmed state may suppress a choice, so Clear must
  // still go out.
  it("Clear is sent while the shown value is an unconfirmed no project", async () => {
    wire.disk.set("sess-a", { project_id: "proj-lens" });
    const firstRead = gate(wire.listGates as Array<Deferred<unknown>>);
    render(<ChatTab sessionId="sess-a" />);
    await waitFor(() => expect(picker().textContent).toBe("Project unconfirmed"));
    await choose("No project");
    await waitFor(() =>
      expect(runtime.projects.setSessionProject).toHaveBeenCalledWith("sess-a", { project_id: null }),
    );
    await waitFor(() => expect(wire.disk.get("sess-a")?.project_id).toBeNull());
    firstRead.resolve({ sessions: sessionRows(), current_session_id: null });
  });
});

/** A PACT stream window of message rows (and optional tool rows). */
function pactWindow(
  sessionId: string,
  rows: Array<{ id: string; content?: string; seq: number; tool?: boolean }>,
  hasBefore: boolean,
) {
  const shaped = rows.map((row) =>
    row.tool
      ? {
          row_id: row.id,
          kind: "tool_call",
          seq: row.seq,
          created_at_ms: row.seq,
          payload: {
            tool_call: { id: row.id, name: "read_file", status: "done", params: {}, timestamp: row.seq },
          },
        }
      : {
          row_id: row.id,
          kind: "message",
          seq: row.seq,
          created_at_ms: row.seq,
          payload: {
            message: { id: row.id, role: "assistant", content: row.content ?? row.id, timestamp: row.seq },
          },
        },
  );
  return {
    schema: "pact.stream.v1",
    session_id: sessionId,
    branch_id: null,
    surface: "chat",
    direction: "before",
    anchor: {},
    cursors: hasBefore && shaped[0] ? { before: { row_id: shaped[0].row_id, seq: shaped[0].seq } } : {},
    rows: shaped,
    has_before: hasBefore,
    has_after: false,
  };
}

/** Record every contract the bound pane renders, with the session it showed. */
function recordPane(initialSessionId: string) {
  const renders: Array<{ sessionId: string; contract: ChatContract }> = [];
  const view = renderHook(
    ({ sessionId }: { sessionId: string }) => {
      const contract = useEgregoreSessionChatPane({
        binding: { resolverId: "egregore.session", target: { sessionId } },
        paneId: "chat-tab",
        title: sessionId,
      });
      renders.push({ sessionId, contract });
      return contract;
    },
    { initialProps: { sessionId: initialSessionId } },
  );
  return { view, renders };
}

const text = (contract: ChatContract) => JSON.stringify(contract.core.transcript.messages);

describe("the bound pane's transcript belongs to its visit (pagination and first render)", () => {
  async function aWithOlderPageHeld(prefix: string) {
    wire.disk.set(`${prefix}-a`, { project_id: null });
    wire.disk.set(`${prefix}-b`, { project_id: null });
    wire.pactPages.set(`${prefix}-a`, pactWindow(`${prefix}-a`, [{ id: `${prefix}-a-new`, seq: 10 }], true));
    wire.pactPages.set(`${prefix}-b`, pactWindow(`${prefix}-b`, [{ id: `${prefix}-b-1`, seq: 1 }], false));
    const older = deferred<unknown>();
    wire.pactGates.set(`${prefix}-a:before`, older.promise);
    const pane = recordPane(`${prefix}-a`);
    await waitFor(() => expect(text(pane.view.result.current)).toContain(`${prefix}-a-new`));
    const loadOlder = pane.view.result.current.core.transcript.pagination?.loadBefore;
    expect(loadOlder).toBeTypeOf("function");
    let pending!: Promise<void>;
    await act(async () => {
      pending = Promise.resolve(loadOlder!());
    });
    pane.view.rerender({ sessionId: `${prefix}-b` });
    await waitFor(() => expect(text(pane.view.result.current)).toContain(`${prefix}-b-1`));
    await act(async () => {});
    const bPagination = pane.view.result.current.core.transcript.pagination;
    return { pane, older, pending, bPagination };
  }

  it("A's earlier page settling after the switch shows no A rows and moves no cursor in B", async () => {
    const { pane, older, pending, bPagination } = await aWithOlderPageHeld("pg1");
    pane.renders.length = 0;
    await act(async () => {
      older.resolve(pactWindow("pg1-a", [{ id: "pg1-a-old", seq: 5 }], false));
      await pending;
    });
    await act(async () => {});
    // Every render B made after A settled, and B as it stands now (with the
    // fence, A's reply causes no render at all).
    const forB = [
      ...pane.renders.filter((entry) => entry.sessionId === "pg1-b"),
      { sessionId: "pg1-b", contract: pane.view.result.current },
    ];
    for (const { contract } of forB) {
      expect(text(contract)).not.toContain("pg1-a-old");
      expect(text(contract)).not.toContain("pg1-a-new");
      expect(contract.core.transcript.pagination?.hasBefore).toBe(bPagination?.hasBefore);
      expect(contract.core.lifecycle.bootError).toBeNull();
    }
    expect(text(pane.view.result.current)).toContain("pg1-b-1");
    pane.view.unmount();
  });

  it("A's earlier page failing after the switch shows no A error in B", async () => {
    const { pane, older, pending } = await aWithOlderPageHeld("pg2");
    pane.renders.length = 0;
    await act(async () => {
      older.reject(new Error("A's earlier page failed"));
      await pending.catch(() => {});
    });
    await act(async () => {});
    // Every render B made after A settled, and B as it stands now (with the
    // fence, A's reply causes no render at all).
    const forB = [
      ...pane.renders.filter((entry) => entry.sessionId === "pg2-b"),
      { sessionId: "pg2-b", contract: pane.view.result.current },
    ];
    for (const { contract } of forB) {
      expect(contract.core.lifecycle.bootError).toBeNull();
      expect(text(contract)).not.toContain("pg2-a-");
    }
    expect(pane.view.result.current.core.lifecycle.bootError).toBeNull();
    pane.view.unmount();
  });

  it("the first render after a switch carries none of A's rows or tool calls", async () => {
    wire.disk.set("fr-a", { project_id: null });
    wire.disk.set("fr-b", { project_id: null });
    wire.pactPages.set(
      "fr-a",
      pactWindow("fr-a", [{ id: "fr-a-msg", seq: 1 }, { id: "fr-a-tool", seq: 2, tool: true }], false),
    );
    // B's own transcript read is held: B has nothing to show yet.
    wire.pactGates.set("fr-b", deferred<unknown>().promise);
    const pane = recordPane("fr-a");
    await waitFor(() => expect(text(pane.view.result.current)).toContain("fr-a-msg"));
    await waitFor(() => expect(pane.view.result.current.core.transcript.toolCalls.length).toBeGreaterThan(0));
    pane.renders.length = 0;
    pane.view.rerender({ sessionId: "fr-b" });
    const forB = pane.renders.filter((entry) => entry.sessionId === "fr-b");
    expect(forB.length).toBeGreaterThan(0);
    for (const { contract } of forB) {
      expect(text(contract)).not.toContain("fr-a-msg");
      expect(contract.core.transcript.toolCalls).toHaveLength(0);
    }
    pane.view.unmount();
  });

  it("same-visit pagination still loads the earlier page", async () => {
    wire.disk.set("pg3-a", { project_id: null });
    wire.pactPages.set("pg3-a", pactWindow("pg3-a", [{ id: "pg3-a-new", seq: 10 }], true));
    wire.pactPages.set("pg3-a:before", pactWindow("pg3-a", [{ id: "pg3-a-old", seq: 5 }], false));
    const pane = recordPane("pg3-a");
    await waitFor(() => expect(text(pane.view.result.current)).toContain("pg3-a-new"));
    await act(async () => {
      await pane.view.result.current.core.transcript.pagination!.loadBefore();
    });
    await waitFor(() => expect(text(pane.view.result.current)).toContain("pg3-a-old"));
    expect(text(pane.view.result.current)).toContain("pg3-a-new");
    expect(pane.view.result.current.core.transcript.pagination?.hasBefore).toBe(false);
    pane.view.unmount();
  });
});

/** Record every contract with the session it showed; props drive the
 *  session and its own initialRunning hint. */
function recordRunningPane(initial: { sessionId: string; initialRunning: boolean }) {
  const renders: Array<{ sessionId: string; contract: ChatContract }> = [];
  const view = renderHook(
    ({ sessionId, initialRunning }: { sessionId: string; initialRunning: boolean }) => {
      const contract = useEgregoreSessionChatPane({
        binding: { resolverId: "egregore.session", target: { sessionId } },
        paneId: "chat-tab",
        title: sessionId,
        initialRunning,
      });
      renders.push({ sessionId, contract });
      return contract;
    },
    { initialProps: initial },
  );
  return { view, renders };
}

describe("the bound pane's running state and draft project belong to their visit", () => {
  it("an A send whose error settles after the switch changes nothing in B (no error, B's running state kept)", async () => {
    // Neither session is in the session list, so only the send and the
    // initialRunning hint drive running state.
    const send = deferred<{ task_id: string }>();
    runtime.chat.sendMessage.mockImplementationOnce(() => send.promise as never);
    const pane = recordRunningPane({ sessionId: "sub-a", initialRunning: false });
    let submitted!: Promise<unknown>;
    await act(async () => {
      submitted = Promise.resolve(pane.view.result.current.core.composer.submit({ text: "hello A" })).catch(
        (error: unknown) => error,
      );
    });
    expect(pane.view.result.current.core.lifecycle.inFlight).toBe(true);

    // B is a running session.
    pane.view.rerender({ sessionId: "sub-b", initialRunning: true });
    await act(async () => {});
    expect(pane.view.result.current.core.lifecycle.inFlight).toBe(true);
    pane.renders.length = 0;

    await act(async () => {
      send.reject(new Error("A's send failed"));
      await submitted;
    });
    await act(async () => {});
    const forB = [
      ...pane.renders.filter((entry) => entry.sessionId === "sub-b"),
      { sessionId: "sub-b", contract: pane.view.result.current },
    ];
    for (const { contract } of forB) {
      expect(contract.core.lifecycle.inFlight).toBe(true);
      expect(contract.core.lifecycle.bootError).toBeNull();
    }
    pane.view.unmount();
  });

  it.each([
    { a: true, b: false },
    { a: false, b: true },
  ])("B's first render takes B's own running hint ($b), never A's running state ($a)", async ({ a, b }) => {
    const send = deferred<{ task_id: string }>();
    runtime.chat.sendMessage.mockImplementationOnce(() => send.promise as never);
    const pane = recordRunningPane({ sessionId: `ir-a-${a}`, initialRunning: false });
    if (a) {
      // A is running because of its own send.
      await act(async () => {
        void Promise.resolve(pane.view.result.current.core.composer.submit({ text: "hello A" })).catch(() => {});
      });
    }
    expect(pane.view.result.current.core.lifecycle.inFlight).toBe(a);
    pane.renders.length = 0;
    pane.view.rerender({ sessionId: `ir-b-${b}`, initialRunning: b });
    const forB = pane.renders.filter((entry) => entry.sessionId === `ir-b-${b}`);
    expect(forB.length).toBeGreaterThan(0);
    for (const { contract } of forB) {
      expect(contract.core.lifecycle.inFlight).toBe(b);
    }
    send.resolve({ task_id: "t" });
    pane.view.unmount();
  });

  it("a draft project choice whose apply settles after the pane moved to another visit does not land there", async () => {
    const applying = deferred<void>();
    const newChat = vi.fn(() => applying.promise);
    const view = renderHook(
      ({ visit }: { visit: number }) =>
        useNativeSessionOwnership({ sessionId: null, projectId: null, visit, newChat }),
      { initialProps: { visit: 1 } },
    );
    let chosen!: Promise<void>;
    await act(async () => {
      chosen = Promise.resolve(view.result.current.projectScope!.select({ id: "proj-lens", name: "Lens" }));
    });
    expect(newChat).toHaveBeenCalledWith({ projectId: "proj-lens" });

    // The pane starts a new draft visit before the apply settles.
    view.rerender({ visit: 2 });
    await act(async () => {
      applying.resolve();
      await chosen;
    });
    expect(view.result.current.projectScope!.current).toBeNull();
    view.unmount();
  });
});

// T-910 story 2: a chat tab owns its chat. Each tab keeps its own draft
// (the one draft registry, ComposerDraft.ts): switching tabs unmounts one
// chat and shows another, and coming back restores that chat's own draft. A
// pane retargeted to another session without remounting keeps one draft per
// session the same way.
describe.each([
  { how: "switching tabs (each chat its own tab)", remount: true },
  { how: "retargeting one pane (no remount)", remount: false },
])("a chat's draft moves with its chat: $how", ({ remount }) => {
  let view: ReturnType<typeof render>;
  const show = (id: string) =>
    remount ? <ChatTab key={id} sessionId={id} paneId={`tab-${id}`} /> : <ChatTab sessionId={id} />;

  async function openTab() {
    wire.disk.set("fd-a", { project_id: null });
    wire.disk.set("fd-b", { project_id: null });
    runtime.chat.sendMessage.mockReset();
    runtime.chat.sendMessage.mockImplementation(async () => ({ task_id: "task-1" }));
    view = render(show("fd-a"));
    await waitFor(() => expect(document.querySelector("textarea")).not.toBeNull());
  }
  const box = () => document.querySelector("textarea") as HTMLTextAreaElement;
  async function switchTo(id: string) {
    view.rerender(show(id));
    await act(async () => {});
  }
  const type = (value: string) => fireEvent.change(box(), { target: { value } });
  const sends = () =>
    (runtime.chat.sendMessage.mock.calls as unknown as unknown[][]).map((call) => ({
      text: call[0],
      session: call[2],
    }));

  afterEach(async () => {
    cleanup();
    await Promise.resolve();
    resetComposerDraftsForTests();
  });

  it("A's draft is not shown in B, B keeps its own, and returning to A restores A's", async () => {
    await openTab();
    type("draft for A");
    await switchTo("fd-b");
    expect(box().value).toBe("");
    type("draft for B");
    await switchTo("fd-a");
    expect(box().value).toBe("draft for A");
    await switchTo("fd-b");
    expect(box().value).toBe("draft for B");
    expect(runtime.chat.sendMessage).not.toHaveBeenCalled();
  });

  it("Send in B dispatches only B's own text, to B", async () => {
    await openTab();
    type("draft for A");
    await switchTo("fd-b");
    type("message for B");
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() => expect(runtime.chat.sendMessage).toHaveBeenCalledTimes(1));
    expect(sends()).toEqual([{ text: "message for B", session: "fd-b" }]);
    await switchTo("fd-a");
    expect(box().value).toBe("draft for A");
  });

  it("a held A send refused after the switch restores its text only under A, and B can send meanwhile", async () => {
    await openTab();
    const held = deferred<{ task_id: string }>();
    runtime.chat.sendMessage.mockImplementationOnce(() => held.promise as never);
    type("held message for A");
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() => expect(runtime.chat.sendMessage).toHaveBeenCalledTimes(1));
    expect(box().value).toBe("");

    await switchTo("fd-b");
    expect(box().value).toBe("");
    // A's pending send belongs to A's draft: B can send its own.
    type("message for B");
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() => expect(runtime.chat.sendMessage).toHaveBeenCalledTimes(2));

    await act(async () => held.reject(new Error("A's send was refused")));
    await act(async () => {});
    expect(box().value).toBe("");
    expect(sends()).toEqual([
      { text: "held message for A", session: "fd-a" },
      { text: "message for B", session: "fd-b" },
    ]);
    await switchTo("fd-a");
    expect(box().value).toBe("held message for A");
  });
});

describe("a draft project choice belongs to its draft visit", () => {
  it("a new draft visit rechoosing the same project dispatches its own apply", async () => {
    const applies: Array<Deferred<void>> = [];
    const newChat = vi.fn(() => {
      const d = deferred<void>();
      applies.push(d);
      return d.promise;
    });
    const view = renderHook(
      ({ visit }: { visit: number }) =>
        useNativeSessionOwnership({ sessionId: null, projectId: null, visit, newChat }),
      { initialProps: { visit: 1 } },
    );
    let first!: Promise<void>;
    await act(async () => {
      first = Promise.resolve(view.result.current.projectScope!.select({ id: "proj-lens", name: "Lens" }));
    });
    view.rerender({ visit: 2 });
    let second!: Promise<void>;
    await act(async () => {
      second = Promise.resolve(view.result.current.projectScope!.select({ id: "proj-lens", name: "Lens" }));
    });
    expect(newChat).toHaveBeenCalledTimes(2);
    await act(async () => {
      for (const d of applies) d.resolve();
      await Promise.all([first, second]);
    });
    expect(view.result.current.projectScope!.current).toEqual({ id: "proj-lens", name: "Lens" });
    view.unmount();
  });
});

describe("an attachment error belongs to the session it was raised in", () => {
  it("A's unsupported-image error never shows in B's composer, and stays with A", async () => {
    runtime.projects.get.mockImplementation(async () => ({
      sessions: [
        { id: "ae-a", title: "Session ae-a", updated_at: 2, project_id: "proj-ae" },
        { id: "ae-b", title: "Session ae-b", updated_at: 1, project_id: "proj-ae" },
      ],
    }) as never);
    const SVG_ERROR = "SVG images can't be read by AI models. Attach a PNG or JPEG screenshot instead.";
    wire.disk.set("ae-a", { project_id: null });
    wire.disk.set("ae-b", { project_id: null });
    // One pane retargeted A → B → A without remounting.
    const view = render(<ChatTab sessionId="ae-a" />);
    await waitFor(() => expect(document.querySelector("textarea")).not.toBeNull());
    const switchTo = async (id: string) => {
      view.rerender(<ChatTab sessionId={id} />);
      await act(async () => {});
    };
    fireEvent.change(screen.getByLabelText("Choose image attachment"), {
      target: { files: [new File(["<svg />"], "logo.svg", { type: "image/svg+xml" })] },
    });
    await waitFor(() => expect(screen.getByText(SVG_ERROR)).toBeTruthy());

    await switchTo("ae-b");
    expect(screen.queryByText(SVG_ERROR)).toBeNull();
    await switchTo("ae-a");
    expect(screen.getByText(SVG_ERROR)).toBeTruthy();
  });
});
