import { describe, expect, it } from "vitest";
import { gestureIsForSurface, mainInspectLane } from "./inspectGesture";

describe("inspect gesture: the brief is the main pane's own", () => {
  it("reads the main Nexus conversation's lane from the pane the gesture names", () => {
    expect(mainInspectLane({ mainContributionId: "nexus-conversation", mainSurfaceParams: { mode: "thread", target: " core-leads ", gatewayUrl: "http://g" } }))
      .toEqual({ mode: "thread", target: "core-leads", gatewayUrl: "http://g" });
    expect(mainInspectLane({ mainContributionId: "nexus-conversation", mainSurfaceParams: { mode: "session", target: "harbor", agentId: "a1", sessionId: "s_475" } }))
      .toEqual({ mode: "session", target: "harbor", agentId: "a1", sessionId: "s_475" });
  });

  it("claims nothing for another contribution, a missing pane identity, or a pane with no target", () => {
    expect(mainInspectLane({ mainContributionId: "session_brief", mainSurfaceParams: { mode: "dm", target: "x" } })).toBeNull();
    expect(mainInspectLane({ mainContributionId: "nexus-conversation" })).toBeNull();
    expect(mainInspectLane({ mainContributionId: "nexus-conversation", mainSurfaceParams: { mode: "dm" } })).toBeNull();
    expect(mainInspectLane(null)).toBeNull();
  });

  it("lets a side chat claim only a gesture that names its own surface", () => {
    expect(gestureIsForSurface({ mainSurfaceId: "main-a" }, "side-b")).toBe(false);
    expect(gestureIsForSurface({ mainSurfaceId: null }, "side-b")).toBe(false);
    expect(gestureIsForSurface({ mainSurfaceId: "side-b" }, "side-b")).toBe(true);
    // An older caller that names no surface keeps the side chat's own claim.
    expect(gestureIsForSurface({ mainContributionId: "nexus-conversation" }, "side-b")).toBe(true);
  });

  it("validates stamped owning extension, resolver-owned ChatPaneBinding, and carries threadId", () => {
    // Foreign extension claiming nexus-conversation is refused.
    expect(
      mainInspectLane({
        mainContributionId: "nexus-conversation",
        mainExtensionId: "lens.other",
        mainSurfaceParams: { mode: "thread", target: "core-leads", threadId: "th_1" },
      }),
    ).toBeNull();

    // Binding from a foreign resolver is refused.
    expect(
      mainInspectLane({
        mainContributionId: "nexus-conversation",
        mainExtensionId: "lens.nexus",
        mainChatBinding: { resolverId: "egregore.session", target: { mode: "thread", target: "core-leads" } },
        mainSurfaceParams: { mode: "thread", target: "core-leads" },
      }),
    ).toBeNull();

    // Binding contradicting params (target or threadId) is refused.
    expect(
      mainInspectLane({
        mainContributionId: "nexus-conversation",
        mainExtensionId: "lens.nexus",
        mainChatBinding: {
          resolverId: "lens.nexus.conversation",
          target: { mode: "thread", target: "core-leads", threadId: "th_old" },
        },
        mainSurfaceParams: { mode: "thread", target: "core-leads", threadId: "th_recreated" },
      }),
    ).toBeNull();

    // Matching lens.nexus extension + resolver binding passes and retains threadId.
    expect(
      mainInspectLane({
        mainContributionId: "nexus-conversation",
        mainExtensionId: "lens.nexus",
        mainChatBinding: {
          resolverId: "lens.nexus.conversation",
          target: { mode: "thread", target: "core-leads", threadId: "th_1", gatewayUrl: "http://g" },
        },
        mainSurfaceParams: { mode: "thread", target: "core-leads", threadId: "th_1", gatewayUrl: "http://g" },
      }),
    ).toEqual({
      mode: "thread",
      target: "core-leads",
      threadId: "th_1",
      gatewayUrl: "http://g",
    });
  });

  it("carries normalized peer node for remote session inspect and rejects mismatched node", () => {
    expect(
      mainInspectLane({
        mainContributionId: "nexus-conversation",
        mainExtensionId: "lens.nexus",
        mainChatBinding: {
          resolverId: "lens.nexus.conversation",
          target: {
            mode: "session",
            target: "BuildboxCodex@remote-builder",
            agentId: "a_codex",
            sessionId: "s_codex",
            node: "remote-builder",
            gatewayUrl: "http://g",
          },
        },
        mainSurfaceParams: {
          mode: "session",
          target: "BuildboxCodex@remote-builder",
          agentId: "a_codex",
          sessionId: "s_codex",
          node: "remote-builder",
          gatewayUrl: "http://g",
        },
      }),
    ).toEqual({
      mode: "session",
      target: "BuildboxCodex@remote-builder",
      agentId: "a_codex",
      sessionId: "s_codex",
      node: "remote-builder",
      gatewayUrl: "http://g",
    });

    // Binding contradicting params on node is refused.
    expect(
      mainInspectLane({
        mainContributionId: "nexus-conversation",
        mainExtensionId: "lens.nexus",
        mainChatBinding: {
          resolverId: "lens.nexus.conversation",
          target: {
            mode: "session",
            target: "BuildboxCodex@remote-builder",
            agentId: "a_codex",
            sessionId: "s_codex",
            node: "remote-builder",
          },
        },
        mainSurfaceParams: {
          mode: "session",
          target: "BuildboxCodex@remote-builder",
          agentId: "a_codex",
          sessionId: "s_codex",
          node: "agent-box",
        },
      }),
    ).toBeNull();
  });
});
