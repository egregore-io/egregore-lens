import { createTestRuntime } from "./testRuntime";
import type { LensRuntimeContract } from "../LensRuntimeContract";
import type { LensProjectionWindow } from "@/lib/types";
import type { SessionDetailsResult } from "@/runtime/implementations/tauriDomains";
import {
  TEST_ACTIVE_PROFILE,
  TEST_APPLY_RESULT,
} from "@/runtime/implementations/appTestProfile";

const EMPTY_PACT_STREAM: LensProjectionWindow = {
  schema: "pact.stream.v1",
  surface: "chat",
  direction: "before",
  anchor: {},
  cursors: {},
  rows: [],
  has_before: false,
  has_after: false,
};

function defaultSessions(): LensRuntimeContract["sessions"] {
  return ({
    list: async () => ({ sessions: [] }),
    getPactStream: async () => EMPTY_PACT_STREAM,
    getUiHydration: async () => null,
    listEvents: async () => ({ events: [] }),
    getDetails: async (_sessionId?: string | null): Promise<SessionDetailsResult> => ({
      exists: false,
      meta: null,
    }),
  } as unknown) as LensRuntimeContract["sessions"];
}

function defaultProfiles(): LensRuntimeContract["profiles"] {
  // getActive returns a REAL ActiveProfileResult (never null — session boot
  // dereferences active.bundle).
  return ({
    getActive: async () => TEST_ACTIVE_PROFILE,
    apply: async () => TEST_APPLY_RESULT,
    list: async () => ({ profiles: [] }),
  } as unknown) as LensRuntimeContract["profiles"];
}

function defaultProviders(): LensRuntimeContract["providers"] {
  // ProviderListResult is { groups }, NOT { providers }.
  return ({
    list: async () => ({ groups: [] }),
    getSubscriptionUsage: async () => null,
  } as unknown) as LensRuntimeContract["providers"];
}

function defaultScaffolds(): LensRuntimeContract["scaffolds"] {
  return ({
    listSessionTools: async () => ({ tools: [] }),
    listSessionArtifacts: async () => ({ session_id: "", total: 0, groups: [] }),
    listStates: async () => ({ states: [] }),
  } as unknown) as LensRuntimeContract["scaffolds"];
}

function defaultProjects(): LensRuntimeContract["projects"] {
  return ({
    list: async () => ({ projects: [] }),
  } as unknown) as LensRuntimeContract["projects"];
}

function defaultActionItems(): LensRuntimeContract["actionItems"] {
  return ({
    list: async () => ({ items: [] }),
  } as unknown) as LensRuntimeContract["actionItems"];
}

function defaultThemes(): LensRuntimeContract["themes"] {
  return ({
    list: async () => ({ themes: [], snippets: [], root: "" }),
    readThemeLook: async () => ({ themes: [], palette: null }),
    readSnippetCss: async () => "",
    readThemeView: async () => null,
    allowViews: async () => undefined,
    readFont: async () => "",
    addFont: async (name: string) => ({ id: name, name }),
    openFolder: async () => "",
  } as unknown) as LensRuntimeContract["themes"];
}

function defaultLogs(): LensRuntimeContract["logs"] {
  const capabilities = {
    driver_available: true,
    reason: "vector SQL unavailable: no such function: vector32",
    semantic_available: false,
    vector_available: false,
  };
  const line = {
    id: "app-test-log-1",
    level: "INFO",
    line_number: 1,
    logger: "egregore.core.agent.base",
    message: "app test log index ready",
    raw: "10:00:00.000 INFO egregore.core.agent.base: app test log index ready",
    raw_hash: "app-test-log-hash",
    seen_at: "2026-06-30T10:00:00Z",
    sent_at: "10:00:00.000",
    session_id: null,
    source_id: "egregore",
    source_path: "/tmp/egregore-debug.log",
    task_id: null,
  };
  return ({
    sources: async () => ({
      capabilities,
      sources: [
        {
          available: true,
          id: "egregore",
          kind: "file",
          label: "Egregore debug",
          live: false,
          path: "/tmp/egregore-debug.log",
        },
        {
          available: true,
          id: "lens",
          kind: "file",
          label: "Current Lens log",
          live: false,
          path: "/tmp/lens.log",
        },
      ],
    }),
    ingest: async () => ({
      capabilities,
      errors: [],
      indexed_chunks: 1,
      indexed_lines: 1,
    }),
    search: async () => ({
      capabilities,
      error: null,
      fallback_scope: "unscoped_legacy",
      lines: [line],
    }),
    semanticSearch: async () => ({
      capabilities,
      fallback_scope: null,
      hits: [],
      unavailable_reason: "vector SQL unavailable: no such function: vector32",
    }),
    facets: async () => ({
      components: ["egregore.core.agent.base"],
      levels: ["INFO"],
      max_time: "2026-06-30T10:00:00Z",
      min_time: "2026-06-30T10:00:00Z",
      sources: ["egregore"],
    }),
    window: async () => ({ fallback_scope: null, lines: [line] }),
  } as unknown) as LensRuntimeContract["logs"];
}

export interface AppTestRuntimeOverrides {
  sessions?: Partial<LensRuntimeContract["sessions"]>;
  profiles?: Partial<LensRuntimeContract["profiles"]>;
  providers?: Partial<LensRuntimeContract["providers"]>;
  scaffolds?: Partial<LensRuntimeContract["scaffolds"]>;
  projects?: Partial<LensRuntimeContract["projects"]>;
  actionItems?: Partial<LensRuntimeContract["actionItems"]>;
  themes?: Partial<LensRuntimeContract["themes"]>;
  logs?: Partial<LensRuntimeContract["logs"]>;
}

export function createAppTestRuntime(
  overrides: AppTestRuntimeOverrides = {},
): LensRuntimeContract {
  return createTestRuntime({
    info: { kind: "test", appVersion: "0.1.0" },
    sessions: { ...defaultSessions(), ...(overrides.sessions ?? {}) },
    profiles: { ...defaultProfiles(), ...(overrides.profiles ?? {}) },
    providers: { ...defaultProviders(), ...(overrides.providers ?? {}) },
    scaffolds: { ...defaultScaffolds(), ...(overrides.scaffolds ?? {}) },
    projects: { ...defaultProjects(), ...(overrides.projects ?? {}) },
    actionItems: { ...defaultActionItems(), ...(overrides.actionItems ?? {}) },
    themes: { ...defaultThemes(), ...(overrides.themes ?? {}) },
    logs: { ...defaultLogs(), ...(overrides.logs ?? {}) },
  });
}
