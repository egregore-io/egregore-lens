// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentAttachOverlay } from "./AgentAttachOverlay";
import { AgentPageDeco } from "./AgentPageDeco";
import { AgentGrantsStore, setAgentGrantsStoreForTest } from "./agentGrantsStore";
import { AgentProjectsStore, setAgentProjectsStoreForTest } from "./agentProjectsStore";
import { SkillCatalogStore, setSkillCatalogStoreForTest } from "./skillCatalogStore";
import type { NexusMember, NexusRuntime } from "./model";
import type { NexusUi } from "./runtime";
import type { NexusSnapshot } from "./store";

const MEMBER: NexusMember = {
  agentId: "agent-harbor",
  name: "Harbor",
  agent: "claude",
  sessionId: "sess-harbor",
  role: "Builder",
  project: "Lens",
  presence: "busy",
  currentWork: "Building UI pages",
};

const RUNTIME: NexusRuntime = {
  agentId: "agent-harbor",
  runtimeId: "sess-harbor",
  harness: "claude",
  active: true,
  presence: "busy",
  cwd: "/work/lens",
  startedAt: Date.now() - 3_600_000,
} as NexusRuntime;

const cleanupUis = new Set<NexusUi>();

function makeMockUi(options?: {
  writeSkillScope?: ReturnType<typeof vi.fn>;
  writeMcpGrant?: ReturnType<typeof vi.fn>;
  addMember?: ReturnType<typeof vi.fn>;
  removeMember?: ReturnType<typeof vi.fn>;
  grantsFail?: boolean;
}) {
  const snap: NexusSnapshot = {
    status: {
      connected: true,
      gatewayUrl: "http://local-test",
      localOperatorName: "operator",
    } as NexusSnapshot["status"],
    gatewayOffline: false,
    sourceEpoch: 1,
    threads: [],
    members: [MEMBER],
    runtimes: [RUNTIME],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };
  const openSurface = vi.fn();
  const openConversation = vi.fn();
  const ui = {
    store: {
      subscribe: () => () => {},
      getSnapshot: () => snap,
      refresh: vi.fn(async () => {}),
    },
    openConversation,
    ctx: {
      nav: { openSurface },
      backend: { invoke: vi.fn(async () => ({})) },
    },
  } as unknown as NexusUi;

  const writeSkillScope = options?.writeSkillScope ?? vi.fn(async () => {});
  const writeMcpGrant = options?.writeMcpGrant ?? vi.fn(async () => {});
  const addMember = options?.addMember ?? vi.fn(async () => {});
  const removeMember = options?.removeMember ?? vi.fn(async () => {});

  setAgentGrantsStoreForTest(
    ui,
    new AgentGrantsStore({
      readAgentGrants: async () =>
        options?.grantsFail
          ? {
              library: null,
              config: null,
              hubEffective: null,
              toolRequirements: null,
              readOnly: false,
              hubReadOnly: false,
              readFailed: true,
            }
          : {
              library: {
                skills: [
                  {
                    name: "nexus-bus",
                    description: "Send and receive bus messages",
                    source: "nexus",
                    locked: true,
                    allowedTools: [],
                    requiredMcpServers: ["nexus-bus"],
                  },
                  {
                    name: "frontend-design",
                    description: "Interface craft and layout",
                    source: "user",
                    locked: false,
                    allowedTools: [],
                    requiredMcpServers: ["browser"],
                  },
                  {
                    name: "review-guide",
                    description: "Structured code review",
                    source: "user",
                    locked: false,
                    allowedTools: [],
                    requiredMcpServers: [],
                  },
                ],
                hubProviders: [
                  {
                    id: "nexus-bus",
                    label: "Nexus",
                    connected: true,
                    locked: true,
                    tools: [{ name: "dm", description: "Send a message" }],
                  },
                  {
                    id: "browser",
                    label: "Browser",
                    connected: true,
                    locked: false,
                    tools: [
                      { name: "open_page", description: "Open a page" },
                      { name: "take_picture", description: "Capture the viewport" },
                    ],
                  },
                  {
                    id: "calendar",
                    label: "Calendar",
                    connected: false,
                    locked: false,
                    tools: [{ name: "list_events", description: "List events" }],
                  },
                ],
                customMcpServers: [],
              } as never,
              config: {
                version: 1,
                multiGroupMode: false,
                groups: {},
                agentGroups: {},
                scopes: {
                  "agent:agent-harbor": {
                    skills: { "frontend-design": { enabled: true } },
                  },
                },
                projectMembers: {
                  "p-lens": { "agent-harbor": { roleId: "builder" } },
                },
                effective: {
                  harness: "claude",
                  cascade: [],
                  effectiveSkillNames: ["nexus-bus", "frontend-design"],
                  launchConfig: null,
                  provenance: {},
                },
              },
              hubEffective: {
                agentId: "agent-harbor",
                revision: 3,
                providers: [
                  {
                    providerId: "nexus-bus",
                    displayName: "Nexus",
                    online: true,
                    globalEnabled: true,
                    allowed: true,
                    canGrantForAgent: false,
                    tools: [
                      { toolId: "dm", allowed: true, globalEnabled: true, canGrantForAgent: false },
                    ],
                  },
                  {
                    providerId: "browser",
                    displayName: "Browser",
                    online: true,
                    globalEnabled: true,
                    allowed: true,
                    canGrantForAgent: true,
                    tools: [
                      { toolId: "open_page", allowed: true, globalEnabled: true, canGrantForAgent: true },
                      { toolId: "take_picture", allowed: false, globalEnabled: true, canGrantForAgent: true },
                    ],
                  },
                  {
                    providerId: "calendar",
                    displayName: "Calendar",
                    online: false,
                    reason: "OAuth token expired",
                    globalEnabled: true,
                    allowed: false,
                    canGrantForAgent: true,
                    tools: [
                      { toolId: "list_events", allowed: false, globalEnabled: true, canGrantForAgent: true },
                    ],
                  },
                ],
              } as never,
              toolRequirements: null,
              readOnly: false,
              hubReadOnly: false,
            },
      writeSkillScope: writeSkillScope as never,
      writeMcpGrant: writeMcpGrant as never,
      subscribeInvalidation: () => () => {},
    }),
  );

  setAgentProjectsStoreForTest(
    ui,
    new AgentProjectsStore({
      readProjects: async () => ({
        allProjects: [
          { id: "p-lens", name: "Lens" },
          { id: "p-nexus", name: "Nexus" },
        ],
        projectReads: {},
        readFailed: false,
      }),
      addMember: addMember as never,
      removeMember: removeMember as never,
      subscribeInvalidation: () => () => {},
    }),
  );

  setSkillCatalogStoreForTest(
    ui,
    new SkillCatalogStore({
      readCatalog: async () => ({ packs: [], foundSkills: [] }),
      readSkillText: async () => ({ text: "# Skill instructions", sha256: "test-sha" }),
      subscribeInvalidation: () => () => {},
    }),
  );

  cleanupUis.add(ui);
  return {
    ui,
    writeSkillScope,
    writeMcpGrant,
    addMember,
    removeMember,
    openSurface,
    openConversation,
  };
}

afterEach(() => {
  cleanup();
  for (const ui of cleanupUis) {
    setAgentGrantsStoreForTest(ui, null);
    setAgentProjectsStoreForTest(ui, null);
    setSkillCatalogStoreForTest(ui, null);
  }
  cleanupUis.clear();
  vi.restoreAllMocks();
});

describe("AgentAttachOverlay", () => {
  it("renders Skills 3-column layout, toggles a skill optimistically, and handles Escape (search then close)", async () => {
    const { ui, writeSkillScope } = makeMockUi();
    const onClose = vi.fn();

    render(
      <AgentAttachOverlay
        ui={ui}
        member={MEMBER}
        kind="skills"
        onSwitchKind={vi.fn()}
        onClose={onClose}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("frontend-design")).toBeTruthy();
    });
    expect(screen.getByText("review-guide")).toBeTruthy();

    const toggle = screen.getByRole("switch", { name: "review-guide" });
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(writeSkillScope).toHaveBeenCalledTimes(1);
    });

    const search = screen.getByRole("textbox", { name: "Find a skill" }) as HTMLInputElement;
    fireEvent.change(search, { target: { value: "review" } });
    expect(search.value).toBe("review");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(search.value).toBe("");
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("uses human tool/server titles, shows wire name only in detail, omits unstated capability guesses, and shows amber Sign in again", async () => {
    const { ui, writeMcpGrant } = makeMockUi();

    render(
      <AgentAttachOverlay
        ui={ui}
        member={MEMBER}
        kind="tools"
        onSwitchKind={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Open page")).toBeTruthy();
    });
    expect(screen.getByText("Take picture")).toBeTruthy();
    expect(screen.getAllByText("Nexus").length).toBeGreaterThan(0);
    expect(screen.queryByText("nexus-bus")).toBeNull();
    expect(screen.queryByText("open_page")).toBeNull();
    expect(screen.getAllByText("Sign in again").length).toBeGreaterThan(0);

    // Open tool detail: wire name appears only here, and guessed "What it does" is absent
    fireEvent.click(screen.getByText("Open page"));
    await waitFor(() => {
      expect(screen.getByText("browser__open_page")).toBeTruthy();
    });
    expect(screen.queryByText("What it does")).toBeNull();

    const toggle = screen.getByRole("switch", { name: "Take picture" });
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(writeMcpGrant).toHaveBeenCalledTimes(1);
    });
  });

  it("opens Attach overlay directly from Brief params and returns to chat on Back", async () => {
    const { ui, openConversation } = makeMockUi();

    render(
      <AgentPageDeco
        ui={ui}
        member={MEMBER}
        initialTab="tools"
        initialGroup="browser"
        initialItem="tool:browser/open_page"
        initialFrom="brief"
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("agent-attach-tools")).toBeTruthy();
      expect(screen.getByText("browser__open_page")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Back to Harbor" }));
    expect(openConversation).toHaveBeenCalledTimes(1);
  });

  it("renders Projects 2-column layout and joins an unattached project", async () => {
    const { ui, addMember } = makeMockUi();

    render(
      <AgentAttachOverlay
        ui={ui}
        member={MEMBER}
        kind="projects"
        onSwitchKind={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Nexus/i })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Nexus/i }));
    await waitFor(() => {
      expect(screen.getByText(/As what should it join/i)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Without a role/i }));
    await waitFor(() => {
      expect(addMember).toHaveBeenCalledWith({
        agentId: "agent-harbor",
        projectId: "p-nexus",
        roleId: null,
      });
    });
  });

  it("shows distinct failure message instead of empty copy when grants read fails", async () => {
    const { ui } = makeMockUi({ grantsFail: true });

    render(
      <AgentAttachOverlay
        ui={ui}
        member={MEMBER}
        kind="skills"
        onSwitchKind={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Could not load skills right now.")).toBeTruthy();
    });
  });
});
