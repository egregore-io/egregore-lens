import { useMemo } from "react";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { LensRuntimeProvider, createTestRuntime } from "@/runtime";
import type { LensRuntimeContract } from "@/runtime";
import type { SessionEvent } from "@/lib/sessionEvents";
import type { LensProjectionWindow } from "@/lib/types";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { WorkbenchShell } from "@/ui/workbench/chrome";
import { ControlRequestsHost } from "@/ui/features/chat/ControlRequests";
import { ToastHost } from "@/ui/features/notifications/ToastHost";
import { TooltipProvider } from "@/ui/design/primitives";
import {
  SIMPLE_PACT_CONVERSATION,
  SIM_SESSION_ID,
} from "@/testing/fixtures/pact/simple-conversation";

const SIM_PROFILE_ID = "chat-sim-profile";
const NOW = 1_781_250_000_000;

const simActiveProfile = {
  profile_id: SIM_PROFILE_ID,
  matched_profile_id: SIM_PROFILE_ID,
  is_saved_match: true,
  bundle: {
    id: SIM_PROFILE_ID,
    name: "Chat sim profile",
    provider: "openai:gpt-4o-mini",
    scaffold_profile_id: null,
    instructions: "Backend-free chat simulator profile.",
    scaffolds: [],
    scaffold_configs: {},
    call_mode: "call" as const,
    agent_settings: {},
    builtin: false,
    created_at: NOW,
    updated_at: NOW,
  },
};

const simSessionMeta = {
  id: SIM_SESSION_ID,
  title: "Chat simulator",
  provider: simActiveProfile.bundle.provider,
  scaffolds: [],
  created_at: NOW,
  updated_at: NOW + 500,
  current_cycle: 1,
  is_current: true,
  is_running: false,
  hydration_state: "ready",
  profile_id: SIM_PROFILE_ID,
  profile_name: simActiveProfile.bundle.name,
  agent_id: "chat-sim-agent",
  agent_name: "Chat sim agent",
  terminal_chat_kind: "worker_chat",
  terminal_chat_role: "assistant",
};

const simApplyResult = {
  agent_id: "chat-sim-agent",
  provider: simActiveProfile.bundle.provider,
  scaffolds: [],
  snapshot: {
    episode: 1,
    scaffolds: [],
    history: [],
    active: null,
    provider: simActiveProfile.bundle.provider,
    messages: [],
    tool_calls: [],
    usage: {
      input: 0,
      output: 0,
      total: 0,
      last_input: 0,
      last_output: 0,
      loaded: 0,
      provider_requests: 0,
      outbound_ai_requests: 0,
    },
  },
  session_id: SIM_SESSION_ID,
  running: false,
  profile_id: SIM_PROFILE_ID,
  profile_bundle: simActiveProfile.bundle,
};

function createChatSimRuntime(fixture: LensProjectionWindow): LensRuntimeContract {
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
        return simActiveProfile;
      },
      async apply() {
        return simApplyResult;
      },
      async list() {
        return {
          profiles: [
            {
              id: SIM_PROFILE_ID,
              name: simActiveProfile.bundle.name,
              provider: simActiveProfile.bundle.provider,
              scaffold_profile_id: null,
              scaffolds: [],
              created_at: NOW,
              updated_at: NOW,
            },
          ],
        };
      },
    } as unknown) as LensRuntimeContract["profiles"],
    sessions: ({
      async list() {
        return {
          sessions: [simSessionMeta],
          current_session_id: SIM_SESSION_ID,
        };
      },
      async load() {
        return simApplyResult;
      },
      async listEvents() {
        return { events: [] };
      },
      async listToolTimelineEvents() {
        return { events: [] };
      },
      async getPactStream() {
        return fixture;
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
      async onSessionEvent(
        _handler: (event: SessionEvent) => void,
      ): Promise<UnlistenFn> {
        return () => {};
      },
      async listen<T>(
        _event: string,
        _handler: (payload: T) => void,
      ): Promise<UnlistenFn> {
        return () => {};
      },
    } as LensRuntimeContract["events"],
  });
  return runtime;
}

const CHAT_SIM_TILING_KEY = "egregore-lens.surface-tiling-layout.v1";
const CHAT_SIM_WINDOWS_KEY = "egregore-lens.workbench-windows.v1";

export function ChatSimHarness() {
  if (typeof window !== "undefined") {
    window.localStorage.removeItem(CHAT_SIM_TILING_KEY);
    window.localStorage.removeItem(CHAT_SIM_WINDOWS_KEY);
  }
  const runtime = useMemo(
    () => createChatSimRuntime(SIMPLE_PACT_CONVERSATION),
    [],
  );
  return (
    <LensRuntimeProvider runtime={runtime}>
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <SessionStoreProvider>
            <TooltipProvider>
              <div data-chat-sim-root="true" className="u-min-h-0 u-flex-1">
                <WorkbenchShell />
              </div>
              <ControlRequestsHost />
              <ToastHost />
            </TooltipProvider>
          </SessionStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>
  );
}
