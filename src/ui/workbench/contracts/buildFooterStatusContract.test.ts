import { describe, expect, it } from "vitest";
import type {
  AuxLaneState,
  ChatActiveProfile,
  ChatSessionMeta,
  ModelSelection,
  OverseerRuntimeStatus,
} from "@/ports/chat/ChatPort";
import type { ContextSnapshot } from "@/lib/types";
import {
  buildChatContract,
  createUnavailableChatAddOns,
} from "./buildChatContract";
import type { ChatContract } from "./types";
import { buildFooterStatusContract } from "./buildFooterStatusContract";

describe("buildFooterStatusContract", () => {
  it("derives placement, lifecycle priority, and fixed row order", () => {
    const contract = buildFooter({
      chat: chatContract({
        bootError: "bridge down",
        inFlight: true,
        ready: true,
      }),
      emptyDraft: true,
      stalled: true,
    });

    expect(contract.branch).toBe("chat");
    expect(contract.placement).toBe("status-dock");
    expect(contract.lifecycle).toEqual({
      label: "Error",
      tone: "danger",
      indicator: "dot",
      title: "bridge down",
    });
    expect(contract.order).toEqual([
      "lifecycle",
      "overseer",
      "pager",
      "workspace-summary",
      "token-meter",
    ]);
  });

  it("uses the existing lifecycle priority when no boot error is present", () => {
    expect(
      buildFooter({
        chat: chatContract({ inFlight: true, ready: true }),
        stalled: true,
      }).lifecycle,
    ).toMatchObject({
      label: "Stalled",
      tone: "warn",
      indicator: "dot",
    });
    expect(
      buildFooter({
        chat: chatContract({ inFlight: true, ready: true }),
      }).lifecycle,
    ).toMatchObject({
      label: "Processing",
      tone: "busy",
      indicator: "spinner",
    });
    expect(buildFooter({ chat: chatContract({ ready: true }) }).lifecycle).toMatchObject({
      label: "Ready",
      tone: "ready",
      indicator: "dot",
    });
  });

  it("derives profile/provider/scaffold summary and token fallback explicitly", () => {
    const contract = buildFooter({
      chat: chatContract({
        activeModel: { provider: "opencode", reasoningEffort: "auto" },
        activeProfile: profile({
          name: "Architect",
          scaffolds: ["shell", "project_notes", "files", "tasks", "extra"],
        }),
        activeSessionMeta: session({
          provider: "anthropic",
          total_input_tokens: 1200,
          total_output_tokens: 300,
          total_tokens: 1500,
        }),
        snapshot: snapshot({
          scaffolds: [
            scaffold({ type: "shell", tokens: 200 }),
            scaffold({ type: "files", tokens: 50 }),
          ],
        }),
      }),
      tokenMode: "current",
    });

    expect(contract.workspaceSummary).toEqual({
      profileName: "Architect",
      provider: "opencode",
      scaffoldNames: ["Shell", "Project notes", "Files", "Tasks"],
      text: "Architect · opencode · Shell / Project notes / Files / Tasks",
      title: "Architect · opencode · Shell / Project notes / Files / Tasks",
    });
    expect(contract.tokenMeter).toEqual({
      mode: "current",
      label: "tokens 1.50k",
      currentTokens: 1500,
      lifetimeTokens: 1500,
      inputTokens: 1200,
      outputTokens: 300,
      scaffoldTokens: 250,
      fallback: "current-uses-lifetime",
      title:
        "Showing lifetime session fallback tokens\nLifetime total: 1,500 tokens\nInput: 1,200 tokens\nOutput: 300 tokens\nCurrent context: not loaded; showing lifetime session total (1,500 tokens)\nScaffold render estimate: 250 tokens",
      nextMode: "total",
    });
  });

  it("derives overseer fallback and pager action from available add-ons", () => {
    const contract = buildFooter({
      chat: chatContract({
        activeProfile: profile({
          agent_settings: {
            auxiliaries: {
              overseer: "root-overseer",
              pager: "context-pager",
            },
          },
        }),
        auxLaneState: {
          laneA: auxLane({ laneId: "laneA", status: "queued", turnCount: 2 }),
        },
      }),
    });

    expect(contract.overseer).toEqual({
      state: "idle",
      label: "Overseer idle",
      title: "Overseer idle\nEnabled for this chat profile; waiting for wake cadence.",
    });
    expect(contract.pager).toEqual({
      state: "active",
      label: "Pager",
      count: 2,
      title: "Open auxiliary lane\nlaneA: queued",
      action: { kind: "activate-pane", paneId: "aux_lane", slot: "right" },
    });
  });
});

function buildFooter({
  chat = chatContract(),
  emptyDraft = false,
  stalled = false,
  tokenMode = "current",
}: {
  chat?: ChatContract;
  emptyDraft?: boolean;
  stalled?: boolean;
  tokenMode?: "current" | "total";
} = {}) {
  return buildFooterStatusContract({
    chat,
    emptyDraft,
    stalled,
    tokenMode,
  });
}

function chatContract({
  activeModel = null,
  activeProfile = profile(),
  activeSessionMeta = session(),
  auxLaneState = {},
  bootError = null,
  inFlight = false,
  overseerStatus = null,
  ready = true,
  snapshot: context = snapshot(),
}: {
  activeModel?: ModelSelection | null;
  activeProfile?: ChatActiveProfile | null;
  activeSessionMeta?: ChatSessionMeta | null;
  auxLaneState?: Record<string, AuxLaneState>;
  bootError?: string | null;
  inFlight?: boolean;
  overseerStatus?: OverseerRuntimeStatus | null;
  ready?: boolean;
  snapshot?: ContextSnapshot | null;
} = {}): ChatContract {
  return buildChatContract({
    core: {
      identity: {
        chatId: "chat",
        scope: "primary",
        sessionId: activeSessionMeta?.id ?? null,
      },
      transcript: {
        hydrationStatus: "idle",
        messages: [],
        projectionMode: "current_surface",
        rememberViewport: () => {},
        rows: [],
        snapshot: context,
        toolCalls: [],
        viewport: null,
      },
      composer: {
        mode: "stream",
        readonly: false,
        submit: () => {},
      },
      lifecycle: {
        activeSessionMeta,
        bootError,
        inFlight,
        ready,
        status: ready ? "ready" : "booting",
      },
    },
    addOns: {
      ...createUnavailableChatAddOns(),
      auxiliaries: {
        available: true,
        auxLaneState,
        overseerStatus,
        readonlyBranchView: null,
      },
      context: {
        available: true,
        refreshContext: async () => context,
        snapshot: context,
      },
      custom: [],
      profile: {
        available: true,
        activeModel,
        activeProfile,
        apiMode: "stream",
        refreshProfiles: () => {},
        setApiMode: () => {},
        setModel: () => {},
        switchProfile: () => {},
      },
    },
  });
}

function session(over: Partial<ChatSessionMeta> = {}): ChatSessionMeta {
  return {
    created_at: 0,
    id: "session-1",
    is_current: true,
    provider: "provider",
    scaffolds: [],
    title: "Session",
    updated_at: 0,
    ...over,
  };
}

function profile({
  agent_settings = {},
  name = "Default",
  scaffolds = [],
}: {
  agent_settings?: Record<string, unknown>;
  name?: string;
  scaffolds?: string[];
} = {}): ChatActiveProfile {
  return {
    profile_id: "profile-1",
    bundle: {
      agent_settings,
      builtin: false,
      call_mode: "stream",
      created_at: 0,
      id: "profile-1",
      instructions: "",
      name,
      provider: "provider",
      scaffold_configs: {},
      scaffold_profile_id: null,
      scaffolds,
      updated_at: 0,
    },
  };
}

function snapshot(over: Partial<ContextSnapshot> = {}): ContextSnapshot {
  return {
    active: null,
    episode: 1,
    history: [],
    scaffolds: [],
    ...over,
  };
}

function scaffold({ type, tokens }: { type: string; tokens: number }) {
  return {
    coord: `scaffold:${type}`,
    id: `scaffold:${type}`,
    state: { tokens },
    status: "ready" as const,
    summary: type,
    type,
  };
}

function auxLane({
  laneId,
  status,
  turnCount,
}: {
  laneId: string;
  status: string;
  turnCount: number;
}): AuxLaneState {
  return {
    laneId,
    messages: [],
    status,
    turns: Array.from({ length: turnCount }, (_, index) => ({
      id: `turn-${index}`,
      kind: "wake",
      laneId,
      phase: "start",
      sessionId: "session-1",
      timestamp: index,
    })),
    updatedAt: 1,
  };
}
