// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LensRuntimeProvider,
  createTestRuntime,
  type LensRuntimeContract,
} from "@/runtime";
import { useEgregoreSessionChatPane } from "./useEgregoreSessionChatPane";
import { useOperatorShellCwd } from "@/ui/terminal/useLocalShellCwd";
import { RUNTIME_AGENT_TURN_REFRESH_EVENT } from "@/stores/session/sessions/runtime/turnStatusEvents";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import {
  ingestControlRequest,
  ingestControlResolved,
} from "@/stores/controlRequests/controlRequests";

type ListenSessionAguiChannelMock = (
  sessionId: string,
  agentId: string | null | undefined,
  handler: (payload: string) => void,
) => Promise<() => void>;

const { listenSessionAguiChannel, loadSessionEventChatMessages } = vi.hoisted(() => ({
  listenSessionAguiChannel: vi.fn<ListenSessionAguiChannelMock>(
    async () => () => {},
  ),
  loadSessionEventChatMessages: vi.fn(async () => []),
}));

vi.mock("@/stores/session/sessions/runtime/stream", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/stores/session/sessions/runtime/stream")
    >();
  return {
    ...actual,
    loadSessionEventChatMessages,
  };
});

vi.mock("@/runtime/agui/channels", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/runtime/agui/channels")>(),
  listenSessionAguiChannel,
}));

beforeEach(() => {
  listenSessionAguiChannel.mockClear();
  listenSessionAguiChannel.mockResolvedValue(() => {});
  loadSessionEventChatMessages.mockClear();
  loadSessionEventChatMessages.mockResolvedValue([]);
});
afterEach(() => vi.unstubAllGlobals());

function aguiFrame(events: readonly Record<string, unknown>[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("useEgregoreSessionChatPane", () => {
  it("puts only the verified directory of this bound visit on the Shell identity", async () => {
    type Details = Awaited<ReturnType<LensRuntimeContract["sessions"]["getDetails"]>>;
    const lateA = deferred<Details>();
    const wrongB = deferred<Details>();
    const exactC = deferred<Details>();
    const ids = ["bound-a", "bound-b", "bound-c"];
    const list = vi.fn(async () => ({
      current_session_id: null,
      sessions: ids.map(id => ({
        id, title: id, provider: "egregore", scaffolds: [], created_at: 0,
        updated_at: 0, is_current: false, project_id: null,
      })),
    }));
    const getDetails = vi.fn((id?: string | null) =>
      id === "bound-a" ? lateA.promise : id === "bound-b" ? wrongB.promise : exactC.promise);
    const runtime = createTestRuntime({
      sessions: { list, getDetails } as unknown as LensRuntimeContract["sessions"],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );
    const { result, rerender } = renderHook(
      ({ sessionId }) => useEgregoreSessionChatPane({
        binding: { resolverId: "egregore.session", target: { sessionId } },
        paneId: "side",
        title: "Side",
      }),
      { initialProps: { sessionId: "bound-a" }, wrapper },
    );
    await waitFor(() => expect(getDetails).toHaveBeenCalledWith("bound-a"));
    const retryRetiredA = result.current.core.identity.operatorSession?.retryLocalSessionFolder;
    expect(retryRetiredA).toBeTypeOf("function");
    rerender({ sessionId: "bound-b" });
    await waitFor(() => expect(getDetails).toHaveBeenCalledWith("bound-b"));
    await act(async () => {
      retryRetiredA?.();
      lateA.resolve({ exists: true, session_id: "bound-a", directory: "/lens/sessions/bound-a" });
      wrongB.resolve({ exists: true, session_id: "another", directory: "/lens/sessions/bound-b" });
    });
    expect(result.current.core.identity.operatorSession).toMatchObject({ kind: "native", sessionId: "bound-b" });
    expect(result.current.core.identity.operatorSession?.localSessionFolder).toBeUndefined();
    rerender({ sessionId: "bound-c" });
    await waitFor(() => expect(getDetails).toHaveBeenCalledWith("bound-c"));
    await act(async () => {
      exactC.resolve({ exists: true, session_id: "bound-c", directory: "/lens/sessions/bound-c" });
    });
    expect(result.current.core.identity).toMatchObject({
      projectId: null,
      operatorSession: { kind: "native", sessionId: "bound-c", localSessionFolder: "/lens/sessions/bound-c" },
    });
    expect(getDetails.mock.calls).toEqual([["bound-a"], ["bound-b"], ["bound-c"]]);
  });

  it.each([null, "empty-project"])(
    "retries exact native details after a failed folder lookup (project %s)",
    async (projectId) => {
      const id = "bound-retry";
      const list = vi.fn(async () => ({
        current_session_id: null,
        sessions: [{ id, project_id: projectId, title: id, provider: "egregore", scaffolds: [],
          created_at: 0, updated_at: 0, is_current: false }],
      }));
      const getDetails = vi.fn()
        .mockRejectedValueOnce(new Error("session details unavailable"))
        .mockResolvedValueOnce({ exists: true, session_id: id, directory: `/lens/sessions/${id}` });
      const getProject = vi.fn(async (id: string) => ({ project: { id }, resources: [] }));
      const runtime = createTestRuntime({
        sessions: { list, getDetails } as unknown as LensRuntimeContract["sessions"],
        projects: { get: getProject } as unknown as LensRuntimeContract["projects"],
      });
      const wrapper = ({ children }: { children: ReactNode }) => (
        <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
      );
      const { result } = renderHook(() => {
        const { core: { identity } } = useEgregoreSessionChatPane({
          binding: { resolverId: "egregore.session", target: { sessionId: id } },
          paneId: "side",
          title: "Side",
        });
        return useOperatorShellCwd(
          null, identity.projectId, identity.operatorSession?.localSessionFolder,
          identity.operatorSession?.retryLocalSessionFolder,
        );
      }, { wrapper });
      await waitFor(() => expect(getDetails).toHaveBeenCalledExactlyOnceWith(id));
      await waitFor(() => expect(result.current.status).toBe("failed"));
      if (result.current.status !== "failed") throw new Error("Expected a retryable details failure");
      const retry = result.current.retry;
      await act(async () => { retry(); });
      await waitFor(() => expect(result.current).toMatchObject({
        status: "ready", cwd: `/lens/sessions/${id}`,
      }));
      expect(getDetails.mock.calls).toEqual([[id], [id]]);
      expect(getProject.mock.calls.flat().every((id) => id === projectId)).toBe(true);
      if (!projectId) expect(getProject).not.toHaveBeenCalled();
    },
  );

  it("submits to the bound session without relying on global selection", async () => {
    const sendMessage = vi.fn(async () => ({ task_id: "task-1" }));
    const runtime = createTestRuntime({
      chat: {
        sendMessage,
        stopSend: vi.fn(),
      } as unknown as LensRuntimeContract["chat"],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );

    const { result } = renderHook(
      () =>
        useEgregoreSessionChatPane({
          binding: {
            resolverId: "egregore.session",
            target: { sessionId: "s_side" },
            bindingRef: {
              subject: {
                kind: "egregore.session",
                id: "s_side",
                label: "Side",
              },
              title: "Side",
            },
          },
          paneId: "pane-side",
          title: "Side",
        }),
      { wrapper },
    );

    expect(result.current.core.identity.chatBinding).toEqual({
      resolverId: "egregore.session",
      target: { sessionId: "s_side" },
      bindingRef: {
        subject: {
          kind: "egregore.session",
          id: "s_side",
          label: "Side",
        },
        title: "Side",
      },
    });
    expect(result.current.core.identity.sessionId).toBe("s_side");
    expect(result.current.core.identity.operatorSession).toEqual({ kind: "native", sessionId: "s_side" });
    expect(result.current.core.identity.projectId).toBeUndefined();

    await act(async () => {
      await result.current.core.composer.submit({
        text: "hello",
        mode: "stream",
      });
    });

    expect(sendMessage).toHaveBeenCalledWith(
      "hello",
      "stream",
      "s_side",
      undefined,
      undefined,
      [],
    );
  });

  it("never carries project metadata between bound visits and recognizes a projectless agent session", async () => {
    type Roster = Awaited<ReturnType<LensRuntimeContract["sessions"]["list"]>>;
    const first = deferred<Roster>();
    const second = deferred<Roster>();
    const preReassignment = deferred<Roster>();
    const reassigned = deferred<Roster>();
    const list = vi.fn<() => Promise<Roster>>()
      .mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(preReassignment.promise)
      .mockReturnValueOnce(reassigned.promise);
    let deliverGlobalFrame!: (payload: string) => void;
    vi.stubGlobal("lensElectron", {
      on: (channel: string, listener: typeof deliverGlobalFrame) => {
        if (channel === "agui") deliverGlobalFrame = listener;
        return () => {};
      },
    });
    const emitChange = (name: string, value: Record<string, unknown>) =>
      deliverGlobalFrame(aguiFrame([{ type: "CUSTOM", name, value }]));
    const runtime = createTestRuntime({
      sessions: { list } as unknown as LensRuntimeContract["sessions"],
    });
    const wrapper = ({ children }: { children: ReactNode }) => {
      useGlobalAguiBridge();
      return <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>;
    };
    const { result, rerender } = renderHook(
      ({ sessionId }) => useEgregoreSessionChatPane({
        binding: {
          resolverId: "egregore.session",
          target: { sessionId, agentId: "per-agent-bound-view" },
        },
        paneId: "side",
        title: "Side",
      }),
      { initialProps: { sessionId: "bound-before" }, wrapper },
    );
    function row(id: string, project_id: string | null) {
      return {
        id, title: id, provider: "egregore", scaffolds: [],
        created_at: 0, updated_at: 0, is_current: false, is_running: true, project_id,
      };
    }
    await act(async () => { first.resolve({ sessions: [row("bound-before", "old-project")], current_session_id: null }); });
    expect(result.current.core.identity.projectId).toBe("old-project");
    expect(result.current.core.lifecycle.inFlight).toBe(false);

    rerender({ sessionId: "bound-after" });
    expect(result.current.core.identity.operatorSession).toEqual({ kind: "native", sessionId: "bound-after" });
    expect(result.current.core.identity.projectId).toBeUndefined();
    await act(async () => {
      second.resolve({
        sessions: [row("bound-before", "old-project"), row("bound-after", null)],
        current_session_id: "bound-before",
      });
    });
    expect(result.current.core.identity.projectId).toBeNull();
    expect(result.current.core.lifecycle.inFlight).toBe(false);

    act(() => {
      emitChange("projects_changed", { session_id: "bound-before", project_id: "elsewhere", session_project_set: true });
      emitChange("projects_changed", { session_id: "bound-after", project_id: "unrelated-operation" });
    });
    expect(list).toHaveBeenCalledTimes(2);
    act(() => emitChange("sessions_changed", { id: "bound-after" }));
    expect(list).toHaveBeenCalledTimes(3);
    const oldProof = result.current.core.identity.operatorSession;
    if (oldProof?.kind !== "native") throw new Error("Expected native project proof");
    expect(oldProof.projectIsCurrent?.()).toBe(true);
    act(() => {
      emitChange("projects_changed", { session_id: "bound-after", project_id: "reassigned-project", session_project_set: true });
      expect(oldProof.projectIsCurrent?.()).toBe(false);
    });
    expect(list).toHaveBeenCalledTimes(4);
    expect(result.current.core.identity.projectId).toBeUndefined();
    await act(async () => preReassignment.resolve({
      sessions: [row("bound-after", "retired-project")], current_session_id: null,
    }));
    expect(result.current.core.identity.projectId).toBeUndefined();
    await act(async () => reassigned.resolve({
      sessions: [row("bound-after", "reassigned-project")], current_session_id: null,
    }));
    expect(result.current.core.identity.projectId).toBe("reassigned-project");
    const newProof = result.current.core.identity.operatorSession;
    if (newProof?.kind !== "native") throw new Error("Expected native project proof");
    expect(newProof.projectIsCurrent?.()).toBe(true);
    expect(oldProof.projectIsCurrent?.()).toBe(false);
  });

  it("does not publish a retired native transcript into another bound Shell's chat", async () => {
    const first = deferred<ReturnType<typeof pactMessagePage>>();
    const getPactStream = vi.fn((id: string) => id === "old-shell"
      ? first.promise
      : Promise.resolve(pactMessagePage(id, "main", [2], false)));
    const runtime = createTestRuntime({
      sessions: { getPactStream } as unknown as LensRuntimeContract["sessions"],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );
    const { result, rerender } = renderHook(
      ({ sessionId }) => useEgregoreSessionChatPane({
        binding: { resolverId: "egregore.session", target: { sessionId } },
        paneId: "reused-pane",
        title: "Side",
      }),
      { initialProps: { sessionId: "old-shell" }, wrapper },
    );
    await waitFor(() => expect(getPactStream.mock.calls[0]?.[0]).toBe("old-shell"));
    rerender({ sessionId: "new-shell" });
    await waitFor(() => expect(result.current.core.transcript.messages.map((row) => row.content)).toEqual(["message 2"]));
    await act(async () => first.resolve(pactMessagePage("old-shell", "main", [1], false)));
    expect(result.current.core.identity.operatorSession?.sessionId).toBe("new-shell");
    expect(result.current.core.transcript.messages.map((row) => row.content)).toEqual(["message 2"]);
  });

  it("declares image attachments available for pane-scoped egregore session chat", () => {
    const runtime = createTestRuntime({
      chat: {
        sendMessage: vi.fn(),
        stopSend: vi.fn(),
      } as unknown as LensRuntimeContract["chat"],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );

    const { result } = renderHook(
      () =>
        useEgregoreSessionChatPane({
          binding: {
            resolverId: "egregore.session",
            target: { sessionId: "s_side" },
          },
          paneId: "pane-side",
          title: "Side",
        }),
      { wrapper },
    );

    expect(result.current.addOns.attachments).toMatchObject({
      available: true,
      kinds: ["image", "file"],
    });
  });

  it("forwards attachments to the bound session", async () => {
    const sendMessage = vi.fn(async () => ({ task_id: "task-1" }));
    const runtime = createTestRuntime({
      chat: {
        sendMessage,
        stopSend: vi.fn(),
      } as unknown as LensRuntimeContract["chat"],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );

    const { result } = renderHook(
      () =>
        useEgregoreSessionChatPane({
          binding: {
            resolverId: "egregore.session",
            target: { sessionId: "s_side" },
          },
          paneId: "pane-side",
          title: "Side",
        }),
      { wrapper },
    );

    const attachments = [
      {
        media_kind: "image" as const,
        mime_type: "image/png",
        path: "/tmp/cat.png",
      },
    ];

    await act(async () => {
      await result.current.core.composer.submit({
        text: "hello",
        mode: "stream",
        attachments,
      });
    });

    expect(sendMessage).toHaveBeenCalledWith(
      "hello",
      "stream",
      "s_side",
      undefined,
      undefined,
      attachments,
    );
  });

  it("forwards attachment-only submits to the bound session", async () => {
    const sendMessage = vi.fn(async () => ({ task_id: "task-1" }));
    const runtime = createTestRuntime({
      chat: {
        sendMessage,
        stopSend: vi.fn(),
      } as unknown as LensRuntimeContract["chat"],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );

    const { result } = renderHook(
      () =>
        useEgregoreSessionChatPane({
          binding: {
            resolverId: "egregore.session",
            target: { sessionId: "s_side" },
          },
          paneId: "pane-side",
          title: "Side",
        }),
      { wrapper },
    );

    const attachments = [
      {
        media_kind: "image" as const,
        mime_type: "image/png",
        path: "/tmp/cat.png",
      },
    ];

    await act(async () => {
      await result.current.core.composer.submit({
        text: "",
        mode: "stream",
        attachments,
      });
    });

    expect(sendMessage).toHaveBeenCalledWith(
      "",
      "stream",
      "s_side",
      undefined,
      undefined,
      attachments,
    );
  });

  it("binds side surfaces to a session and non-main agent channel", () => {
    const runtime = createTestRuntime({
      chat: {
        sendMessage: vi.fn(),
        stopSend: vi.fn(),
      } as unknown as LensRuntimeContract["chat"],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );

    const { result } = renderHook(
      () =>
        useEgregoreSessionChatPane({
          binding: {
            resolverId: "egregore.session",
            target: { sessionId: "s_side", agentId: "sub-1234" },
          },
          paneId: "pane-side",
          title: "Subagent",
        }),
      { wrapper },
    );

    expect(result.current.core.identity.sessionId).toBe("s_side");
    expect(result.current.core.identity.agentId).toBe("sub-1234");
    expect(listenSessionAguiChannel).toHaveBeenCalledWith(
      "s_side",
      "sub-1234",
      expect.any(Function),
    );
  });

  it("live-renders text from the bound non-main agent AG-UI channel", async () => {
    let channelHandler: ((payload: string) => void) | null = null;
    listenSessionAguiChannel.mockImplementation(
      async (
        _sessionId: string,
        _agentId: string | null | undefined,
        handler: (payload: string) => void,
      ) => {
        channelHandler = handler;
        return () => {};
      },
    );
    const runtime = createTestRuntime({
      chat: {
        sendMessage: vi.fn(),
        stopSend: vi.fn(),
      } as unknown as LensRuntimeContract["chat"],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );

    const { result } = renderHook(
      () =>
        useEgregoreSessionChatPane({
          binding: {
            resolverId: "egregore.session",
            target: { sessionId: "s_side", agentId: "sub-1234" },
          },
          paneId: "pane-side",
          title: "Subagent",
        }),
      { wrapper },
    );

    await waitFor(() => expect(channelHandler).not.toBeNull());
    loadSessionEventChatMessages.mockClear();
    act(() => {
      channelHandler?.(
        aguiFrame([
          { type: "RUN_STARTED", runId: "run-1" },
          { type: "TEXT_MESSAGE_START", messageId: "msg-1" },
          { type: "TEXT_MESSAGE_CONTENT", messageId: "msg-1", delta: "hello" },
          { type: "RUN_FINISHED", runId: "run-1" },
        ]),
      );
    });

    expect(result.current.core.transcript.messages).toMatchObject([
      { role: "assistant", content: "hello" },
    ]);
    expect(result.current.core.lifecycle.inFlight).toBe(false);
    expect(loadSessionEventChatMessages).not.toHaveBeenCalled();
  });

  it("does not hydrate non-main terminal turn facts from the main session transcript", async () => {
    const runtime = createTestRuntime({
      chat: {
        sendMessage: vi.fn(),
        stopSend: vi.fn(),
      } as unknown as LensRuntimeContract["chat"],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );

    renderHook(
      () =>
        useEgregoreSessionChatPane({
          binding: {
            resolverId: "egregore.session",
            target: { sessionId: "s_side", agentId: "sub-1234" },
          },
          paneId: "pane-side",
          title: "Subagent",
        }),
      { wrapper },
    );

    loadSessionEventChatMessages.mockClear();
    act(() => {
      window.dispatchEvent(
        new CustomEvent(RUNTIME_AGENT_TURN_REFRESH_EVENT, {
          detail: {
            sessionId: "s_side",
            agentId: "sub-1234",
          },
        }),
      );
    });

    expect(loadSessionEventChatMessages).not.toHaveBeenCalled();
  });

  it("hydrates durable non-main agents from their scoped PACT branch", async () => {
    const getPactStream = vi.fn(async () => ({
      schema: "pact.stream.v1",
      session_id: "s_side",
      branch_id: "sub-1234",
      surface: "chat",
      direction: "before",
      anchor: {},
      cursors: {},
      rows: [
        {
          row_id: "chat:message:m1",
          seq: 1,
          kind: "message",
          payload: {
            message: {
              id: "m1",
              role: "assistant",
              content: "durable branch reply",
              timestamp: 10,
            },
          },
          created_at_ms: 10,
          updated_at_ms: 10,
        },
      ],
      has_before: false,
      has_after: false,
    }));
    const runtime = createTestRuntime({
      chat: {
        sendMessage: vi.fn(),
        stopSend: vi.fn(),
      } as unknown as LensRuntimeContract["chat"],
      sessions: {
        getPactStream,
      } as unknown as LensRuntimeContract["sessions"],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );

    const { result } = renderHook(
      () =>
        useEgregoreSessionChatPane({
          binding: {
            resolverId: "egregore.session",
            target: { sessionId: "s_side", agentId: "sub-1234" },
            metadata: { transcriptDurability: "durable" },
          },
          paneId: "pane-side",
          title: "Subagent",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.core.transcript.messages).toMatchObject([
        { role: "assistant", content: "durable branch reply" },
      ]);
    });
    expect(getPactStream).toHaveBeenCalledWith("s_side", {
      mode: "activity_surface",
      direction: "before",
      limit: 80,
      agent_id: "sub-1234",
      anchor_row_id: null,
      anchor_seq: null,
    });
    expect(loadSessionEventChatMessages).not.toHaveBeenCalled();
  });

  it("paginates a durable child branch from its cached before cursor", async () => {
    const getPactStream = vi
      .fn()
      .mockResolvedValueOnce(pactMessagePage("s_side", "sub-1234", [2], true))
      .mockResolvedValueOnce(pactMessagePage("s_side", "sub-1234", [1], false));
    const runtime = createTestRuntime({
      chat: {
        sendMessage: vi.fn(),
        stopSend: vi.fn(),
      } as unknown as LensRuntimeContract["chat"],
      sessions: {
        getPactStream,
      } as unknown as LensRuntimeContract["sessions"],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );
    const { result } = renderHook(
      () =>
        useEgregoreSessionChatPane({
          binding: {
            resolverId: "egregore.session",
            target: { sessionId: "s_side", agentId: "sub-1234" },
            metadata: { transcriptDurability: "durable" },
          },
          paneId: "pane-side",
          title: "Subagent",
        }),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.core.transcript.messages.map((row) => row.id)).toEqual([
        "m2",
      ]);
    });
    expect(result.current.core.transcript.pagination?.hasBefore).toBe(true);

    await act(async () => {
      await result.current.core.transcript.pagination?.loadBefore();
    });

    expect(result.current.core.transcript.messages.map((row) => row.id)).toEqual([
      "m1",
      "m2",
    ]);
    expect(getPactStream).toHaveBeenLastCalledWith(
      "s_side",
      expect.objectContaining({
        agent_id: "sub-1234",
        anchor_row_id: "turn-2",
        anchor_seq: 2,
        direction: "before",
        limit: 80,
      }),
    );
  });

  it("paints a remounted durable lane from cache before its after-cursor repair", async () => {
    const getPactStream = vi
      .fn()
      .mockResolvedValueOnce(pactMessagePage("s_side", "sub-1234", [1], false))
      .mockResolvedValueOnce(pactMessagePage("s_side", "sub-1234", [], false));
    const runtime = createTestRuntime({
      chat: {
        sendMessage: vi.fn(),
        stopSend: vi.fn(),
      } as unknown as LensRuntimeContract["chat"],
      sessions: {
        getPactStream,
      } as unknown as LensRuntimeContract["sessions"],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );
    const binding = {
      resolverId: "egregore.session" as const,
      target: { sessionId: "s_side", agentId: "sub-1234" },
      metadata: { transcriptDurability: "durable" },
    };
    const first = renderHook(
      () =>
        useEgregoreSessionChatPane({ binding, paneId: "pane-side", title: "Subagent" }),
      { wrapper },
    );
    await waitFor(() => {
      expect(first.result.current.core.transcript.messages[0]?.id).toBe("m1");
    });
    first.unmount();

    const second = renderHook(
      () =>
        useEgregoreSessionChatPane({ binding, paneId: "pane-side", title: "Subagent" }),
      { wrapper },
    );

    expect(second.result.current.core.transcript.messages[0]?.id).toBe("m1");
    await waitFor(() => expect(getPactStream).toHaveBeenCalledTimes(2));
    expect(getPactStream).toHaveBeenLastCalledWith(
      "s_side",
      expect.objectContaining({
        anchor_row_id: "turn-1",
        anchor_seq: 1,
        direction: "after",
      }),
    );
  });

  it("keeps ephemeral non-main agents live-only on cold mount", async () => {
    const getPactStream = vi.fn(async () => {
      throw new Error("ephemeral lanes must not read durable PACT");
    });
    const runtime = createTestRuntime({
      chat: {
        sendMessage: vi.fn(),
        stopSend: vi.fn(),
      } as unknown as LensRuntimeContract["chat"],
      sessions: {
        getPactStream,
      } as unknown as LensRuntimeContract["sessions"],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );

    const { result } = renderHook(
      () =>
        useEgregoreSessionChatPane({
          binding: {
            resolverId: "egregore.session",
            target: { sessionId: "s_side", agentId: "pager" },
            metadata: { transcriptDurability: "ephemeral" },
          },
          paneId: "pane-side",
          title: "Pager",
        }),
      { wrapper },
    );

    await waitFor(() => expect(listenSessionAguiChannel).toHaveBeenCalled());
    expect(result.current.core.transcript.messages).toEqual([]);
    expect(getPactStream).not.toHaveBeenCalled();
    expect(loadSessionEventChatMessages).not.toHaveBeenCalled();
  });

  it("projects exact-session control requests and settled notices while keeping queue and profile unavailable", async () => {
    const respondControl = vi.fn(async () => ({ success: true }));
    const runtime = createTestRuntime({
      chat: {
        sendMessage: vi.fn(),
        stopSend: vi.fn(),
        respondControl,
      } as unknown as LensRuntimeContract["chat"],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );

    act(() => {
      ingestControlRequest({
        request_id: "req-foreign",
        session_id: "s_other",
        purpose: "task_wait",
        target_id: "t-foreign",
        allowed_actions: ["wait"],
        metadata: { command: "foreign cmd" },
      });
      ingestControlRequest({
        request_id: "req-own",
        session_id: "s_exact",
        purpose: "task_wait",
        target_id: "t-own",
        allowed_actions: ["wait", "cancel"],
        metadata: { command: "own cmd" },
      });
    });

    const { result } = renderHook(
      () =>
        useEgregoreSessionChatPane({
          binding: {
            resolverId: "egregore.session",
            target: { sessionId: "s_exact" },
          },
          paneId: "pane-exact",
          title: "Exact",
        }),
      { wrapper },
    );

    expect(result.current.addOns.queue.available).toBe(false);
    expect(result.current.addOns.profile.available).toBe(false);
    expect(result.current.addOns.controlRequests.available).toBe(true);
    if (!result.current.addOns.controlRequests.available) return;

    expect(result.current.addOns.controlRequests.requests).toHaveLength(1);
    const ownRequest = result.current.addOns.controlRequests.requests[0]!;
    expect(ownRequest.id).toBe("req-own");

    await act(async () => {
      await ownRequest.respond("wait");
    });

    expect(respondControl).toHaveBeenCalledWith("req-own", "wait", {
      session_id: "s_exact",
    });
    expect(result.current.addOns.controlRequests.available).toBe(true);
    if (result.current.addOns.controlRequests.available) {
      expect(result.current.addOns.controlRequests.requests).toEqual([]);
      expect(result.current.addOns.controlRequests.settledNotice?.state).toBe(
        "lens",
      );
    }

    act(() => {
      ingestControlResolved({
        request_id: "req-foreign",
        action: "wait",
        source: "user",
        success: true,
      });
    });
  });

  it("hydrates already-running turn state from initialRunning, sessions.list, and sessions_changed", async () => {
    let sessionsChangedHandler:
      | ((payload: { id?: string | null; running?: boolean }) => void)
      | null = null;
    const listSessions = vi.fn(async () => ({
      sessions: [
        {
          id: "s_running",
          title: "Running",
          created_at: 1,
          updated_at: 2,
          message_count: 1,
          is_current: false,
          is_running: true,
        },
      ],
      current_session_id: "s_other",
    }));
    const runtime = createTestRuntime({
      chat: {
        sendMessage: vi.fn(),
        stopSend: vi.fn(),
      } as unknown as LensRuntimeContract["chat"],
      sessions: {
        list: listSessions,
        getPactStream: vi.fn(async () =>
          pactMessagePage("s_running", "main", [], false),
        ),
      } as unknown as LensRuntimeContract["sessions"],
      events: {
        ...createTestRuntime().events,
        subscribe: vi.fn(async (event: string, handler: unknown) => {
          if (event === "sessions_changed") {
            sessionsChangedHandler = handler as (payload: {
              id?: string | null;
              running?: boolean;
            }) => void;
          }
          return () => {};
        }),
      },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );

    const { result } = renderHook(
      () =>
        useEgregoreSessionChatPane({
          binding: {
            resolverId: "egregore.session",
            target: { sessionId: "s_running" },
          },
          paneId: "pane-running",
          title: "Running",
          initialRunning: false,
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.core.lifecycle.inFlight).toBe(true);
    });
    expect(result.current.core.lifecycle.status).toBe("running");
    expect(result.current.core.lifecycle.activeSessionMeta?.id).toBe(
      "s_running",
    );

    act(() => {
      sessionsChangedHandler?.({ id: "s_other", running: false });
    });
    expect(result.current.core.lifecycle.inFlight).toBe(true);

    listSessions.mockResolvedValueOnce({
      sessions: [
        {
          id: "s_running",
          title: "Running",
          created_at: 1,
          updated_at: 3,
          message_count: 2,
          is_current: false,
          is_running: false,
        },
      ],
      current_session_id: "s_other",
    });
    act(() => {
      sessionsChangedHandler?.({ id: "s_running", running: false });
    });
    await waitFor(() => {
      expect(result.current.core.lifecycle.inFlight).toBe(false);
    });
  });

  it("isolates rejected sends from clearing a switched running session or a newer authoritative run on the same session", async () => {
    let rejectSendA: ((error: Error) => void) | null = null;
    const sendMessage = vi.fn(
      () =>
        new Promise<{ task_id: string }>((_resolve, reject) => {
          rejectSendA = reject;
        }),
    );
    const channelHandlers = new Map<string, (payload: string) => void>();
    listenSessionAguiChannel.mockImplementation(
      async (
        sessionId: string,
        _agentId: string | null | undefined,
        handler: (payload: string) => void,
      ) => {
        channelHandlers.set(sessionId, handler);
        return () => {
          if (channelHandlers.get(sessionId) === handler) {
            channelHandlers.delete(sessionId);
          }
        };
      },
    );
    const listSessions = vi.fn(async () => ({
      sessions: [
        {
          id: "session-a",
          title: "Session A",
          created_at: 1,
          updated_at: 1,
          message_count: 1,
          is_current: false,
          is_running: false,
        },
        {
          id: "session-b",
          title: "Session B",
          created_at: 1,
          updated_at: 2,
          message_count: 2,
          is_current: false,
          is_running: true,
        },
      ],
      current_session_id: "session-main",
    }));
    const runtime = createTestRuntime({
      chat: {
        sendMessage,
        stopSend: vi.fn(),
      } as unknown as LensRuntimeContract["chat"],
      sessions: {
        list: listSessions,
        getPactStream: vi.fn(async (sid: string) =>
          pactMessagePage(sid, "main", [], false),
        ),
      } as unknown as LensRuntimeContract["sessions"],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );

    // Part 1: Rejected send on Session A must NEVER clear Session B's Working/Stop state.
    const { result, rerender } = renderHook(
      ({
        sessionId,
        initialRunning,
      }: {
        sessionId: string;
        initialRunning: boolean;
      }) =>
        useEgregoreSessionChatPane({
          binding: {
            resolverId: "egregore.session",
            target: { sessionId },
          },
          paneId: "pane-multiplex",
          title: sessionId,
          initialRunning,
        }),
      {
        wrapper,
        initialProps: { sessionId: "session-a", initialRunning: false },
      },
    );

    await waitFor(() => {
      expect(result.current.core.lifecycle.activeSessionMeta?.id).toBe(
        "session-a",
      );
    });
    expect(result.current.core.lifecycle.inFlight).toBe(false);

    let pendingSubmitA: Promise<void> | null = null;
    act(() => {
      pendingSubmitA = Promise.resolve(
        result.current.core.composer.submit({
          text: "slow send on A",
          mode: "stream",
        }),
      ).catch(() => {});
    });
    expect(result.current.core.lifecycle.inFlight).toBe(true);

    // Switch the same multiplex pane to already-running Session B.
    rerender({ sessionId: "session-b", initialRunning: true });
    await waitFor(() => {
      expect(result.current.core.identity.sessionId).toBe("session-b");
      expect(result.current.core.lifecycle.inFlight).toBe(true);
    });

    // Now reject Session A's earlier send — Session B must stay Working.
    await act(async () => {
      rejectSendA?.(new Error("transport failed on A"));
      await pendingSubmitA;
    });
    expect(result.current.core.identity.sessionId).toBe("session-b");
    expect(result.current.core.lifecycle.inFlight).toBe(true);
    expect(result.current.core.lifecycle.status).toBe("running");

    // Part 2: On the same Session A, a newer authoritative RUN_STARTED must NEVER be cleared by an earlier rejected send.
    rerender({ sessionId: "session-a", initialRunning: false });
    await waitFor(() => {
      expect(result.current.core.identity.sessionId).toBe("session-a");
      expect(result.current.core.lifecycle.inFlight).toBe(false);
      expect(channelHandlers.has("session-a")).toBe(true);
    });

    rejectSendA = null;
    let pendingSameSessionSubmit: Promise<void> | null = null;
    act(() => {
      pendingSameSessionSubmit = Promise.resolve(
        result.current.core.composer.submit({
          text: "earlier send on A",
          mode: "stream",
        }),
      ).catch(() => {});
    });
    expect(result.current.core.lifecycle.inFlight).toBe(true);

    // Authoritative AG-UI RUN_STARTED arrives on Session A before the earlier send rejects.
    act(() => {
      channelHandlers
        .get("session-a")
        ?.(aguiFrame([{ type: "RUN_STARTED", runId: "run-newer" }]));
    });
    expect(result.current.core.lifecycle.inFlight).toBe(true);

    await act(async () => {
      rejectSendA?.(new Error("stale send rejected"));
      await pendingSameSessionSubmit;
    });
    expect(result.current.core.lifecycle.inFlight).toBe(true);
    expect(result.current.core.lifecycle.status).toBe("running");

    // Normal rejection on Session A with no newer run still rolls back inFlight cleanly.
    act(() => {
      channelHandlers
        .get("session-a")
        ?.(aguiFrame([{ type: "RUN_FINISHED", runId: "run-newer" }]));
    });
    expect(result.current.core.lifecycle.inFlight).toBe(false);

    rejectSendA = null;
    let pendingNormalReject: Promise<void> | null = null;
    act(() => {
      pendingNormalReject = Promise.resolve(
        result.current.core.composer.submit({
          text: "ordinary failing send",
          mode: "stream",
        }),
      ).catch(() => {});
    });
    expect(result.current.core.lifecycle.inFlight).toBe(true);
    await act(async () => {
      rejectSendA?.(new Error("immediate send error"));
      await pendingNormalReject;
    });
    expect(result.current.core.lifecycle.inFlight).toBe(false);
  });

  it("reconciles running state and metadata on the production lens:sessions-refresh event and ignores foreign sessions", async () => {
    let currentSessions = [
      {
        id: "session-a",
        title: "Before Refresh",
        created_at: 1,
        updated_at: 1,
        message_count: 1,
        is_current: false,
        is_running: false,
      },
    ];
    const listSessions = vi.fn(async () => ({
      sessions: currentSessions,
      current_session_id: "session-other",
    }));
    const runtime = createTestRuntime({
      chat: {
        sendMessage: vi.fn(),
        stopSend: vi.fn(),
      } as unknown as LensRuntimeContract["chat"],
      sessions: {
        list: listSessions,
        getPactStream: vi.fn(async () =>
          pactMessagePage("session-a", "main", [], false),
        ),
      } as unknown as LensRuntimeContract["sessions"],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );

    const { result } = renderHook(
      () =>
        useEgregoreSessionChatPane({
          binding: {
            resolverId: "egregore.session",
            target: { sessionId: "session-a" },
          },
          paneId: "pane-a",
          title: "Session A",
          initialRunning: false,
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.core.lifecycle.activeSessionMeta?.title).toBe(
        "Before Refresh",
      );
    });
    expect(result.current.core.lifecycle.inFlight).toBe(false);
    expect(listSessions).toHaveBeenCalledTimes(1);

    // Update roster to running + updated title/meta.
    currentSessions = [
      {
        id: "session-a",
        title: "After Refresh",
        created_at: 1,
        updated_at: 2,
        message_count: 3,
        is_current: false,
        is_running: true,
      },
    ];

    // Foreign session refresh must be ignored completely.
    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:sessions-refresh", {
          detail: { id: "session-other", turn_changed: true },
        }),
      );
    });
    expect(listSessions).toHaveBeenCalledTimes(1);
    expect(result.current.core.lifecycle.inFlight).toBe(false);
    expect(result.current.core.lifecycle.activeSessionMeta?.title).toBe(
      "Before Refresh",
    );

    // Exact-session production refresh payload reconciles both running state and metadata.
    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:sessions-refresh", {
          detail: { id: "session-a", turn_changed: true },
        }),
      );
    });
    await waitFor(() => {
      expect(result.current.core.lifecycle.inFlight).toBe(true);
      expect(result.current.core.lifecycle.activeSessionMeta?.title).toBe(
        "After Refresh",
      );
    });
    expect(listSessions).toHaveBeenCalledTimes(2);
    expect(listSessions).toHaveBeenLastCalledWith({ fallback: false });
    expect(result.current.core.lifecycle.status).toBe("running");
  });

  it("sequences out-of-order sessions.list replies so an older idle reply never overwrites a newer running reply or metadata", async () => {
    let channelHandler: ((payload: string) => void) | null = null;
    listenSessionAguiChannel.mockImplementation(
      async (
        _sessionId: string,
        _agentId: string | null | undefined,
        handler: (payload: string) => void,
      ) => {
        channelHandler = handler;
        return () => {};
      },
    );
    type ListResult = {
      sessions: Array<{
        id: string;
        title: string;
        created_at: number;
        updated_at: number;
        message_count: number;
        is_current: boolean;
        is_running: boolean;
      }>;
      current_session_id: string | null;
    };
    const pendingReads: Array<(value: ListResult) => void> = [];
    const listSessions = vi.fn(
      () =>
        new Promise<ListResult>((resolve) => {
          pendingReads.push(resolve);
        }),
    );
    const runtime = createTestRuntime({
      chat: {
        sendMessage: vi.fn(),
        stopSend: vi.fn(),
      } as unknown as LensRuntimeContract["chat"],
      sessions: {
        list: listSessions,
        getPactStream: vi.fn(async () =>
          pactMessagePage("session-a", "main", [], false),
        ),
      } as unknown as LensRuntimeContract["sessions"],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );

    const { result } = renderHook(
      () =>
        useEgregoreSessionChatPane({
          binding: {
            resolverId: "egregore.session",
            target: { sessionId: "session-a" },
          },
          paneId: "pane-seq",
          title: "Session A",
          initialRunning: false,
        }),
      { wrapper },
    );

    // Read #1 (mount) is in flight.
    await waitFor(() => {
      expect(pendingReads).toHaveLength(1);
    });

    // Trigger read #2 via production lens:sessions-refresh without a running boolean.
    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:sessions-refresh", {
          detail: { id: "session-a", turn_changed: true },
        }),
      );
    });
    expect(pendingReads).toHaveLength(2);

    // Resolve newer read #2 FIRST with running=true + new metadata.
    await act(async () => {
      pendingReads[1]!({
        sessions: [
          {
            id: "session-a",
            title: "Newer Running Meta",
            created_at: 1,
            updated_at: 20,
            message_count: 5,
            is_current: false,
            is_running: true,
          },
        ],
        current_session_id: "session-other",
      });
    });
    await waitFor(() => {
      expect(result.current.core.lifecycle.inFlight).toBe(true);
      expect(result.current.core.lifecycle.activeSessionMeta?.title).toBe(
        "Newer Running Meta",
      );
    });

    // Now resolve older read #1 with running=false + stale metadata — must be dropped completely.
    await act(async () => {
      pendingReads[0]!({
        sessions: [
          {
            id: "session-a",
            title: "Stale Idle Meta",
            created_at: 1,
            updated_at: 10,
            message_count: 2,
            is_current: false,
            is_running: false,
          },
        ],
        current_session_id: "session-other",
      });
    });

    expect(result.current.core.lifecycle.inFlight).toBe(true);
    expect(result.current.core.lifecycle.status).toBe("running");
    expect(result.current.core.lifecycle.activeSessionMeta?.title).toBe(
      "Newer Running Meta",
    );
    expect(result.current.core.lifecycle.activeSessionMeta?.updated_at).toBe(
      20,
    );

    // Also verify a sessions.list started BEFORE a live RUN_STARTED never overwrites inFlight,
    // while still updating activeSessionMeta when its requestSeq is newest.
    await waitFor(() => expect(channelHandler).not.toBeNull());
    act(() => {
      channelHandler?.(aguiFrame([{ type: "RUN_FINISHED", runId: "run-1" }]));
    });
    expect(result.current.core.lifecycle.inFlight).toBe(false);

    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:sessions-refresh", {
          detail: { id: "session-a", turn_changed: true },
        }),
      );
    });
    expect(pendingReads).toHaveLength(3);

    // Live AG-UI RUN_STARTED arrives while read #3 is still in flight.
    act(() => {
      channelHandler?.(aguiFrame([{ type: "RUN_STARTED", runId: "run-2" }]));
    });
    expect(result.current.core.lifecycle.inFlight).toBe(true);

    // Read #3 resolves with stale is_running=false and newer metadata.
    await act(async () => {
      pendingReads[2]!({
        sessions: [
          {
            id: "session-a",
            title: "Meta While Live Run Active",
            created_at: 1,
            updated_at: 30,
            message_count: 6,
            is_current: false,
            is_running: false,
          },
        ],
        current_session_id: "session-other",
      });
    });

    expect(result.current.core.lifecycle.activeSessionMeta?.title).toBe(
      "Meta While Live Run Active",
    );
    expect(result.current.core.lifecycle.inFlight).toBe(true);
    expect(result.current.core.lifecycle.status).toBe("running");
  });

  it("preserves verified already-running state when a busy send is rejected while still rolling back a rejected idle send", async () => {
    let channelHandler: ((payload: string) => void) | null = null;
    listenSessionAguiChannel.mockImplementation(
      async (
        _sessionId: string,
        _agentId: string | null | undefined,
        handler: (payload: string) => void,
      ) => {
        channelHandler = handler;
        return () => {};
      },
    );
    const sendMessage = vi.fn(async () => {
      throw new Error("session already has an active task");
    });
    const listSessions = vi.fn(async () => ({
      sessions: [
        {
          id: "session-busy",
          title: "Busy Session",
          created_at: 1,
          updated_at: 2,
          message_count: 2,
          is_current: false,
          is_running: true,
        },
      ],
      current_session_id: "session-main",
    }));
    const runtime = createTestRuntime({
      chat: {
        sendMessage,
        stopSend: vi.fn(),
      } as unknown as LensRuntimeContract["chat"],
      sessions: {
        list: listSessions,
        getPactStream: vi.fn(async () =>
          pactMessagePage("session-busy", "main", [], false),
        ),
      } as unknown as LensRuntimeContract["sessions"],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );

    const { result } = renderHook(
      () =>
        useEgregoreSessionChatPane({
          binding: {
            resolverId: "egregore.session",
            target: { sessionId: "session-busy" },
          },
          paneId: "pane-busy",
          title: "Busy Session",
          initialRunning: true,
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.core.lifecycle.activeSessionMeta?.id).toBe(
        "session-busy",
      );
      expect(channelHandler).not.toBeNull();
    });
    expect(result.current.core.lifecycle.inFlight).toBe(true);
    expect(result.current.core.lifecycle.status).toBe("running");

    // A rejected send against an already-running pane must NOT clear inFlight.
    await act(async () => {
      await expect(
        result.current.core.composer.submit({
          text: "busy follow-up",
          mode: "stream",
        }),
      ).rejects.toThrow("session already has an active task");
    });
    expect(result.current.core.lifecycle.inFlight).toBe(true);
    expect(result.current.core.lifecycle.status).toBe("running");

    // Once the active turn finishes, a rejected send from the idle state still rolls back cleanly.
    act(() => {
      channelHandler?.(aguiFrame([{ type: "RUN_FINISHED", runId: "run-busy" }]));
    });
    expect(result.current.core.lifecycle.inFlight).toBe(false);
    expect(result.current.core.lifecycle.status).toBe("ready");

    sendMessage.mockRejectedValueOnce(new Error("transport error while idle"));
    await act(async () => {
      await expect(
        result.current.core.composer.submit({
          text: "idle send that fails",
          mode: "stream",
        }),
      ).rejects.toThrow("transport error while idle");
    });
    expect(result.current.core.lifecycle.inFlight).toBe(false);
    expect(result.current.core.lifecycle.status).toBe("ready");
  });
});

function pactMessagePage(
  sessionId: string,
  branchId: string,
  indexes: readonly number[],
  hasBefore: boolean,
) {
  const first = indexes[0];
  const last = indexes[indexes.length - 1];
  return {
    schema: "pact.stream.v1" as const,
    session_id: sessionId,
    branch_id: branchId,
    surface: "chat" as const,
    direction: "before",
    head: { root_id: "root-1", revision: 3 },
    anchor: {},
    cursors: {
      before: first == null ? null : { row_id: `turn-${first}`, seq: first },
      after: last == null ? null : { row_id: `turn-${last}`, seq: last },
    },
    rows: indexes.map((index) => ({
      row_id: `chat:message:m${index}`,
      seq: index,
      kind: "message",
      payload: {
        message: {
          id: `m${index}`,
          role: "assistant",
          content: `message ${index}`,
          timestamp: index,
        },
      },
      created_at_ms: index,
      updated_at_ms: index,
    })),
    has_before: hasBefore,
    has_after: false,
  };
}
