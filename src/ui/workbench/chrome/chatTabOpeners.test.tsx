// @vitest-environment jsdom
// T-910 story 1: FloatingChatWindow is gone from the shell. A Fleet chat
// request (and the last-chat corner) opens the chat through navigation, as a
// tab in the work area; an open chat is focused there instead (navigation's
// one-instance rule).
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LayoutPort, SessionMeta } from "@/ports";
import { requestFleetChatWindow } from "@/ui/features/chat/fleetChatEvents";
import { useChatTabOpeners } from "./chatTabOpeners";

afterEach(cleanup);

function setup() {
  const to = vi.fn();
  const openSurfaceInMain = vi.fn();
  const runAfterTakeoverExit = vi.fn((action: () => void) => action());
  const { result } = renderHook(() =>
    useChatTabOpeners({
      navigationRef: { current: { to } },
      layoutRef: { current: {} as LayoutPort },
      runAfterTakeoverExit,
      openSurfaceInMain,
    }),
  );
  return { to, openSurfaceInMain, runAfterTakeoverExit, result };
}

describe("chat tab openers (no floating chat window)", () => {
  it("a Fleet chat request opens the session through navigation (a tab), after any takeover exits", () => {
    const { to, runAfterTakeoverExit } = setup();
    requestFleetChatWindow({ id: "sess-42", title: "Fix the proxy" } as SessionMeta);
    expect(runAfterTakeoverExit).toHaveBeenCalledOnce();
    expect(to).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: "sess-42" });
  });

  it("the last-chat corner's extension chat opens through navigation with its exact binding", () => {
    const { to, result } = setup();
    const chatBinding = {
      resolverId: "lens.nexus.conversation",
      target: { mode: "session", gatewayUrl: "ws://gw", agentId: "a", sessionId: "s" },
    };
    result.current.openSurfaceChatTab({
      title: "Timber",
      surface: {
        id: "surface-1",
        kind: "extension",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus-conversation",
        params: { mode: "session", target: "timber", nested: { no: 1 } },
        chatBinding,
      },
    } as never);
    expect(to).toHaveBeenCalledExactlyOnceWith({
      kind: "extension-surface",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      params: { mode: "session", target: "timber" },
      title: "Timber",
      chatBinding,
    });
  });
});
