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
    listStates: async () => ({ states: [] }),
    onStateChanged: async () => () => {},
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
    readThemeCss: async () => "",
    readSnippetCss: async () => "",
    openFolder: async () => "",
  } as unknown) as LensRuntimeContract["themes"];
}

export interface AppTestRuntimeOverrides {
  sessions?: Partial<LensRuntimeContract["sessions"]>;
  profiles?: Partial<LensRuntimeContract["profiles"]>;
  providers?: Partial<LensRuntimeContract["providers"]>;
  scaffolds?: Partial<LensRuntimeContract["scaffolds"]>;
  projects?: Partial<LensRuntimeContract["projects"]>;
  actionItems?: Partial<LensRuntimeContract["actionItems"]>;
  themes?: Partial<LensRuntimeContract["themes"]>;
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
  });
}
