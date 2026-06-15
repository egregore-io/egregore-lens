import { useEffect, useMemo, type ReactNode } from "react";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { LensRuntimeProvider, createTestRuntime } from "@/runtime";
import type { LensRuntimeContract } from "@/runtime";
import type { SessionEvent } from "@/lib/sessionEvents";
import type {
  ChatMessage,
  ContextSnapshot,
  LensProjectionWindow,
} from "@/lib/types";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { WorkbenchShell } from "@/ui/workbench/chrome";
import { ControlRequestsHost } from "@/ui/features/chat/ControlRequests";
import { ToastHost } from "@/ui/features/notifications/ToastHost";
import { TooltipProvider } from "@/ui/design/primitives";
import { requestPaneActivation } from "@/ui/workbench/routing";

const SESSION_ID = "aux-smoke-worker-session";
const PROFILE_ID = "aux-smoke-pager-profile";
const NOW = 1_781_250_000_000;
const SMOKE_TILING_STORAGE_KEY = "egregore-lens.surface-tiling-layout.v1";
const SMOKE_WINDOW_STORAGE_KEY = "egregore-lens.workbench-windows.v1";
const SMOKE_VARIANT_SESSION_KEY = "egregore-lens.aux-lane-smoke.variant";

const workerMessages: ChatMessage[] = [
  {
    id: "worker-user-1",
    role: "user",
    content: "Build enough context pressure to wake the pager.",
    timestamp: NOW,
  },
  {
    id: "worker-assistant-1",
    role: "assistant",
    content:
      "I kept working while the pager compressed older context into an internal thought.",
    timestamp: NOW + 100,
  },
];

const snapshot: ContextSnapshot = {
  episode: 3,
  scaffolds: [],
  history: [],
  // Key is quoted so the tailwind ratchet in check-ui-styles doesn't
  // mistake it for a variant-prefix utility class.
  "active": null,
  provider: "openai:gpt-4o-mini",
  messages: workerMessages,
  tool_calls: [],
  usage: {
    input: 1200,
    output: 320,
    total: 1520,
    last_input: 500,
    last_output: 120,
    loaded: 960,
    provider_requests: 2,
    outbound_ai_requests: 2,
  },
};

const activeProfile = {
  profile_id: PROFILE_ID,
  matched_profile_id: PROFILE_ID,
  is_saved_match: true,
  bundle: {
    id: PROFILE_ID,
    name: "Pager smoke profile",
    provider: "openai:gpt-4o-mini",
    scaffold_profile_id: null,
    instructions: "Smoke test profile with the pager auxiliary enabled.",
    scaffolds: [],
    scaffold_configs: {},
    call_mode: "call" as const,
    agent_settings: { auxiliaries: { pager: "pager" } },
    builtin: false,
    created_at: NOW,
    updated_at: NOW,
  },
};

const sessionMeta = {
  id: SESSION_ID,
  title: "Aux lane smoke",
  provider: activeProfile.bundle.provider,
  scaffolds: [],
  created_at: NOW,
  updated_at: NOW + 300,
  current_cycle: 3,
  is_current: true,
  is_running: false,
  hydration_state: "ready",
  profile_id: PROFILE_ID,
  profile_name: activeProfile.bundle.name,
  agent_id: "worker-smoke-agent",
  agent_name: "Worker smoke agent",
  terminal_chat_kind: "worker_chat",
  terminal_chat_role: "assistant",
};

const auxEvents: SessionEvent[] = [
  {
    event_id: "aux-smoke-queued",
    session_id: SESSION_ID,
    seq: 1,
    kind: "aux_lane_turn",
    timestamp_ms: NOW + 150,
    turn_id: "pager-turn-1",
    payload: {
      lane_id: "pager",
      agent_id: "pager-smoke-agent",
      phase: "queued",
      turn_id: "pager-turn-1",
      source: "wake",
      content:
        '<wake reason="pressure">Context is heavy. Page out stale spans and inject the useful memory.</wake>',
    },
  },
  {
    event_id: "aux-smoke-started",
    session_id: SESSION_ID,
    seq: 2,
    kind: "aux_lane_turn",
    timestamp_ms: NOW + 180,
    turn_id: "pager-turn-1",
    payload: {
      lane_id: "pager",
      agent_id: "pager-smoke-agent",
      phase: "started",
      turn_id: "pager-turn-1",
      source: "wake",
    },
  },
  {
    event_id: "aux-smoke-completed",
    session_id: SESSION_ID,
    seq: 3,
    kind: "aux_lane_turn",
    timestamp_ms: NOW + 260,
    turn_id: "pager-turn-1",
    payload: {
      lane_id: "pager",
      agent_id: "pager-smoke-agent",
      phase: "completed",
      turn_id: "pager-turn-1",
      source: "wake",
      content:
        "<internal_thoughts>Older context was paged into a concise memory; continue from the distilled plan.</internal_thoughts>",
    },
  },
  {
    event_id: "aux-smoke-message",
    session_id: SESSION_ID,
    seq: 4,
    kind: "assistant_message",
    timestamp_ms: NOW + 270,
    turn_id: "pager-turn-1",
    payload: {
      message: {
        id: "aux:pager:pager-turn-1",
        role: "assistant",
        content:
          "<internal_thoughts>Older context was paged into a concise memory; continue from the distilled plan.</internal_thoughts>",
        timestamp: NOW + 270,
        metadata: {
          lane_id: "pager",
          agent_id: "pager-smoke-agent",
          phase: "completed",
          turn_id: "pager-turn-1",
          source: "wake",
        },
        chatKind: "auxiliary_chat",
        auxiliarySurface: "pager",
      },
    },
  },
];

function pactStream(): LensProjectionWindow {
  return {
    schema: "pact.stream.v1",
    session_id: SESSION_ID,
    branch_id: SESSION_ID,
    cycle: 3,
    revision: 1,
    surface: "chat",
    direction: "before",
    anchor: {},
    cursors: {},
    rows: workerMessages.map((message, index) => ({
      row_id: `worker-row-${index + 1}`,
      session_id: SESSION_ID,
      seq: index + 1,
      kind: "message",
      payload: { message },
      created_at_ms: message.timestamp,
      updated_at_ms: message.timestamp,
    })),
    has_before: false,
    has_after: false,
  };
}

function createAuxLaneSmokeRuntime(hasAuxiliary: boolean): LensRuntimeContract {
  const listeners = new Set<(event: SessionEvent) => void>();
  const smokeProfile = hasAuxiliary
    ? activeProfile
    : {
        ...activeProfile,
        bundle: {
          ...activeProfile.bundle,
          name: "Plain smoke profile",
          agent_settings: {},
        },
      };
  const smokeSessionMeta = {
    ...sessionMeta,
    title: hasAuxiliary ? sessionMeta.title : "Plain smoke",
    profile_name: smokeProfile.bundle.name,
  };
  const smokeEvents = hasAuxiliary ? auxEvents : [];
  const runtime = createTestRuntime({
    capabilities: {
      supportsBackendBridge: true,
      supportsAgentExecution: true,
      supportsSessionPersistence: true,
      supportsScaffoldInvocation: false,
      supportsShellScaffold: false,
      supportsWorkspaceFiles: false,
      supportsExternalEditor: false,
      supportsFloatingWindows: true,
      supportsNativePaneWindows: false,
      supportsNativeWindowControls: false,
      supportsFolderPicker: false,
      supportsDisplayShapeIndex: false,
      supportsMcpServer: false,
      supportsRuntimeLogs: false,
    },
    actionItems: ({
      async list() {
        return { items: [] };
      },
    } as unknown) as LensRuntimeContract["actionItems"],
    projects: ({
      async list() {
        return { projects: [] };
      },
    } as unknown) as LensRuntimeContract["projects"],
    profiles: ({
      async getActive() {
        return smokeProfile;
      },
      async apply() {
        return {
          agent_id: "worker-smoke-agent",
          provider: smokeProfile.bundle.provider,
          scaffolds: [],
          snapshot,
          session_id: SESSION_ID,
          running: false,
          profile_id: PROFILE_ID,
          profile_bundle: smokeProfile.bundle,
        };
      },
      async list() {
        return {
          profiles: [{
            id: PROFILE_ID,
            name: smokeProfile.bundle.name,
            provider: smokeProfile.bundle.provider,
            scaffold_profile_id: null,
            scaffolds: [],
            created_at: NOW,
            updated_at: NOW,
          }],
        };
      },
    } as unknown) as LensRuntimeContract["profiles"],
    sessions: ({
      async list() {
        return { sessions: [smokeSessionMeta], current_session_id: SESSION_ID };
      },
      async load() {
        return {
          agent_id: "worker-smoke-agent",
          provider: smokeProfile.bundle.provider,
          scaffolds: [],
          snapshot,
          session_id: SESSION_ID,
          running: false,
          profile_id: PROFILE_ID,
          profile_bundle: smokeProfile.bundle,
        };
      },
      async listEvents() {
        return { events: smokeEvents };
      },
      async listToolTimelineEvents() {
        return { events: [] };
      },
      async getPactStream() {
        return pactStream();
      },
      async getUiHydration() {
        return { state: null, surfaces: {}, rows: {} };
      },
      async upsertUiState(_sessionId: string, state: unknown) {
        return state as never;
      },
      async upsertSurfaceState(_sessionId: string, _surface: string, state: unknown) {
        return state as never;
      },
    } as unknown) as LensRuntimeContract["sessions"],
    events: {
      ...createTestRuntime().events,
      async onSessionEvent(handler: (event: SessionEvent) => void): Promise<UnlistenFn> {
        listeners.add(handler);
        const timers = smokeEvents.map((event, index) =>
          window.setTimeout(() => handler(event), 300 + index * 250),
        );
        return () => {
          listeners.delete(handler);
          timers.forEach((timer) => window.clearTimeout(timer));
        };
      },
      async listen<T>(_event: string, _handler: (payload: T) => void): Promise<UnlistenFn> {
        return () => {};
      },
    } as LensRuntimeContract["events"],
  });
  return runtime;
}

function AuxLaneSmokeBoot({
  children,
  hasAuxiliary,
}: {
  children: ReactNode;
  hasAuxiliary: boolean;
}) {
  useEffect(() => {
    if (!hasAuxiliary) return;
    const timer = window.setTimeout(() => {
      requestPaneActivation("aux_lane", { slot: "right" });
    }, 500);
    return () => window.clearTimeout(timer);
  }, [hasAuxiliary]);

  return (
    <div data-aux-lane-smoke-root="true" className="u-min-h-0 u-flex-1">
      {children}
    </div>
  );
}

export function AuxLaneSmokeHarness() {
  const hasAuxiliary = typeof window === "undefined"
    ? true
    : new URLSearchParams(window.location.search).get("no-aux") !== "1";
  if (typeof window !== "undefined") {
    const variant = hasAuxiliary ? "aux" : "plain";
    if (window.sessionStorage.getItem(SMOKE_VARIANT_SESSION_KEY) !== variant) {
      window.localStorage.removeItem(SMOKE_TILING_STORAGE_KEY);
      window.localStorage.removeItem(SMOKE_WINDOW_STORAGE_KEY);
      window.sessionStorage.setItem(SMOKE_VARIANT_SESSION_KEY, variant);
    }
  }
  const runtime = useMemo(
    () => createAuxLaneSmokeRuntime(hasAuxiliary),
    [hasAuxiliary],
  );
  return (
    <LensRuntimeProvider runtime={runtime}>
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <SessionStoreProvider>
            <TooltipProvider>
              <AuxLaneSmokeBoot hasAuxiliary={hasAuxiliary}>
                <WorkbenchShell />
              </AuxLaneSmokeBoot>
              <ControlRequestsHost />
              <ToastHost />
            </TooltipProvider>
          </SessionStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>
  );
}
