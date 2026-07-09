// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  LensRuntimeProvider,
  createTestRuntime,
  type LensRuntimeContract,
} from "@/runtime";
import { useEgregoreSessionChatPane } from "./useEgregoreSessionChatPane";
import { RUNTIME_AGENT_TURN_REFRESH_EVENT } from "@/stores/session/sessions/runtime/turnStatusEvents";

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

vi.mock("@/runtime/agui/channels", () => ({
  listenSessionAguiChannel,
}));

beforeEach(() => {
  listenSessionAguiChannel.mockClear();
  listenSessionAguiChannel.mockResolvedValue(() => {});
  loadSessionEventChatMessages.mockClear();
  loadSessionEventChatMessages.mockResolvedValue([]);
});

function aguiFrame(events: readonly Record<string, unknown>[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

describe("useEgregoreSessionChatPane", () => {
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
      kinds: ["image"],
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
      limit: 500,
      agent_id: "sub-1234",
    });
    expect(loadSessionEventChatMessages).not.toHaveBeenCalled();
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
});
