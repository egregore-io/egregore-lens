// @vitest-environment jsdom
// T-481: Real Nexus ReferenceScope + NexusAgentPeekSession wiring tests.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReferenceScope, ReferenceText } from "@/ui/features/references/ReferenceLink";
import { registerScopedReferenceKind } from "@/ui/features/references/references";
import { resetAgentPeekDraftsForTests } from "@/ui/features/references/chips/agentPeekDrafts";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";
import { HookRequestStore } from "./hookRequests";
import type { NexusMember } from "./model";
import { createNexusAgentPeekSession, type NexusAgentPeekRuntime } from "./nexusAgentPeek";
import { createNexusReferenceOwners, NexusLoadedMessages } from "./nexusReferences";
import { NexusSessionStreamStore } from "./sessionStreamStore";
import type { NexusSnapshot } from "./store";

const GATEWAY = "http://127.0.0.1:4100";

function makeMember(over: Partial<NexusMember> = {}): NexusMember {
  return {
    name: "Bob",
    agentId: "a_bob",
    sessionId: "s_bob",
    agent: "codex",
    role: null,
    presence: "online",
    currentWork: "Reviewing T-481",
    ...over,
  };
}

function makeSnapshot(over: Partial<NexusSnapshot> = {}): NexusSnapshot {
  return {
    status: {
      configured: true,
      connected: true,
      gatewayUrl: GATEWAY,
      writeAuthenticated: true,
      localOperatorName: "Earl",
      localOperatorProject: "egregore",
    },
    threads: [],
    members: [makeMember()],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
    sourceEpoch: 1,
    rosterEpoch: 1,
    ...over,
  };
}

function setupNexusScope(initialSnapshot = makeSnapshot()) {
  let snapshot = initialSnapshot;
  const storeListeners = new Set<() => void>();
  const store = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      storeListeners.add(listener);
      return () => storeListeners.delete(listener);
    },
  };
  const setSnapshot = (next: NexusSnapshot) => {
    snapshot = next;
    for (const listener of [...storeListeners]) listener();
  };

  const sessionStream = new NexusSessionStreamStore();
  let hookListener: ((raw: unknown) => void) | null = null;
  const invoke = vi.fn(async (_verb: string, _args?: Record<string, unknown>): Promise<unknown> => ({ ok: true }));
  const eventsOn = vi.fn((name: string, cb: (raw: unknown) => void) => {
    if (name === "hook-requests") hookListener = cb;
    const unsub = Object.assign(() => {
      if (hookListener === cb) hookListener = null;
    }, { ready: Promise.resolve() });
    return unsub;
  });
  const hookRequests = new HookRequestStore({
    events: { on: eventsOn } as never,
    backend: { invoke } as never,
  });
  hookRequests.reconcile(snapshot);

  const releaseObserver = vi.fn();
  const retainSessionObserver = vi.fn(() => releaseObserver);
  const bootstrapSession = vi.fn(async () => undefined);
  const send = vi.fn(async () => undefined);
  const openAgentSession = vi.fn();
  const openSideChat = vi.fn();

  const runtime: NexusAgentPeekRuntime = {
    store,
    sessionStream,
    hookRequests,
    identityName: () => "Earl",
    sessionLaneKey: (target, authority) =>
      authority ? `${GATEWAY}\n${authority.agentId}\n${authority.sessionId}` : target,
    sessionConversationRows: (target, me, authority) => {
      const key = runtime.sessionLaneKey(target, authority);
      const snap = sessionStream.getSnapshot(key);
      return [...snap.rows.values()].map((row, idx) => ({
        key: row.id ?? row.occurrenceId ?? `${idx}`,
        messageId: row.messageId ?? null,
        author: row.role === "operator" ? (me ?? "Earl") : target,
        mine: row.role === "operator",
        when: row.when,
        body: row.text,
        channel: row.channel ?? null,
        tool: row.tool ?? null,
        evidence: row.evidence,
        markdownSettled: row.settled,
      }));
    },
    retainSessionObserver,
    bootstrapSession,
    send,
    openAgentSession,
  };

  const owners = createNexusReferenceOwners({
    store,
    messages: new NexusLoadedMessages(),
    agentPeek: runtime,
  });

  const disposeKind = registerScopedReferenceKind({
    id: "test.nexus/agent",
    grammar: { type: "sigil-name", sigil: "@" },
    provider: owners.agent,
    open: (params) => {
      openSideChat(params);
      return true;
    },
  });

  return {
    runtime,
    store,
    setSnapshot,
    sessionStream,
    hookRequests,
    invoke,
    emitHook: (raw: unknown) => hookListener?.(raw),
    releaseObserver,
    retainSessionObserver,
    bootstrapSession,
    send,
    openAgentSession,
    openSideChat,
    dispose: () => {
      disposeKind();
      hookRequests.dispose();
    },
  };
}

let cleanupScope: (() => void) | null = null;

beforeEach(() => {
  resetReferenceDataForTests();
  resetAgentPeekDraftsForTests();
});

afterEach(async () => {
  cleanupScope?.();
  cleanupScope = null;
  cleanup();
  await act(async () => undefined);
});

describe("Nexus agent peek session wiring", () => {
  it("projects real sessionStream messages, running tool, live replies, send, and openMain/openRail", async () => {
    const ctx = setupNexusScope(
      makeSnapshot({
        members: [makeMember({ presence: "busy", currentWork: "Reviewing T-481" })],
      }),
    );
    cleanupScope = ctx.dispose;

    const laneKey = ctx.runtime.sessionLaneKey("Bob", { agentId: "a_bob", sessionId: "s_bob" });
    ctx.sessionStream.bindRuntimeSession(laneKey, "s_bob");
    ctx.sessionStream.seed(
      laneKey,
      [
        { id: "r1", role: "operator", when: Date.now() - 10_000, text: "Check hover scroll." },
        { id: "r2", role: "assistant", when: Date.now() - 5_000, text: "Reading peekCards.tsx now.", settled: true },
        {
          id: "t1",
          role: "assistant",
          when: Date.now() - 1_000,
          text: "",
          tool: { id: "tc1", name: "bash", status: "running", args: "vitest run", result: "" },
        },
      ],
      true,
    );

    render(
      <ReferenceScope value={{ gateway: GATEWAY }}>
        <ReferenceText text="Ping @Bob" />
      </ReferenceScope>,
    );

    const chip = screen.getByRole("button", { name: /@Bob/ });
    fireEvent.click(chip);

    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog.textContent).toContain("Working"));
    expect(dialog.textContent).toContain("bash vitest run");
    expect(within(dialog).getByRole("log").textContent).toContain("Reading peekCards.tsx now.");
    expect(ctx.retainSessionObserver).toHaveBeenCalledWith("Bob", "s_bob", {
      gatewayUrl: GATEWAY,
      agentId: "a_bob",
      sessionId: "s_bob",
    });
    expect(ctx.bootstrapSession).toHaveBeenCalled();

    // Send a prompt via Enter -> routes to exact bound agent session.
    const input = await within(dialog).findByRole("textbox", { name: "Message Bob" });
    fireEvent.change(input, { target: { value: "Looks good" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: false });
    await waitFor(() =>
      expect(ctx.send).toHaveBeenCalledWith("session", "Bob", "Looks good", {
        sessionAuthority: { gatewayUrl: GATEWAY, agentId: "a_bob", sessionId: "s_bob" },
      }),
    );

    // Live reply streams into open card.
    act(() => {
      ctx.sessionStream.apply({
        session: "Bob",
        laneKey,
        runtimeSessionId: "s_bob",
        op: "upsert",
        row: { id: "r3", role: "assistant", when: Date.now(), text: "Streaming reply" },
      });
    });
    await waitFor(() => expect(within(dialog).getByRole("log").textContent).toContain("Streaming reply"));

    // Header "Open in main area" calls openAgentSession.
    fireEvent.click(within(dialog).getByRole("button", { name: "Open in main area" }));
    expect(ctx.openAgentSession).toHaveBeenCalledWith("Bob", { agentId: "a_bob", sessionId: "s_bob" });

    // Reopen and click "Open in right rail" -> calls openSideChat via scoped confirm/open.
    fireEvent.click(chip);
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(within(dialog2).getByRole("button", { name: "Open in right rail" }));
    expect(ctx.openSideChat).toHaveBeenCalledTimes(1);
  });

  it("wires real HookRequestStore pending permission request allowOnce/deny from the peek card", async () => {
    const ctx = setupNexusScope();
    cleanupScope = ctx.dispose;

    const session = createNexusAgentPeekSession(
      ctx.runtime,
      "Bob",
      { gatewayUrl: GATEWAY, agentId: "a_bob", sessionId: "s_bob" },
      (snap) => snap.members[0] ?? null,
    );
    const listener = vi.fn();
    const unsub = session.subscribe(listener);

    // Wait for watch registration.
    await waitFor(() => expect(ctx.invoke).toHaveBeenCalledWith("hook_requests_watch", expect.any(Object)));
    const watchArgs = ctx.invoke.mock.calls.find(([verb]) => verb === "hook_requests_watch")?.[1] as {
      watchId: string;
    };

    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_bob",
        sessionId: "s_bob",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.requests.snapshot",
          agentId: "a_bob",
          sessionId: "s_bob",
          streamIncarnation: "inc-1",
          runtimeId: "s_bob",
          seq: 0,
          items: [
            {
              requestId: "req-perm-1",
              agentId: "a_bob",
              sessionId: "s_bob",
              runtimeId: "s_bob",
              harness: "codex",
              createdAtMs: 1000,
              method: "session/request_permission",
              params: {
                sessionId: "s_bob",
                toolCall: {
                  toolCallId: "tc-1",
                  title: "cargo test -p nexus-gateway",
                  rawInput: { command: "cargo test -p nexus-gateway", cwd: "/tmp/repo" },
                },
                options: [
                  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                  { optionId: "deny", name: "Deny", kind: "reject_once" },
                ],
              },
            },
          ],
        },
      });
    });

    const snap = session.getSnapshot()!;
    expect(snap.state).toBe("waiting");
    expect(snap.waitingRequest?.kind).toBe("permission");
    expect(snap.waitingRequest?.kind === "permission" && snap.waitingRequest.command).toBe("cargo test -p nexus-gateway");
    expect(snap.waitingRequest?.kind === "permission" && snap.waitingRequest.cwd).toBe("/tmp/repo");

    ctx.invoke.mockResolvedValueOnce({
      requestId: "req-perm-1",
      state: "settled",
      resolvedBy: "lens",
      selectedOptionId: "allow_once",
      settledAtMs: 2000,
    });
    const req = snap.waitingRequest;
    if (req?.kind === "permission") {
      await act(async () => {
        await req.allowOnce?.();
      });
    }
    expect(ctx.invoke).toHaveBeenCalledWith(
      "hook_request_reply",
      expect.objectContaining({
        requestId: "req-perm-1",
        outcome: { outcome: "selected", optionId: "allow_once" },
      }),
    );
    expect(session.getSnapshot()?.settledNotice?.text).toBe("Allowed once · answered in Lens");

    unsub();
    expect(ctx.releaseObserver).toHaveBeenCalledTimes(1);
  });

  it("reports offline agents honestly with disabled send", () => {
    const ctx = setupNexusScope(
      makeSnapshot({
        members: [makeMember({ presence: "offline", currentWork: null })],
      }),
    );
    cleanupScope = ctx.dispose;

    const session = createNexusAgentPeekSession(
      ctx.runtime,
      "Bob",
      { gatewayUrl: GATEWAY, agentId: "a_bob", sessionId: "s_bob" },
      (snap) => snap.members[0] ?? null,
    );
    const snap = session.getSnapshot()!;
    expect(snap.state).toBe("offline");
    expect(snap.canSend).toBe(false);
    expect(snap.cannotSendReason).toBe("Offline");
  });

  it("vetoes stale waiting requests, running tool, streaming, and actions on disconnect, stopped runtime, or gateway change", async () => {
    const ctx = setupNexusScope(
      makeSnapshot({
        members: [makeMember({ presence: "busy", currentWork: "Running checks" })],
        runtimes: [{ agentId: "a_bob", runtimeId: "s_bob", active: true, presence: "online", harness: "codex" }],
      }),
    );
    cleanupScope = ctx.dispose;

    const laneKey = ctx.runtime.sessionLaneKey("Bob", { agentId: "a_bob", sessionId: "s_bob" });
    ctx.sessionStream.bindRuntimeSession(laneKey, "s_bob");
    ctx.sessionStream.seed(
      laneKey,
      [
        { id: "r1", role: "assistant", when: Date.now() - 2_000, text: "Working on it..." },
        {
          id: "t1",
          role: "assistant",
          when: Date.now() - 1_000,
          text: "",
          tool: { id: "tc1", name: "bash", status: "running", args: "npm test", result: "" },
        },
      ],
      true,
    );

    const session = createNexusAgentPeekSession(
      ctx.runtime,
      "Bob",
      { gatewayUrl: GATEWAY, agentId: "a_bob", sessionId: "s_bob" },
      (snap) => snap.members[0] ?? null,
    );
    const unsub = session.subscribe(() => undefined);
    await waitFor(() => expect(ctx.invoke).toHaveBeenCalledWith("hook_requests_watch", expect.any(Object)));
    const watchArgs = ctx.invoke.mock.calls.find(([verb]) => verb === "hook_requests_watch")?.[1] as { watchId: string };
    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_bob",
        sessionId: "s_bob",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.requests.snapshot",
          agentId: "a_bob",
          sessionId: "s_bob",
          streamIncarnation: "inc-1",
          runtimeId: "s_bob",
          seq: 0,
          items: [
            {
              requestId: "req-stale-1",
              agentId: "a_bob",
              sessionId: "s_bob",
              runtimeId: "s_bob",
              harness: "codex",
              createdAtMs: 1000,
              method: "session/request_permission",
              params: {
                sessionId: "s_bob",
                toolCall: { toolCallId: "tc-1", title: "rm -rf /tmp/x" },
                options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
              },
            },
          ],
        },
      });
    });

    const liveSnap = session.getSnapshot()!;
    expect(liveSnap.state).toBe("waiting");
    expect(liveSnap.waitingRequest?.id).toBe("req-stale-1");

    // Stopped exact runtime vetoes live waitingRequest, liveTool, work, streaming, AND rejects previously captured send/reply callbacks (same Gateway/session/busy roster!)
    act(() => {
      ctx.setSnapshot(
        makeSnapshot({
          members: [makeMember({ presence: "busy", currentWork: "Running checks" })],
          runtimes: [{ agentId: "a_bob", runtimeId: "s_bob", active: false, presence: "offline", harness: "codex" }],
        }),
      );
    });
    const stoppedSnap = session.getSnapshot()!;
    expect(stoppedSnap.state).toBe("offline");
    expect(stoppedSnap.waitingRequest).toBeNull();
    expect(stoppedSnap.liveTool).toBeNull();
    expect(stoppedSnap.work).toBeNull();
    expect(stoppedSnap.canSend).toBe(false);
    expect(stoppedSnap.messages.every((m) => !m.streaming)).toBe(true);

    await expect(liveSnap.send?.("stale send while stopped")).rejects.toThrow(/stopped|offline/i);
    if (liveSnap.waitingRequest?.kind === "permission") {
      await expect(liveSnap.waitingRequest.allowOnce?.()).rejects.toThrow(/stopped|offline/i);
      await expect(liveSnap.waitingRequest.deny?.()).rejects.toThrow(/stopped|offline/i);
    }
    expect(ctx.send).not.toHaveBeenCalled();
    expect(ctx.invoke).not.toHaveBeenCalledWith("hook_request_reply", expect.anything());

    // Legitimate recovery to active/online runtime allows fresh send again
    act(() => {
      ctx.setSnapshot(
        makeSnapshot({
          members: [makeMember({ presence: "online", currentWork: "Ready" })],
          runtimes: [{ agentId: "a_bob", runtimeId: "s_bob", active: true, presence: "online", harness: "codex" }],
        }),
      );
    });
    const recoveredSnap = session.getSnapshot()!;
    expect(recoveredSnap.canSend).toBe(true);
    await recoveredSnap.send?.("recovered send");
    expect(ctx.send).toHaveBeenCalledTimes(1);
    ctx.send.mockClear();

    // Gateway swap fences stale send(), openMain(), and previously captured allowOnce()
    act(() => {
      ctx.setSnapshot(
        makeSnapshot({
          status: {
            configured: true,
            connected: true,
            gatewayUrl: "http://127.0.0.1:9999",
            writeAuthenticated: true,
          },
        }),
      );
    });
    await expect(liveSnap.send?.("hello")).rejects.toThrow(/Gateway/i);
    if (liveSnap.waitingRequest?.kind === "permission") {
      await expect(liveSnap.waitingRequest.allowOnce?.()).rejects.toThrow(/Gateway/i);
    }
    liveSnap.openMain?.();
    expect(ctx.send).not.toHaveBeenCalled();
    expect(ctx.openAgentSession).not.toHaveBeenCalled();

    unsub();
  });

  it("never claims 'answered in Lens' on terminal-first silent no-op or tui settlement for permissions and questions", async () => {
    const ctx = setupNexusScope();
    cleanupScope = ctx.dispose;

    const session = createNexusAgentPeekSession(
      ctx.runtime,
      "Bob",
      { gatewayUrl: GATEWAY, agentId: "a_bob", sessionId: "s_bob" },
      (snap) => snap.members[0] ?? null,
    );
    const unsub = session.subscribe(() => undefined);
    await waitFor(() => expect(ctx.invoke).toHaveBeenCalledWith("hook_requests_watch", expect.any(Object)));
    const watchArgs = ctx.invoke.mock.calls.find(([verb]) => verb === "hook_requests_watch")?.[1] as { watchId: string };

    // 1. Permission settled in terminal mid-RPC (offer removed before reply resolves -> HookRequestStore.reply returns null)
    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_bob",
        sessionId: "s_bob",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.requests.snapshot",
          agentId: "a_bob",
          sessionId: "s_bob",
          streamIncarnation: "inc-1",
          runtimeId: "s_bob",
          seq: 0,
          items: [
            {
              requestId: "req-tui-1",
              agentId: "a_bob",
              sessionId: "s_bob",
              runtimeId: "s_bob",
              harness: "codex",
              createdAtMs: 1000,
              method: "session/request_permission",
              params: {
                sessionId: "s_bob",
                toolCall: { toolCallId: "tc-tui", title: "git status" },
                options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
              },
            },
          ],
        },
      });
    });

    let resolveReply!: (value: unknown) => void;
    ctx.invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReply = resolve;
        }),
    );
    const permReq = session.getSnapshot()!.waitingRequest!;
    expect(permReq.kind).toBe("permission");
    const allowPromise = permReq.kind === "permission" ? permReq.allowOnce?.() : undefined;

    // Terminal settles offer while RPC is in flight -> stream updates removing live offer.
    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_bob",
        sessionId: "s_bob",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.request.settled",
          agentId: "a_bob",
          sessionId: "s_bob",
          streamIncarnation: "inc-1",
          runtimeId: "s_bob",
          seq: 1,
          requestId: "req-tui-1",
          state: "dismissed",
          resolvedBy: "tui",
          settledAtMs: 1500,
        },
      });
    });
    resolveReply({
      requestId: "req-tui-1",
      state: "dismissed",
      resolvedBy: "tui",
      settledAtMs: 1500,
    });
    await act(async () => {
      await allowPromise;
    });
    expect(session.getSnapshot()?.settledNotice).toBeNull();

    // 2. Question answered via TUI receipt (resolvedBy: "tui") -> must NOT claim "answered in Lens"
    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_bob",
        sessionId: "s_bob",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.request",
          agentId: "a_bob",
          sessionId: "s_bob",
          streamIncarnation: "inc-1",
          runtimeId: "s_bob",
          seq: 2,
          requestId: "req-q-tui",
          harness: "codex",
          createdAtMs: 2000,
          method: "elicitation/create",
          params: {
            sessionId: "s_bob",
            mode: "form",
            message: "Proceed?",
            requestedSchema: {
              type: "object",
              properties: { choice: { type: "string", enum: ["yes", "no"] } },
            },
          },
        },
      });
    });
    ctx.invoke.mockResolvedValueOnce({
      requestId: "req-q-tui",
      state: "dismissed",
      resolvedBy: "tui",
      settledAtMs: 2500,
    });
    const qReq = session.getSnapshot()!.waitingRequest!;
    expect(qReq.kind).toBe("question");
    if (qReq.kind === "question") {
      await act(async () => {
        await qReq.answer?.("yes", false);
      });
    }
    expect(session.getSnapshot()?.settledNotice).toBeNull();

    // 3. Genuinely Lens-settled question -> displays "answered in Lens"
    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_bob",
        sessionId: "s_bob",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.request",
          agentId: "a_bob",
          sessionId: "s_bob",
          streamIncarnation: "inc-1",
          runtimeId: "s_bob",
          seq: 3,
          requestId: "req-q-lens",
          harness: "codex",
          createdAtMs: 3000,
          method: "elicitation/create",
          params: {
            sessionId: "s_bob",
            mode: "form",
            message: "Proceed?",
            requestedSchema: {
              type: "object",
              properties: { choice: { type: "string", enum: ["yes", "no"] } },
            },
          },
        },
      });
    });
    ctx.invoke.mockResolvedValueOnce({
      requestId: "req-q-lens",
      state: "settled",
      resolvedBy: "lens",
      settledAtMs: 3500,
    });
    const qLens = session.getSnapshot()!.waitingRequest!;
    if (qLens.kind === "question") {
      await act(async () => {
        await qLens.answer?.("yes", false);
      });
    }
    expect(session.getSnapshot()?.settledNotice?.text).toBe("yes · answered in Lens");

    unsub();
  });
});
