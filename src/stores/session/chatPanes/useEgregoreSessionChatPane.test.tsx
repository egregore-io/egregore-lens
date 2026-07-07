// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  LensRuntimeProvider,
  createTestRuntime,
  type LensRuntimeContract,
} from "@/runtime";
import { useEgregoreSessionChatPane } from "./useEgregoreSessionChatPane";

vi.mock("@/stores/session/sessions/runtime/stream", () => ({
  loadSessionEventChatMessages: vi.fn(async () => []),
}));

vi.mock("@/runtime/agui/channels", () => ({
  listenSessionAguiChannel: vi.fn(async () => vi.fn()),
}));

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
});
