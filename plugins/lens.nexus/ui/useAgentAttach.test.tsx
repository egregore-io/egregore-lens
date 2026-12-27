// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentGrantsStore,
  setAgentGrantsStoreForTest,
} from "./agentGrantsStore";
import {
  AgentProjectsStore,
  setAgentProjectsStoreForTest,
} from "./agentProjectsStore";
import type { NexusMember, NexusRuntime } from "./model";
import type { NexusUi } from "./runtime";
import {
  SKILL_CATALOG_CHANGED,
  SkillCatalogStore,
  setSkillCatalogStoreForTest,
  useSkillCatalogFact,
} from "./skillCatalogStore";
import type { NexusSnapshot } from "./store";
import { useAgentAttach } from "./useAgentAttach";

function makeMember(): NexusMember {
  return {
    agentId: "agent-harbor",
    name: "Harbor",
    agent: "claude",
    sessionId: "sess-harbor",
    presence: "busy",
    role: null,
    currentWork: null,
  };
}

function makeUi() {
  const snapshot: NexusSnapshot = {
    status: { connected: true, gatewayUrl: "http://local-test" } as NexusSnapshot["status"],
    gatewayOffline: false,
    sourceEpoch: 1,
    threads: [],
    members: [makeMember()],
    runtimes: [
      {
        agentId: "agent-harbor",
        runtimeId: "sess-harbor",
        harness: "claude",
        active: true,
        cwd: "/work/lens",
      } as NexusRuntime,
    ],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };
  return {
    store: {
      subscribe: () => () => {},
      getSnapshot: () => snapshot,
    },
    ctx: { nav: { openSurface: vi.fn() } },
  } as unknown as NexusUi;
}

const cleanupUis = new Set<NexusUi>();

afterEach(() => {
  cleanup();
  for (const ui of cleanupUis) {
    setSkillCatalogStoreForTest(ui, null);
    setAgentGrantsStoreForTest(ui, null);
    setAgentProjectsStoreForTest(ui, null);
  }
  cleanupUis.clear();
  vi.restoreAllMocks();
});

describe("Agent attach shared stores and useAgentAttach", () => {
  it("shares ONE skill catalog read across two mounted views, retries after failure, loads SKILL.md on demand, and renews on events", async () => {
    const ui = makeUi();
    cleanupUis.add(ui);

    let catalogReads = 0;
    let textReads = 0;
    let failOnce = true;
    let notifyCatalog: (() => void) | null = null;

    setSkillCatalogStoreForTest(
      ui,
      new SkillCatalogStore({
        readCatalog: async () => {
          catalogReads += 1;
          if (failOnce) {
            failOnce = false;
            return { packs: [], foundSkills: [], readFailed: true };
          }
          return {
            packs: [],
            foundSkills: [
              {
                id: "sk:review",
                name: "review",
                description: "Review code",
                origin: "own",
                programs: ["claude"],
                folders: [],
                url: null,
                needs: [],
                moreFiles: false,
                inPack: false,
              },
            ],
            readFailed: false,
          };
        },
        readSkillText: async () => {
          textReads += 1;
          return { text: "# Review\nCheck craft.", sha256: "abc" };
        },
        subscribeInvalidation: (fn) => {
          notifyCatalog = fn;
          return () => {
            notifyCatalog = null;
          };
        },
      }),
    );

    setAgentGrantsStoreForTest(
      ui,
      new AgentGrantsStore({
        readAgentGrants: async () => ({
          library: {
            skills: [
              {
                name: "review",
                description: "Review code",
                source: "user",
                locked: false,
                allowedTools: [],
                requiredMcpServers: [],
              },
            ],
            hubProviders: [],
            customMcpServers: [],
          },
          config: {
            version: 1,
            multiGroupMode: false,
            groups: {},
            agentGroups: {},
            scopes: {},
            effective: {
              harness: "claude",
              cascade: [],
              effectiveSkillNames: ["review"],
              launchConfig: null,
              provenance: {},
            },
          },
          hubEffective: null,
          toolRequirements: null,
          readOnly: false,
          hubReadOnly: false,
        }),
        subscribeInvalidation: () => () => {},
      }),
    );

    setAgentProjectsStoreForTest(
      ui,
      new AgentProjectsStore({
        readProjects: async () => ({
          allProjects: [{ id: "p-lens", name: "Lens" }],
          projectReads: {},
        }),
        subscribeInvalidation: () => () => {},
      }),
    );

    const member = makeMember();
    const viewA = renderHook(() => useAgentAttach(ui, member, { kind: "skills" }));
    const viewB = renderHook(() => useSkillCatalogFact(ui, ["/work/lens"]));

    await waitFor(() => {
      expect(viewB.result.current.status).toBe("unavailable");
    });
    expect(catalogReads).toBe(1);

    // Reopen retries failed catalog read once and succeeds
    viewA.unmount();
    viewB.unmount();
    const reopened = renderHook(() =>
      useAgentAttach(ui, member, { kind: "skills", initialItemId: "skill:review" }),
    );
    await waitFor(() => {
      expect(reopened.result.current.selectedSkillText).toBe("# Review\nCheck craft.");
    });
    expect(catalogReads).toBe(2);
    expect(textReads).toBe(1);

    // Event renews catalog
    act(() => {
      notifyCatalog?.();
    });
    await waitFor(() => {
      expect(catalogReads).toBe(3);
    });
    expect(SKILL_CATALOG_CHANGED).toBeTruthy();
  });
});
