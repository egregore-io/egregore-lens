import { describe, expect, it } from "vitest";
import type { PaneContribution, SurfaceInstance } from "@/ui/workbench/protocol";
import {
  captureLastChatTarget,
  fallbackLastChatTarget,
  isChatSurface,
  sameLastChatTarget,
} from "./lastChatTarget";

function makeSurface(overrides: Partial<SurfaceInstance>): SurfaceInstance {
  return {
    id: "surf-1",
    kind: "chat",
    title: "Chat",
    closePolicy: "close-leaf",
    regionAffinity: "main",
    ...overrides,
  };
}

describe("lastChatTarget", () => {
  it("captures native chat surfaces and ignores non-chat surfaces", () => {
    const chatTarget = captureLastChatTarget({
      activeSurface: makeSurface({ kind: "chat", title: "My session" }),
      activeContribution: null,
      activeChatSessionId: "sess-1",
      activeSessionTitle: "My session",
      activeProfileName: "Default",
    });

    expect(chatTarget).toEqual({
      kind: "egregore",
      id: "sess-1",
      title: "My session",
      profileName: "Default",
    });

    // Switching to browser/files returns null so caller keeps previous lastChat.
    expect(
      captureLastChatTarget({
        activeSurface: makeSurface({ kind: "browser", title: "Browser" }),
        activeContribution: null,
        activeChatSessionId: "sess-1",
        activeSessionTitle: "My session",
        activeProfileName: "Default",
      }),
    ).toBeNull();

    expect(
      captureLastChatTarget({
        activeSurface: makeSurface({ kind: "files", title: "Files" }),
        activeContribution: null,
        activeChatSessionId: "sess-1",
        activeSessionTitle: "My session",
        activeProfileName: "Default",
      }),
    ).toBeNull();
  });

  it("captures extension chat surfaces with presentation: 'chat'", () => {
    const surface = makeSurface({
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      presentation: "chat",
      title: "scout",
      params: {
        mode: "session",
        target: "scout",
        agentId: "a_scout",
        sessionId: "s_scout",
      },
    });
    const contribution = {
      id: "ext:lens.nexus:nexus-conversation",
      kind: "extension",
      title: "Nexus",
    } as unknown as PaneContribution;

    const captured = captureLastChatTarget({
      activeSurface: surface,
      activeContribution: contribution,
      activeChatSessionId: "sess-1",
      activeSessionTitle: "Default",
      activeProfileName: "Default",
    });

    expect(captured?.kind).toBe("surface");
    if (captured?.kind === "surface") {
      expect(captured.surfaceTarget.title).toBe("scout");
      expect(captured.surfaceTarget.subtitle).toBe("Nexus");
      expect(captured.surfaceTarget.surface.params).toEqual(surface.params);
      // Shallow clone prevents aliasing.
      expect(captured.surfaceTarget.surface.params).not.toBe(surface.params);
    }
  });

  it("never captures concierge chats", () => {
    expect(
      captureLastChatTarget({
        activeSurface: makeSurface({
          kind: "chat",
          title: "Project Concierge",
          chatBinding: {
            resolverId: "egregore.session",
            target: { sessionId: "c-1" },
            metadata: { kind: "concierge" },
          },
        }),
        activeContribution: null,
        activeChatSessionId: "c-1",
        activeSessionTitle: "Project Concierge",
        activeProfileName: "Concierge",
      }),
    ).toBeNull();

    expect(
      fallbackLastChatTarget({
        activeChatSessionId: "c-1",
        activeSessionTitle: "Project Concierge",
        activeProfileName: "project-concierge:p1",
      }),
    ).toBeNull();
  });

  it("compares last-chat targets structurally", () => {
    const a = fallbackLastChatTarget({
      activeChatSessionId: "s-1",
      activeSessionTitle: "Chat A",
      activeProfileName: "Default",
    });
    const b = fallbackLastChatTarget({
      activeChatSessionId: "s-1",
      activeSessionTitle: "Chat A",
      activeProfileName: "Default",
    });
    const c = fallbackLastChatTarget({
      activeChatSessionId: "s-2",
      activeSessionTitle: "Chat B",
      activeProfileName: "Default",
    });
    expect(sameLastChatTarget(a, b)).toBe(true);
    expect(sameLastChatTarget(a, c)).toBe(false);
  });

  it("recognizes bound project side chats (inspector chrome, no presentation: 'chat') and excludes brief-only inspectors", () => {
    const sideChat = makeSurface({
      id: "surf-side-b",
      kind: "extension",
      regionAffinity: "right",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-side-chat",
      title: "scout",
      params: {
        mode: "session",
        target: "scout",
        agentId: "a_scout",
        sessionId: "s_scout",
        gatewayUrl: "http://127.0.0.1:4100",
        projectId: "proj-1",
      },
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: {
          mode: "session",
          gatewayUrl: "http://127.0.0.1:4100",
          agentId: "a_scout",
          sessionId: "s_scout",
        },
        bindingRef: {
          subject: {
            kind: "lens.plugins.nexus.agent",
            id: "a_scout",
            label: "scout",
          },
          title: "scout",
        },
      },
    });
    const sideContribution = {
      id: "ext:lens.nexus:nexus-side-chat",
      kind: "extension",
      title: "Thread",
    } as unknown as PaneContribution;

    // 1. Right-rail suppression recognizes the bound side chat.
    expect(isChatSurface(sideChat)).toBe(true);

    // 2. Focusing the project side chat updates lastChat from main chat A to side chat B.
    const captured = captureLastChatTarget({
      activeSurface: sideChat,
      activeContribution: sideContribution,
      activeChatSessionId: null,
      activeSessionTitle: null,
      activeProfileName: "Default",
    });
    expect(captured?.kind).toBe("surface");
    if (captured?.kind === "surface") {
      expect(captured.surfaceTarget.title).toBe("scout");
      // Does not mislabel a 1:1 agent side chat with the generic "Thread" contribution title.
      expect(captured.surfaceTarget.subtitle).toBeNull();
      expect(captured.surfaceTarget.surface.chatBinding).toEqual(sideChat.chatBinding);
      expect(captured.surfaceTarget.surface.params).toEqual(sideChat.params);
    }

    // 3. Brief-only inspector views are never recognized or captured as chats.
    const agentBrief = makeSurface({
      kind: "extension",
      regionAffinity: "right",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-agent-brief",
      presentation: "inspector",
      title: "scout",
      params: { target: "scout", agentId: "a_scout", sessionId: "s_scout" },
      // Even with a chatBinding present, presentation: "inspector" excludes briefs.
      chatBinding: sideChat.chatBinding,
    });
    expect(isChatSurface(agentBrief)).toBe(false);
    expect(
      captureLastChatTarget({
        activeSurface: agentBrief,
        activeContribution: null,
        activeChatSessionId: null,
        activeSessionTitle: null,
        activeProfileName: "Default",
      }),
    ).toBeNull();
  });

  it("captures a native kind:'chat' surface carrying sessionId even without chatBinding", () => {
    const dockedNativeChat = makeSurface({
      kind: "chat",
      regionAffinity: "right",
      title: "Docked Session",
      sessionId: "s-42",
    });
    expect(isChatSurface(dockedNativeChat)).toBe(true);
    const captured = captureLastChatTarget({
      activeSurface: dockedNativeChat,
      activeContribution: null,
      activeChatSessionId: "s-other",
      activeSessionTitle: "Other",
      activeProfileName: "Default",
    });
    expect(captured).toEqual({
      kind: "egregore",
      id: "s-42",
      title: "Docked Session",
      profileName: "Default",
    });
  });
});
