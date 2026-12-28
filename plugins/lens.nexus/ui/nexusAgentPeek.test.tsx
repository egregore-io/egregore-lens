// @vitest-environment jsdom
// Real Nexus ReferenceScope + NexusAgentPeekSession wiring tests.
import { TASK } from "./harnessNoticeFixtures";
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
import fixture from "../tests/fixtures/runtime.telemetry.json";

const GATEWAY = "http://127.0.0.1:4100";

function makeMember(over: Partial<NexusMember> = {}): NexusMember {
  return {
    name: "Implementer",
    agentId: "a_implementer",
    sessionId: "s_implementer",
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
      localOperatorName: "Principal",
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
    identityName: () => "Principal",
    sessionLaneKey: (target, authority) =>
      authority ? `${GATEWAY}\n${authority.agentId}\n${authority.sessionId}` : target,
    sessionConversationRows: (target, me, authority) => {
      const key = runtime.sessionLaneKey(target, authority);
      const snap = sessionStream.getSnapshot(key);
      return [...snap.rows.values()].map((row, idx) => ({
        key: row.id ?? row.occurrenceId ?? `${idx}`,
        messageId: row.messageId ?? null,
        author: row.role === "operator" ? (me ?? "Principal") : target,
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
  it("does not start another live session for the first tap of a phone double-tap", () => {
    const ctx = setupNexusScope(makeSnapshot({}));
    cleanupScope = ctx.dispose;
    const session = createNexusAgentPeekSession(ctx.runtime, "Implementer",
      { gatewayUrl: GATEWAY, agentId: "a_implementer", sessionId: "s_implementer" }, snap => snap.members[0] ?? null);
    vi.useFakeTimers();
    document.documentElement.setAttribute("data-lens-phone", "");
    try {
      const close = session.subscribe(() => {});
      expect(session.getSnapshot()).toBeTruthy();
      vi.advanceTimersByTime(240);
      close();
      vi.advanceTimersByTime(400);
      expect(ctx.bootstrapSession).not.toHaveBeenCalled();
      const release = session.subscribe(() => {});
      vi.advanceTimersByTime(400);
      expect(ctx.bootstrapSession).toHaveBeenCalledTimes(1);
      release();
    } finally {
      document.documentElement.removeAttribute("data-lens-phone");
      vi.useRealTimers();
    }
  });

  it("reports only the live, scoped session's native metrics and clears them offline", () => {
    const exact = { ...fixture, runtimeId: "s_implementer", agentId: "a_implementer" };
    const ctx = setupNexusScope(makeSnapshot({
      runtimes: [{ ...exact, node: "peer", remote: true, modelReport: undefined, model: "wrong" }, exact],
    }));
    cleanupScope = ctx.dispose;
    const session = createNexusAgentPeekSession(ctx.runtime, "Implementer",
      { gatewayUrl: GATEWAY, agentId: "a_implementer", sessionId: "s_implementer" }, snap => snap.members[0] ?? null);
    const release = session.subscribe(() => {});
    try {
      expect(session.getSnapshot()?.model).toBeNull();
      expect(session.getSnapshot()?.usage).toBe("120 tokens · session cumulative");
      ctx.setSnapshot(makeSnapshot({ runtimes: [{ ...exact, modelReport: undefined, model: "current" }] }));
      expect(session.getSnapshot()?.model).toBe("current");
      ctx.setSnapshot(makeSnapshot({ runtimes: [exact], gatewayOffline: true }));
      expect(session.getSnapshot()?.usage).toBeUndefined();
      expect(session.getSnapshot()?.turnActive).toBeUndefined();
    } finally { release(); }
  });
  it("projects real sessionStream messages, running tool, live replies, send, and openMain/openRail", async () => {
    const ctx = setupNexusScope(
      makeSnapshot({
        members: [makeMember({ presence: "busy", currentWork: "Reviewing T-481" })],
      }),
    );
    cleanupScope = ctx.dispose;

    const laneKey = ctx.runtime.sessionLaneKey("Implementer", { agentId: "a_implementer", sessionId: "s_implementer" });
    ctx.sessionStream.bindRuntimeSession(laneKey, "s_implementer");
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
        <ReferenceText text="Ping @Implementer" />
      </ReferenceScope>,
    );

    const chip = screen.getByRole("button", { name: /@Implementer/ });
    fireEvent.pointerEnter(chip, { pointerType: "mouse" });
    fireEvent.pointerMove(chip, { pointerType: "mouse" });

    const dialog = await screen.findByRole("dialog", {}, { timeout: 2000 });
    await waitFor(() => expect(dialog.textContent).toContain("Working"), { timeout: 5000 });
    expect(dialog.textContent).toContain("bash vitest run");
    expect(within(dialog).getByRole("log").textContent).toContain("Reading peekCards.tsx now.");
    expect(ctx.retainSessionObserver).toHaveBeenCalledWith("Implementer", "s_implementer", {
      gatewayUrl: GATEWAY,
      agentId: "a_implementer",
      sessionId: "s_implementer",
    });
    expect(ctx.bootstrapSession).toHaveBeenCalled();

    // Send a prompt via Enter -> routes to exact bound agent session.
    const input = await within(dialog).findByRole("textbox", { name: "Message Implementer" });
    fireEvent.change(input, { target: { value: "Looks good" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: false });
    await waitFor(() =>
      expect(ctx.send).toHaveBeenCalledWith("session", "Implementer", "Looks good", {
        sessionAuthority: { gatewayUrl: GATEWAY, agentId: "a_implementer", sessionId: "s_implementer" },
      }),
    { timeout: 5000 });

    // Live reply streams into open card.
    act(() => {
      ctx.sessionStream.apply({
        session: "Implementer",
        laneKey,
        runtimeSessionId: "s_implementer",
        op: "upsert",
        row: { id: "r3", role: "assistant", when: Date.now(), text: "Streaming reply" },
      });
    });
    await waitFor(() => expect(within(dialog).getByRole("log").textContent).toContain("Streaming reply"));

    // Header "Open in main area" calls openAgentSession.
    fireEvent.click(within(dialog).getByRole("button", { name: "Open in main area" }));
    expect(ctx.openAgentSession).toHaveBeenCalledWith("Implementer", { agentId: "a_implementer", sessionId: "s_implementer" });

    // Clicking the chip directly navigates to the agent lane (side chat) without opening a peek.
    fireEvent.click(chip);
    expect(ctx.openSideChat).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("wires real HookRequestStore pending permission request allowOnce/deny from the peek card", async () => {
    const ctx = setupNexusScope();
    cleanupScope = ctx.dispose;

    const session = createNexusAgentPeekSession(
      ctx.runtime,
      "Implementer",
      { gatewayUrl: GATEWAY, agentId: "a_implementer", sessionId: "s_implementer" },
      (snap) => snap.members[0] ?? null,
    );
    const listener = vi.fn();
    const unsub = session.subscribe(listener);

    // Wait for watch registration.
    await waitFor(() => expect(ctx.invoke).toHaveBeenCalledWith("hook_requests_watch", expect.any(Object), { read: true }));
    const watchArgs = ctx.invoke.mock.calls.find(([verb]) => verb === "hook_requests_watch")?.[1] as {
      watchId: string;
    };

    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_implementer",
        sessionId: "s_implementer",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.requests.snapshot",
          agentId: "a_implementer",
          sessionId: "s_implementer",
          streamIncarnation: "inc-1",
          runtimeId: "s_implementer",
          seq: 0,
          items: [
            {
              requestId: "req-perm-1",
              agentId: "a_implementer",
              sessionId: "s_implementer",
              runtimeId: "s_implementer",
              harness: "codex",
              createdAtMs: 1000,
              method: "session/request_permission",
              params: {
                sessionId: "s_implementer",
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
      firstWinner: true,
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
      "Implementer",
      { gatewayUrl: GATEWAY, agentId: "a_implementer", sessionId: "s_implementer" },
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
        runtimes: [{ agentId: "a_implementer", runtimeId: "s_implementer", active: true, presence: "online", harness: "codex" }],
      }),
    );
    cleanupScope = ctx.dispose;

    const laneKey = ctx.runtime.sessionLaneKey("Implementer", { agentId: "a_implementer", sessionId: "s_implementer" });
    ctx.sessionStream.bindRuntimeSession(laneKey, "s_implementer");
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
      "Implementer",
      { gatewayUrl: GATEWAY, agentId: "a_implementer", sessionId: "s_implementer" },
      (snap) => snap.members[0] ?? null,
    );
    const unsub = session.subscribe(() => undefined);
    await waitFor(() => expect(ctx.invoke).toHaveBeenCalledWith("hook_requests_watch", expect.any(Object), { read: true }));
    const watchArgs = ctx.invoke.mock.calls.find(([verb]) => verb === "hook_requests_watch")?.[1] as { watchId: string };
    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_implementer",
        sessionId: "s_implementer",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.requests.snapshot",
          agentId: "a_implementer",
          sessionId: "s_implementer",
          streamIncarnation: "inc-1",
          runtimeId: "s_implementer",
          seq: 0,
          items: [
            {
              requestId: "req-stale-1",
              agentId: "a_implementer",
              sessionId: "s_implementer",
              runtimeId: "s_implementer",
              harness: "codex",
              createdAtMs: 1000,
              method: "session/request_permission",
              params: {
                sessionId: "s_implementer",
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
          runtimes: [{ agentId: "a_implementer", runtimeId: "s_implementer", active: false, presence: "offline", harness: "codex" }],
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
          runtimes: [{ agentId: "a_implementer", runtimeId: "s_implementer", active: true, presence: "online", harness: "codex" }],
        }),
      );
    });
    const recoveredSnap = session.getSnapshot()!;
    expect(recoveredSnap.canSend).toBe(true);
    await recoveredSnap.send?.("recovered send");
    expect(ctx.send).toHaveBeenCalledTimes(1);
    await recoveredSnap.send?.("", [{ media_kind: "file", label: "plan.txt", path: "/work/plan.txt", mime_type: "text/plain" }]);
    expect(ctx.send).toHaveBeenLastCalledWith("session", "Implementer", expect.stringContaining("- plan.txt: /work/plan.txt"), expect.anything());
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
      "Implementer",
      { gatewayUrl: GATEWAY, agentId: "a_implementer", sessionId: "s_implementer" },
      (snap) => snap.members[0] ?? null,
    );
    const unsub = session.subscribe(() => undefined);
    await waitFor(() => expect(ctx.invoke).toHaveBeenCalledWith("hook_requests_watch", expect.any(Object), { read: true }));
    const watchArgs = ctx.invoke.mock.calls.find(([verb]) => verb === "hook_requests_watch")?.[1] as { watchId: string };

    // 1. Permission settled in terminal mid-RPC (offer removed before reply resolves -> HookRequestStore.reply returns null)
    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_implementer",
        sessionId: "s_implementer",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.requests.snapshot",
          agentId: "a_implementer",
          sessionId: "s_implementer",
          streamIncarnation: "inc-1",
          runtimeId: "s_implementer",
          seq: 0,
          items: [
            {
              requestId: "req-tui-1",
              agentId: "a_implementer",
              sessionId: "s_implementer",
              runtimeId: "s_implementer",
              harness: "codex",
              createdAtMs: 1000,
              method: "session/request_permission",
              params: {
                sessionId: "s_implementer",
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
        agentId: "a_implementer",
        sessionId: "s_implementer",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.request.settled",
          agentId: "a_implementer",
          sessionId: "s_implementer",
          streamIncarnation: "inc-1",
          runtimeId: "s_implementer",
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
        agentId: "a_implementer",
        sessionId: "s_implementer",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.request",
          agentId: "a_implementer",
          sessionId: "s_implementer",
          streamIncarnation: "inc-1",
          runtimeId: "s_implementer",
          seq: 2,
          requestId: "req-q-tui",
          harness: "codex",
          createdAtMs: 2000,
          method: "elicitation/create",
          params: {
            sessionId: "s_implementer",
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
        agentId: "a_implementer",
        sessionId: "s_implementer",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.request",
          agentId: "a_implementer",
          sessionId: "s_implementer",
          streamIncarnation: "inc-1",
          runtimeId: "s_implementer",
          seq: 3,
          requestId: "req-q-lens",
          harness: "codex",
          createdAtMs: 3000,
          method: "elicitation/create",
          params: {
            sessionId: "s_implementer",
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
      firstWinner: true,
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

  it("fences captured alwaysAllow, question answer/decline, stoppedAt runtime, and sign-out while allowing recovery", async () => {
    const ctx = setupNexusScope(
      makeSnapshot({
        members: [makeMember({ presence: "busy", currentWork: "Running checks" })],
        runtimes: [{ agentId: "a_implementer", runtimeId: "s_implementer", active: true, presence: "online", harness: "codex" }],
      }),
    );
    cleanupScope = ctx.dispose;
    ctx.invoke.mockImplementation(async (verb: string) => {
      if (verb === "hook_request_try_rule") return { status: "no_match", ruleSaved: false };
      return { ok: true };
    });

    const session = createNexusAgentPeekSession(
      ctx.runtime,
      "Implementer",
      { gatewayUrl: GATEWAY, agentId: "a_implementer", sessionId: "s_implementer" },
      (snap) => snap.members[0] ?? null,
    );
    const unsub = session.subscribe(() => undefined);
    await waitFor(() => expect(ctx.invoke).toHaveBeenCalledWith("hook_requests_watch", expect.any(Object), { read: true }));
    const watchArgs = ctx.invoke.mock.calls.find(([verb]) => verb === "hook_requests_watch")?.[1] as { watchId: string };

    // Capture permission callbacks (including alwaysAllow via real lensRuleContext)
    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_implementer",
        sessionId: "s_implementer",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.requests.snapshot",
          agentId: "a_implementer",
          sessionId: "s_implementer",
          streamIncarnation: "inc-stop",
          runtimeId: "s_implementer",
          seq: 0,
          items: [
            {
              requestId: "req-perm-stop",
              agentId: "a_implementer",
              sessionId: "s_implementer",
              runtimeId: "s_implementer",
              harness: "codex",
              createdAtMs: 1000,
              method: "session/request_permission",
              params: {
                sessionId: "s_implementer",
                toolCall: { toolCallId: "tc-stop", title: "git status" },
                options: [
                  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                  { optionId: "reject_once", name: "Deny", kind: "reject_once" },
                ],
              },
              lensRuleContext: {
                projectId: "proj-1",
                toolId: "bash",
                commandLabel: "git status",
                actionDigest: "a".repeat(64),
              },
            },
          ],
        },
      });
    });
    const permSnap = session.getSnapshot()!;
    expect(permSnap.waitingRequest?.kind).toBe("permission");
    if (permSnap.waitingRequest?.kind === "permission") {
      expect(typeof permSnap.waitingRequest.alwaysAllow).toBe("function");
    }

    // Capture question callbacks on a second request
    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_implementer",
        sessionId: "s_implementer",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.request",
          agentId: "a_implementer",
          sessionId: "s_implementer",
          streamIncarnation: "inc-stop",
          runtimeId: "s_implementer",
          seq: 1,
          requestId: "req-q-stop",
          harness: "codex",
          createdAtMs: 1100,
          method: "elicitation/create",
          params: {
            sessionId: "s_implementer",
            mode: "form",
            message: "Ship?",
            requestedSchema: {
              type: "object",
              properties: { choice: { type: "string", enum: ["yes", "no"] } },
            },
          },
        },
      });
    });
    const qSnap = session.getSnapshot()!;
    expect(qSnap.waitingRequest?.kind).toBe("question");

    // Explicit stoppedAt timestamp alone (even while active: true, presence: "online", roster busy)
    // must veto every previously captured mutating callback.
    act(() => {
      ctx.setSnapshot(
        makeSnapshot({
          members: [makeMember({ presence: "busy", currentWork: "Running checks" })],
          runtimes: [
            {
              agentId: "a_implementer",
              runtimeId: "s_implementer",
              active: true,
              presence: "online",
              harness: "codex",
              stoppedAt: 1700000000000,
            } as never,
          ],
        }),
      );
    });
    expect(session.getSnapshot()?.state).toBe("offline");
    expect(session.getSnapshot()?.canSend).toBe(false);
    await expect(permSnap.send?.("stale")).rejects.toThrow(/stopped|offline/i);
    if (permSnap.waitingRequest?.kind === "permission") {
      await expect(permSnap.waitingRequest.allowOnce?.()).rejects.toThrow(/stopped|offline/i);
      await expect(permSnap.waitingRequest.alwaysAllow?.()).rejects.toThrow(/stopped|offline/i);
      await expect(permSnap.waitingRequest.deny?.()).rejects.toThrow(/stopped|offline/i);
    }
    if (qSnap.waitingRequest?.kind === "question") {
      await expect(qSnap.waitingRequest.answer?.("yes", false)).rejects.toThrow(/stopped|offline/i);
      await expect(qSnap.waitingRequest.decline?.()).rejects.toThrow(/stopped|offline/i);
    }
    expect(ctx.send).not.toHaveBeenCalled();
    expect(ctx.invoke).not.toHaveBeenCalledWith("hook_request_reply", expect.anything());
    expect(ctx.invoke).not.toHaveBeenCalledWith("hook_request_always_allow", expect.anything());

    // Signed-out status (writeAuthenticated: false) also fences captured callbacks even when runtime is active.
    act(() => {
      ctx.setSnapshot(
        makeSnapshot({
          status: {
            configured: true,
            connected: true,
            gatewayUrl: GATEWAY,
            writeAuthenticated: false,
          },
          members: [makeMember({ presence: "online" })],
          runtimes: [{ agentId: "a_implementer", runtimeId: "s_implementer", active: true, presence: "online", harness: "codex" }],
        }),
      );
    });
    expect(session.getSnapshot()?.canSend).toBe(false);
    await expect(permSnap.send?.("while signed out")).rejects.toThrow(/sign in/i);
    if (qSnap.waitingRequest?.kind === "question") {
      await expect(qSnap.waitingRequest.decline?.()).rejects.toThrow(/sign in/i);
    }

    // Legitimate recovery (active runtime + authenticated) restores live question & permission replies.
    act(() => {
      ctx.setSnapshot(
        makeSnapshot({
          members: [makeMember({ presence: "online" })],
          runtimes: [{ agentId: "a_implementer", runtimeId: "s_implementer", active: true, presence: "online", harness: "codex" }],
        }),
      );
    });
    ctx.invoke.mockResolvedValueOnce({
      requestId: "req-q-stop",
      state: "settled",
      resolvedBy: "lens",
      selectedOptionId: "decline",
      settledAtMs: 2000,
      firstWinner: true,
    });
    const recoveredQ = session.getSnapshot()!.waitingRequest!;
    expect(recoveredQ.kind).toBe("question");
    if (recoveredQ.kind === "question") {
      await act(async () => {
        await recoveredQ.decline?.();
      });
    }
    // After declining req-q-stop, req-perm-stop is now the active pending request.
    const recoveredPerm = session.getSnapshot()!.waitingRequest!;
    expect(recoveredPerm.id).toBe("req-perm-stop");
    ctx.invoke.mockResolvedValueOnce({
      requestId: "req-perm-stop",
      state: "settled",
      resolvedBy: "lens",
      selectedOptionId: "allow_once",
      settledAtMs: 2100,
      firstWinner: true,
    });
    if (recoveredPerm.kind === "permission") {
      await act(async () => {
        await recoveredPerm.allowOnce?.();
      });
    }
    expect(session.getSnapshot()?.waitingRequest).toBeNull();
    expect(session.getSnapshot()?.settledNotice?.text).toBe("Allowed once · answered in Lens");
    unsub();
  });

  it("rejects mismatched-option Lens settlements, alwaysAllow already_settled, and post-unmount notices", async () => {
    const ctx = setupNexusScope();
    cleanupScope = ctx.dispose;
    const replyResponses = new Map<string, unknown>();
    const alwaysAllowResponses = new Map<string, unknown>();
    ctx.invoke.mockImplementation(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "hook_request_try_rule") return { status: "no_match", ruleSaved: false };
      if (verb === "hook_request_reply") {
        const reqId = String(args?.requestId ?? "");
        const next = replyResponses.get(reqId);
        if (typeof next === "function") return await (next as () => Promise<unknown>)();
        return next;
      }
      if (verb === "hook_request_always_allow") {
        return alwaysAllowResponses.get(String(args?.requestId ?? ""));
      }
      return { ok: true };
    });

    const session = createNexusAgentPeekSession(
      ctx.runtime,
      "Implementer",
      { gatewayUrl: GATEWAY, agentId: "a_implementer", sessionId: "s_implementer" },
      (snap) => snap.members[0] ?? null,
    );
    const unsub = session.subscribe(() => undefined);
    await waitFor(() => expect(ctx.invoke).toHaveBeenCalledWith("hook_requests_watch", expect.any(Object), { read: true }));
    const watchArgs = ctx.invoke.mock.calls.find(([verb]) => verb === "hook_requests_watch")?.[1] as { watchId: string };

    // 1. Concurrent opposite-option Lens receipt (allowOnce called, receipt reports reject_once) -> no false "Allowed once"
    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_implementer",
        sessionId: "s_implementer",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.requests.snapshot",
          agentId: "a_implementer",
          sessionId: "s_implementer",
          streamIncarnation: "inc-opt",
          runtimeId: "s_implementer",
          seq: 0,
          items: [
            {
              requestId: "req-mismatch-1",
              agentId: "a_implementer",
              sessionId: "s_implementer",
              runtimeId: "s_implementer",
              harness: "codex",
              createdAtMs: 1000,
              method: "session/request_permission",
              params: {
                sessionId: "s_implementer",
                toolCall: { toolCallId: "tc-m1", title: "git push" },
                options: [
                  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                  { optionId: "reject_once", name: "Deny", kind: "reject_once" },
                ],
              },
            },
          ],
        },
      });
    });
    replyResponses.set("req-mismatch-1", {
      requestId: "req-mismatch-1",
      state: "settled",
      resolvedBy: "lens",
      selectedOptionId: "reject_once",
      settledAtMs: 1200,
    });
    const req1 = session.getSnapshot()!.waitingRequest!;
    if (req1.kind === "permission") {
      await act(async () => {
        await req1.allowOnce?.();
      });
    }
    expect(session.getSnapshot()?.settledNotice).toBeNull();

    // 2. alwaysAllow returning already_settled (terminal won race) -> must NOT emit "answered in Lens"
    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_implementer",
        sessionId: "s_implementer",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.request",
          agentId: "a_implementer",
          sessionId: "s_implementer",
          streamIncarnation: "inc-opt",
          runtimeId: "s_implementer",
          seq: 1,
          requestId: "req-rule-race",
          harness: "codex",
          createdAtMs: 1300,
          method: "session/request_permission",
          params: {
            sessionId: "s_implementer",
            toolCall: { toolCallId: "tc-r1", title: "git status" },
            options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
          },
          lensRuleContext: {
            projectId: "proj-1",
            toolId: "bash",
            commandLabel: "git status",
            actionDigest: "b".repeat(64),
          },
        },
      });
    });
    alwaysAllowResponses.set("req-rule-race", {
      status: "already_settled",
      ruleSaved: false,
      receipt: {
        requestId: "req-rule-race",
        state: "dismissed",
        resolvedBy: "tui",
        settledAtMs: 1350,
      },
    });
    const req2 = session.getSnapshot()!.waitingRequest!;
    expect(req2.kind).toBe("permission");
    if (req2.kind === "permission") {
      expect(typeof req2.alwaysAllow).toBe("function");
      await act(async () => {
        await req2.alwaysAllow?.();
      });
    }
    expect(session.getSnapshot()?.settledNotice).toBeNull();

    // 3. Genuine Lens-settled alwaysAllow emits "Always allowed for ... · answered in Lens"
    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_implementer",
        sessionId: "s_implementer",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.request",
          agentId: "a_implementer",
          sessionId: "s_implementer",
          streamIncarnation: "inc-opt",
          runtimeId: "s_implementer",
          seq: 2,
          requestId: "req-rule-lens",
          harness: "codex",
          createdAtMs: 1360,
          method: "session/request_permission",
          params: {
            sessionId: "s_implementer",
            toolCall: { toolCallId: "tc-r2", title: "git status" },
            options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
          },
          lensRuleContext: {
            projectId: "proj-1",
            toolId: "bash",
            commandLabel: "git status",
            actionDigest: "c".repeat(64),
          },
        },
      });
    });
    alwaysAllowResponses.set("req-rule-lens", {
      status: "answered",
      ruleSaved: true,
      ruleId: "rule-1",
      receipt: {
        requestId: "req-rule-lens",
        state: "settled",
        resolvedBy: "lens",
        selectedOptionId: "allow_once",
        settledAtMs: 1380,
      },
    });
    const req2b = session.getSnapshot()!.waitingRequest!;
    if (req2b.kind === "permission") {
      await act(async () => {
        await req2b.alwaysAllow?.();
      });
    }
    expect(session.getSnapshot()?.settledNotice?.text).toBe("Always allowed for git status · answered in Lens");

    // 4. Genuine Lens-settled permission allowOnce emits "Allowed once · answered in Lens"
    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_implementer",
        sessionId: "s_implementer",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.request",
          agentId: "a_implementer",
          sessionId: "s_implementer",
          streamIncarnation: "inc-opt",
          runtimeId: "s_implementer",
          seq: 3,
          requestId: "req-perm-lens",
          harness: "codex",
          createdAtMs: 1400,
          method: "session/request_permission",
          params: {
            sessionId: "s_implementer",
            toolCall: { toolCallId: "tc-p1", title: "git diff" },
            options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
          },
        },
      });
    });
    replyResponses.set("req-perm-lens", {
      requestId: "req-perm-lens",
      state: "settled",
      resolvedBy: "lens",
      selectedOptionId: "allow_once",
      settledAtMs: 1450,
      firstWinner: true,
    });
    const req3 = session.getSnapshot()!.waitingRequest!;
    if (req3.kind === "permission") {
      await act(async () => {
        await req3.allowOnce?.();
      });
    }
    expect(session.getSnapshot()?.settledNotice?.text).toBe("Allowed once · answered in Lens");

    // 5. Unmount mid-RPC must not leak a settledNotice after teardown
    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_implementer",
        sessionId: "s_implementer",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.request",
          agentId: "a_implementer",
          sessionId: "s_implementer",
          streamIncarnation: "inc-opt",
          runtimeId: "s_implementer",
          seq: 4,
          requestId: "req-unmount",
          harness: "codex",
          createdAtMs: 1500,
          method: "session/request_permission",
          params: {
            sessionId: "s_implementer",
            toolCall: { toolCallId: "tc-u1", title: "git log" },
            options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
          },
        },
      });
    });
    let resolveLate!: (value: unknown) => void;
    replyResponses.set(
      "req-unmount",
      () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        }),
    );
    const req4 = session.getSnapshot()!.waitingRequest!;
    const latePromise = req4.kind === "permission" ? req4.allowOnce?.() : undefined;
    unsub();
    resolveLate({
      requestId: "req-unmount",
      state: "settled",
      resolvedBy: "lens",
      selectedOptionId: "allow_once",
      settledAtMs: 1600,
      firstWinner: true,
    });
    await act(async () => {
      await latePromise;
    });
    expect(session.getSnapshot()?.settledNotice).toBeNull();
  });

  it("suppresses local success notices on competing Lens answers (firstWinner=false or absent) while allowing WS-raced winning replies", async () => {
    const ctx = setupNexusScope();
    cleanupScope = ctx.dispose;
    const replyResponses = new Map<string, unknown>();
    ctx.invoke.mockImplementation(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "hook_request_try_rule") return { status: "no_match", ruleSaved: false };
      if (verb === "hook_request_reply") {
        const next = replyResponses.get(String(args?.requestId ?? ""));
        return typeof next === "function" ? await (next as () => Promise<unknown>)() : next;
      }
      return { ok: true };
    });

    const session = createNexusAgentPeekSession(
      ctx.runtime,
      "Implementer",
      { gatewayUrl: GATEWAY, agentId: "a_implementer", sessionId: "s_implementer" },
      (snap) => snap.members[0] ?? null,
    );
    const unsub = session.subscribe(() => undefined);
    await waitFor(() => expect(ctx.invoke).toHaveBeenCalledWith("hook_requests_watch", expect.any(Object), { read: true }));
    const watchArgs = ctx.invoke.mock.calls.find(([verb]) => verb === "hook_requests_watch")?.[1] as { watchId: string };

    // 1. Losing Allow once vs competing Lens cancellation (HTTP 409: resolvedBy="lens", no selectedOptionId, firstWinner=false)
    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_implementer",
        sessionId: "s_implementer",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.requests.snapshot",
          agentId: "a_implementer",
          sessionId: "s_implementer",
          streamIncarnation: "inc-race",
          runtimeId: "s_implementer",
          seq: 0,
          items: [
            {
              requestId: "req-cancel-race",
              agentId: "a_implementer",
              sessionId: "s_implementer",
              runtimeId: "s_implementer",
              harness: "codex",
              createdAtMs: 1000,
              method: "session/request_permission",
              params: {
                sessionId: "s_implementer",
                toolCall: { toolCallId: "tc-cr", title: "rm -rf /tmp/x" },
                options: [
                  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                  { optionId: "reject_once", name: "Deny", kind: "reject_once" },
                ],
              },
            },
          ],
        },
      });
    });
    replyResponses.set("req-cancel-race", {
      requestId: "req-cancel-race",
      state: "settled",
      resolvedBy: "lens",
      settledAtMs: 1050,
      firstWinner: false,
    });
    const permRace = session.getSnapshot()!.waitingRequest!;
    expect(permRace.kind).toBe("permission");
    if (permRace.kind === "permission") {
      await act(async () => {
        await permRace.allowOnce?.();
      });
    }
    expect(session.getSnapshot()?.waitingRequest).toBeNull();
    expect(session.getSnapshot()?.settledNotice).toBeNull();

    // 2. Losing question accept ("yes") vs competing Lens accept ("no") (HTTP 409: selectedOptionId="accept", firstWinner=false)
    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_implementer",
        sessionId: "s_implementer",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.request",
          agentId: "a_implementer",
          sessionId: "s_implementer",
          streamIncarnation: "inc-race",
          runtimeId: "s_implementer",
          seq: 1,
          requestId: "req-q-race",
          harness: "codex",
          createdAtMs: 1100,
          method: "elicitation/create",
          params: {
            sessionId: "s_implementer",
            mode: "form",
            message: "Deploy now?",
            requestedSchema: {
              type: "object",
              properties: { choice: { type: "string", enum: ["yes", "no"] } },
            },
          },
        },
      });
    });
    replyResponses.set("req-q-race", {
      requestId: "req-q-race",
      state: "settled",
      resolvedBy: "lens",
      selectedOptionId: "accept",
      settledAtMs: 1150,
      firstWinner: false,
    });
    const qRace = session.getSnapshot()!.waitingRequest!;
    expect(qRace.kind).toBe("question");
    if (qRace.kind === "question") {
      await act(async () => {
        await qRace.answer?.("yes", false);
      });
    }
    expect(session.getSnapshot()?.waitingRequest).toBeNull();
    expect(session.getSnapshot()?.settledNotice).toBeNull();

    // 3. Missing firstWinner fails closed (never attributes local success without backend firstWinner=true)
    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_implementer",
        sessionId: "s_implementer",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.request",
          agentId: "a_implementer",
          sessionId: "s_implementer",
          streamIncarnation: "inc-race",
          runtimeId: "s_implementer",
          seq: 2,
          requestId: "req-no-flag",
          harness: "codex",
          createdAtMs: 1200,
          method: "session/request_permission",
          params: {
            sessionId: "s_implementer",
            toolCall: { toolCallId: "tc-nf", title: "git status" },
            options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
          },
        },
      });
    });
    replyResponses.set("req-no-flag", {
      requestId: "req-no-flag",
      state: "settled",
      resolvedBy: "lens",
      selectedOptionId: "allow_once",
      settledAtMs: 1250,
    });
    const noFlag = session.getSnapshot()!.waitingRequest!;
    if (noFlag.kind === "permission") {
      await act(async () => {
        await noFlag.allowOnce?.();
      });
    }
    expect(session.getSnapshot()?.waitingRequest).toBeNull();
    expect(session.getSnapshot()?.settledNotice).toBeNull();

    // 4. Winning local reply (firstWinner=true) still confirms when WS settled frame arrives before HTTP 200
    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_implementer",
        sessionId: "s_implementer",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.request",
          agentId: "a_implementer",
          sessionId: "s_implementer",
          streamIncarnation: "inc-race",
          runtimeId: "s_implementer",
          seq: 3,
          requestId: "req-ws-first",
          harness: "codex",
          createdAtMs: 1300,
          method: "session/request_permission",
          params: {
            sessionId: "s_implementer",
            toolCall: { toolCallId: "tc-wf", title: "git diff" },
            options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
          },
        },
      });
    });
    let resolveWin!: (value: unknown) => void;
    replyResponses.set(
      "req-ws-first",
      () =>
        new Promise((resolve) => {
          resolveWin = resolve;
        }),
    );
    const wsFirst = session.getSnapshot()!.waitingRequest!;
    const winPromise = wsFirst.kind === "permission" ? wsFirst.allowOnce?.() : undefined;
    act(() => {
      ctx.emitHook({
        kind: "frame",
        gatewayUrl: GATEWAY,
        agentId: "a_implementer",
        sessionId: "s_implementer",
        watchId: watchArgs.watchId,
        frame: {
          t: "acp.request.settled",
          agentId: "a_implementer",
          sessionId: "s_implementer",
          streamIncarnation: "inc-race",
          runtimeId: "s_implementer",
          seq: 4,
          requestId: "req-ws-first",
          state: "settled",
          resolvedBy: "lens",
          selectedOptionId: "allow_once",
          settledAtMs: 1350,
        },
      });
    });
    resolveWin({
      requestId: "req-ws-first",
      state: "settled",
      resolvedBy: "lens",
      selectedOptionId: "allow_once",
      settledAtMs: 1350,
      firstWinner: true,
    });
    await act(async () => {
      await winPromise;
    });
    expect(session.getSnapshot()?.settledNotice?.text).toBe("Allowed once · answered in Lens");
    unsub();
  });

  it("retains agent replies and does not let completed queueCommands, raw evidence, or bus deliveries drop them", () => {
    const ctx = setupNexusScope(makeSnapshot());
    cleanupScope = ctx.dispose;
    const laneKey = ctx.runtime.sessionLaneKey("Implementer", { agentId: "a_implementer", sessionId: "s_implementer" });
    ctx.sessionStream.bindRuntimeSession(laneKey, "s_implementer");

    // Seed real conversation with both Operator's prompt and Reviewer's reply, plus a bus delivery envelope.
    ctx.sessionStream.seed(
      laneKey,
      [
        { id: "r1", role: "operator", when: 1000, text: "Check the patch" },
        { id: "r2", role: "assistant", when: 2000, text: "Patch looks clean; PASS.", settled: true },
        {
          id: "r3",
          role: "operator",
          when: 2500,
          text: '<nexus-batch><nexus id="m_1" from="inspector" kind="agent" scope="dm" target="dm:s_implementer">Ping</nexus></nexus-batch>',
        },
      ],
      false,
    );

    // Populate 35 historical completed queueCommands + 1 active queued command.
    ctx.sessionStream.apply({
      session: "Implementer",
      laneKey,
      runtimeSessionId: "s_implementer",
      op: "queue_snapshot",
      queueRevision: 40,
      queueSequence: 40,
      commands: [
        ...Array.from({ length: 35 }, (_, idx) => ({
          commandId: `cmd-done-${idx}`,
          clientMessageId: `cid-done-${idx}`,
          sessionId: "s_implementer",
          text: `Old completed prompt ${idx}`,
          state: "completed" as const,
          createdAt: 100 + idx,
        })),
        {
          commandId: "cmd-queued-1",
          clientMessageId: "cid-queued-1",
          sessionId: "s_implementer",
          text: "Follow up question",
          state: "queued" as const,
          createdAt: 3000,
        },
      ],
    });

    const session = createNexusAgentPeekSession(
      ctx.runtime,
      "Implementer",
      { gatewayUrl: GATEWAY, agentId: "a_implementer", sessionId: "s_implementer" },
      (snapshot) => snapshot.members.find((m) => m.name === "Implementer") ?? null,
    );
    const unsub = session.subscribe(() => undefined);
    const snap = session.getSnapshot()!;
    expect(snap.messages.map((m) => ({ mine: m.mine, body: m.body }))).toEqual([
      { mine: true, body: "Check the patch" },
      { mine: false, body: "Patch looks clean; PASS." },
      { mine: true, body: "Follow up question" },
    ]);
    unsub();
  });

  it("says in a few words what a program reported, and not as the person's own message", () => {
    const ctx = setupNexusScope(makeSnapshot());
    cleanupScope = ctx.dispose;
    const laneKey = ctx.runtime.sessionLaneKey("Implementer", { agentId: "a_implementer", sessionId: "s_implementer" });
    ctx.sessionStream.bindRuntimeSession(laneKey, "s_implementer");
    ctx.sessionStream.seed(laneKey, [
      { id: "r1", role: "operator", when: 1000, text: "Is <b> closed?" },
      { id: "r2", role: "operator", when: 2000, text: TASK },
    ], false);
    const session = createNexusAgentPeekSession(
      ctx.runtime,
      "Implementer",
      { gatewayUrl: GATEWAY, agentId: "a_implementer", sessionId: "s_implementer" },
      (snapshot) => snapshot.members.find((m) => m.name === "Implementer") ?? null,
    );
    const unsub = session.subscribe(() => undefined);
    const [typed, reported] = session.getSnapshot()!.messages;
    expect(typed).toMatchObject({ mine: true, body: "Is <b> closed?" });
    expect(typed!.aside).toBeUndefined();
    expect(reported).toMatchObject({ mine: false, aside: true });
    expect(reported!.body).not.toContain("<");
    unsub();
  });

  it("keeps distinct repeat-text started sends and unconfirmed nativeQueued sends until exact submission proof", () => {
    const ctx = setupNexusScope(makeSnapshot());
    cleanupScope = ctx.dispose;
    const laneKey = ctx.runtime.sessionLaneKey("Implementer", { agentId: "a_implementer", sessionId: "s_implementer" });
    ctx.sessionStream.bindRuntimeSession(laneKey, "s_implementer");

    // Earlier prompt "continue" + Reviewer's reply already echoed in transcript rows.
    ctx.sessionStream.seed(
      laneKey,
      [
        { id: "r1", messageId: "cid-1", role: "operator", when: 1000, text: "continue" },
        { id: "r2", role: "assistant", when: 2000, text: "Finished step 1.", settled: true },
      ],
      false,
    );

    // 1) New started send with the SAME text ("continue") under a new clientMessageId.
    // 2) Completed + nativeQueued:true send still awaiting exact native submission proof.
    // 3) Terminal historical completed command (no nativeQueued) -> must stay excluded.
    ctx.sessionStream.apply({
      session: "Implementer",
      laneKey,
      runtimeSessionId: "s_implementer",
      op: "queue_snapshot",
      queueRevision: 5,
      queueSequence: 5,
      correlationCurrent: true,
      commands: [
        {
          commandId: "cmd-hist-1",
          clientMessageId: "cid-hist-1",
          sessionId: "s_implementer",
          text: "Old completed command",
          state: "completed",
          sequence: 1,
          revision: 1,
          createdAt: 500,
        },
        {
          commandId: "cmd-repeat-2",
          clientMessageId: "cid-2",
          sessionId: "s_implementer",
          text: "continue",
          state: "started",
          sequence: 4,
          revision: 4,
          correlationOwned: true,
          createdAt: 3000,
        },
        {
          commandId: "cmd-native-3",
          clientMessageId: "cid-3",
          sessionId: "s_implementer",
          text: "Held in native harness queue",
          state: "completed",
          nativeQueued: true,
          sequence: 5,
          revision: 5,
          correlationOwned: true,
          createdAt: 3500,
        },
      ],
    });

    const session = createNexusAgentPeekSession(
      ctx.runtime,
      "Implementer",
      { gatewayUrl: GATEWAY, agentId: "a_implementer", sessionId: "s_implementer" },
      (snapshot) => snapshot.members.find((m) => m.name === "Implementer") ?? null,
    );
    const unsub = session.subscribe(() => undefined);

    expect(session.getSnapshot()!.messages.map((m) => ({ mine: m.mine, body: m.body }))).toEqual([
      { mine: true, body: "continue" },
      { mine: false, body: "Finished step 1." },
      { mine: true, body: "continue" },
      { mine: true, body: "Held in native harness queue" },
    ]);

    // Once exact native submission proof arrives for cmd-native-3,
    // the queue copy retires cleanly without duplicating the message.
    ctx.sessionStream.recordNativeSubmissions(laneKey, "s_implementer", [
      {
        commandId: "cmd-native-3",
        clientMessageId: "cid-3",
        text: "Held in native harness queue",
      },
    ]);
    expect(session.getSnapshot()!.messages.map((m) => ({ mine: m.mine, body: m.body }))).toEqual([
      { mine: true, body: "continue" },
      { mine: false, body: "Finished step 1." },
      { mine: true, body: "continue" },
    ]);

    unsub();
  });

  it("filters authorKind=evidence and decodes/suppresses raw nexus.agent-hook/v1 rows", () => {
    const ctx = setupNexusScope(makeSnapshot());
    cleanupScope = ctx.dispose;
    const rawToolEvidence =
      'Saved evidence · tool_call · agent hook observation\n{"protocol":"nexus.agent-hook/v1","document":{"kind":"tool_call","data":{"id":"call_1","tool":"run_command"}}}';
    const rawTextHook = JSON.stringify({
      protocol: "nexus.agent-hook/v1",
      document: { kind: "text", data: { text: "Decoded reply mentioning T-621 and @inspector" } },
    });
    const customRuntime: NexusAgentPeekRuntime = {
      ...ctx.runtime,
      sessionConversationRows: () => [
        {
          key: "ev-kind",
          author: "Implementer",
          authorKind: "evidence",
          mine: false,
          when: 1000,
          body: "Evidence row without evidence object",
        },
        {
          key: "ev-raw-json",
          author: "Implementer",
          mine: false,
          when: 1500,
          body: rawToolEvidence,
        },
        {
          key: "hook-text",
          author: "Implementer",
          mine: false,
          when: 2000,
          body: rawTextHook,
        },
      ],
    };

    const session = createNexusAgentPeekSession(
      customRuntime,
      "Implementer",
      { gatewayUrl: GATEWAY, agentId: "a_implementer", sessionId: "s_implementer" },
      (snapshot) => snapshot.members.find((m) => m.name === "Implementer") ?? null,
    );
    const unsub = session.subscribe(() => undefined);

    expect(session.getSnapshot()!.messages.map((m) => m.body)).toEqual([
      "Decoded reply mentioning T-621 and @inspector",
    ]);

    unsub();
  });

  it("scopes remote peer peek reads, watches, quick-send, and runtime liveness by exact node on same-ID collision", async () => {
    const localMember = makeMember({ name: "Implementer", agentId: "a_shared", sessionId: "s_shared", presence: "offline" });
    const remoteMember = makeMember({
      name: "Implementer@box2",
      agentId: "a_shared",
      sessionId: "s_shared",
      presence: "online",
      remote: true,
      node: "box2",
    });
    const ctx = setupNexusScope(
      makeSnapshot({
        members: [localMember, remoteMember],
        runtimes: [
          {
            agentId: "a_shared",
            runtimeId: "s_shared",
            active: false,
            stoppedAt: 1000,
            presence: "offline",
            harness: "codex",
          },
        ],
      }),
    );
    cleanupScope = ctx.dispose;

    const sessionLaneKey = vi.fn((target: string, auth?: { agentId: string; sessionId: string; node?: string }) =>
      `${GATEWAY}\n${auth?.agentId ?? target}\n${auth?.sessionId ?? ""}\n${auth?.node ?? ""}`,
    );
    const sessionConversationRows = vi.fn(() => []);
    const customRuntime: NexusAgentPeekRuntime = {
      ...ctx.runtime,
      sessionLaneKey,
      sessionConversationRows,
    };

    const peerSession = createNexusAgentPeekSession(
      customRuntime,
      "Implementer@box2",
      { gatewayUrl: GATEWAY, agentId: "a_shared", sessionId: "s_shared", node: "box2" },
      (snapshot) => snapshot.members.find((m) => m.name === "Implementer@box2") ?? null,
    );
    const unsub = peerSession.subscribe(() => undefined);
    const snap = peerSession.getSnapshot()!;
    expect(snap.state).toBe("online");
    expect(snap.canSend).toBe(true);

    await snap.send!("ping box2");
    expect(ctx.send).toHaveBeenCalledWith("session", "Implementer@box2", "ping box2", {
      sessionAuthority: { gatewayUrl: GATEWAY, agentId: "a_shared", sessionId: "s_shared", node: "box2" },
    });
    expect(ctx.retainSessionObserver).toHaveBeenCalledWith("Implementer@box2", "s_shared", {
      gatewayUrl: GATEWAY,
      agentId: "a_shared",
      sessionId: "s_shared",
      node: "box2",
    });
    expect(ctx.bootstrapSession).toHaveBeenCalledWith("Implementer@box2", "s_shared", true, {
      gatewayUrl: GATEWAY,
      agentId: "a_shared",
      sessionId: "s_shared",
      node: "box2",
    });
    expect(sessionLaneKey).toHaveBeenCalledWith("Implementer@box2", {
      gatewayUrl: GATEWAY,
      agentId: "a_shared",
      sessionId: "s_shared",
      node: "box2",
    });
    expect(sessionConversationRows).toHaveBeenCalledWith("Implementer@box2", "Principal", {
      gatewayUrl: GATEWAY,
      agentId: "a_shared",
      sessionId: "s_shared",
      node: "box2",
    });

    // A node-less local authority refuses to read or mutate a remote peer member.
    const mismatchedLocal = createNexusAgentPeekSession(
      customRuntime,
      "Implementer@box2",
      { gatewayUrl: GATEWAY, agentId: "a_shared", sessionId: "s_shared" },
      (snapshot) => snapshot.members.find((m) => m.name === "Implementer@box2") ?? null,
    );
    expect(mismatchedLocal.getSnapshot()).toBeNull();
    unsub();
  });
});
