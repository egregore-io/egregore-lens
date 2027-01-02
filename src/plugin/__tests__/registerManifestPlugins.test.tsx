// @vitest-environment jsdom
// P1-7 — the manifest-fed surface plane: promotion, registration, lazy
// activation, both-ways bind cross-check, fail-alone isolation.
import {
  listFooterRailSections,
  listInlineRailSections,
  listWorkspaceRailBlocks,
} from "@/ui/features/projects/projectRailSlots";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Calls through unchanged; lets the C35 open tests count host-owned reports.
vi.mock("@/stores/userActions/userActionErrors", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/stores/userActions/userActionErrors")>();
  return { ...actual, surfaceUserActionError: vi.fn(actual.surfaceUserActionError) };
});
import { surfaceUserActionError } from "@/stores/userActions/userActionErrors";
import { recentInteractions } from "@/lib/interactionLog";
import { ProjectIntegrationBento } from "@/ui/extensions/projects-dashboard/ProjectIntegrationBento";
import { projectIntegrationViewRef } from "@/ui/extensions/projects-dashboard/projectIntegrationNavigation";
import { useProjectLinkedFleet } from "@/ui/extensions/projects-dashboard/useProjectLinkedFleet";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import {
  listRegisteredExtensions,
  registerBundledExtension,
  unregisterExtension,
} from "@/stores/extensions/extensionHost";
import { ACTION_BOARD_EXTENSION_META, registerActionBoardExtension } from "@/ui/extensions/action-board/register";
import { buildExtensionSurfaceOpenInputs } from "@/stores/extensions/extensionStore";
import { openTaskInRail, openTaskTab, openTaskTabReplacing } from "@/plugin/taskDiscussionSideOpen";
import { PROJECTS_EXTENSION_META, registerProjectsExtension } from "@/ui/extensions/projects-dashboard/register";
import { goToSource } from "@/ui/features/references/chips/referenceSource";
import * as referenceLoaders from "@/ui/features/references/chips/referenceLoaders";
import {
  LayoutStoreProvider,
  useLayoutPort,
} from "@/stores/workbench/layout";
import {
  NavigationProvider,
  useNavigation,
} from "@/stores/workbench/navigation/NavigationProvider";
import type { ComponentType } from "react";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import type { ExtensionSurfaceRenderProps } from "@/ports/extensions/ExtensionPort";
import type {
  ProjectActionItemsSource,
  ProjectFleetLinkRow,
  ProjectIntegrationContribution,
  ProjectIntegrationOpenTarget,
  ProjectIntegrationRenderProps,
  ProjectIntegrationRuntimeLink,
  ProjectRuntimeLinkActions,
  RuntimeLinkResult,
} from "@/ports/extensions/ProjectIntegrationPort";
import type { WorkbenchPane } from "@/ui/workbench/protocol/panes";
import { surfaceIdsInTree } from "@/ui/workbench/protocol/layoutReducer";
import { RegionFrame } from "@/ui/workbench/layout/RegionFrame";
import { TiledLayout } from "@/ui/workbench/layout/TiledLayout";
import {
  buildSurfaceContract,
  buildSurfaceContractFromInstance,
  createNoopCompositionBus,
  createUnavailableCapabilities,
  DEFAULT_HEADER_CHROME,
  memoryCompositionStorage,
} from "@/ui/workbench/contracts";
import {
  getChatPaneBindingResolverRegistration,
  registerChatPaneBindingResolver,
  resolveChatPaneBinding,
  type ChatPaneBinding,
} from "@/ui/workbench/protocol/chatPaneBinding";
import {
  clearPanePickerContributionsForTest,
  listPanePickerContributions,
  panePickerOpenInput,
} from "@/ui/workbench/protocol/panePickerContribution";
import { createProjectRuntimeLinkActions } from "@/ui/extensions/projects-dashboard/projectRuntimeLinkActions";
import { loadManifests, promoteManifest } from "../loadManifests";
import type { PluginManifest } from "../manifest";
import {
  __resetPluginActivations,
  PluginNavBridge,
  registerManifestPlugins,
  mountReviewedPlugin,
  useHookRequestPluginActivation,
  type PluginEntries,
} from "../registerManifestPlugins";
import {
  clearSettingsContributionsForTest,
  listSettingsContributions,
} from "@/ui/features/app-pages/settings/settingsContribution";
import type { PluginContext } from "../context";
import type { LensPlugin } from "../plugin";

const NEXUS_LIKE = {
  id: "lens.testnexus",
  name: "Test Nexus",
  version: "0.0.1",
  contributes: {
    surfaces: [
      {
        id: "home",
        label: "Home",
        slot: "main",
        chrome: "main",
        headerInset: "offset",
      },
      { id: "pane", label: "Pane", slot: "right", chrome: "inspector" },
    ],
    rail: [{ id: "home-section", placement: "section", label: "Test Nexus" }],
    commands: [{ id: "open-home", title: "Test: open home" }],
  },
  capabilities: ["storage"],
  activation: ["onSurface:home"],
};

async function realNexusManifestRaw() {
  return (await import("../../../plugins/lens.nexus/lens-plugin.json")).default;
}

function expectRealNexusBornNativeShape(manifest: PluginManifest) {
  const surfaces = manifest.contributes.surfaces ?? [];
  expect(surfaces.map((surface) => surface.id)).toEqual([
    "nexus",
    "nexus-agents",
    "nexus-channels",
    "nexus-jobs",
    "nexus-settings",
    "nexus-mcps",
    "nexus-skills",
    "nexus-archived-threads",
    "nexus-conversation",
    "nexus-pane",
    "nexus-context",
    "nexus-agent-brief",
    "nexus-thread-brief",
  ]);

  const byId = new Map(surfaces.map((surface) => [surface.id, surface]));
  expect(byId.get("nexus")).toMatchObject({
    slot: "main",
    chrome: "main",
    headerInset: "offset",
    restorableParams: ["view", "section", "harness", "agentId", "sessionId", "gatewayUrl", "node"],
  });
  expect(byId.get("nexus-archived-threads")).toMatchObject({
    slot: "main",
    chrome: "main",
    headerInset: "offset",
    listed: false,
  });
  expect(byId.get("nexus-conversation")).toMatchObject({
    slot: "main",
    chrome: "main",
    headerInset: "under",
    headerRightControls: true,
    presentation: "chat",
    listed: false,
    restorableParams: ["mode", "target", "me", "view", "projectId", "agentId", "sessionId", "gatewayUrl", "node", "threadId"],
  });
  expect(byId.get("nexus-pane")).toMatchObject({
    slot: "right",
    chrome: "inspector",
    listed: false,
    regionClaim: "exclusive",
    companionOf: "nexus",
  });
  expect(byId.get("nexus-side-chat")).toBeUndefined();
  expect(byId.get("nexus-agent-brief")).toMatchObject({
    slot: "right",
    chrome: "inspector",
    presentation: "inspector",
    listed: false,
    restorableParams: ["target", "agentId", "sessionId", "gatewayUrl", "node"],
  });
  expect([...manifest.capabilities].sort()).toEqual([
    "events:fleet",
    "events:hook-requests",
    "events:runtime-snapshot",
    "events:session-stream",
    "events:terminal",
    "kernel:chat-plane",
    "kernel:terminal",
    "network:localhost",
    "plugin:lens.action-board:open",
    "sidecar",
    "storage",
    "storage:data",
  ]);
  expect(manifest.backend).toEqual({
    kind: "python",
    module: "lens_nexus_plugin.backend",
  });
  expect(manifest.sidecars).toEqual([
    {
      id: "gateway",
      command: ["nexus", "daemon"],
      health: { kind: "http", url: "/api/v1/health" },
      restart: "backoff",
    },
  ]);
  expect(manifest.activation).toEqual([
    "onSurface:nexus",
    "onSurface:nexus-agents",
    "onSurface:nexus-jobs",
    "onSurface:nexus-settings",
  ]);
}

function entriesWith(plugin: LensPlugin): PluginEntries {
  return { "lens.testnexus": async () => ({ default: plugin }) };
}

const GOOD_PLUGIN: LensPlugin = {
  activate(ctx) {
    ctx.surfaces.bind("home", () => <div>home-surface-content</div>);
    ctx.surfaces.bind("pane", () => <div>pane-content</div>);
    ctx.rail.bind("home-section", () => <div>rail-content</div>);
    ctx.commands.bind("open-home", () => ctx.nav.openSurface("home"));
  },
};

function paneProps(pane: Partial<WorkbenchPane> = {}): ExtensionSurfaceRenderProps {
  return {
    chat: null,
    contract: {} as ExtensionSurfaceRenderProps["contract"],
    extension: {} as ExtensionSurfaceRenderProps["extension"],
    pane: { params: {}, ...pane } as unknown as WorkbenchPane,
    surface: {} as ExtensionSurfaceRenderProps["surface"],
    updateParams: () => {},
  };
}

type NavProbe = {
  layout: ReturnType<typeof useLayoutPort>;
  navigation: ReturnType<typeof useNavigation>;
};

const testRuntime = createTestRuntime();

function PluginNavWrapper({
  children,
  onProbe,
}: {
  children: React.ReactNode;
  onProbe: (probe: NavProbe) => void;
}) {
  function Probe() {
    onProbe({ layout: useLayoutPort(), navigation: useNavigation() });
    return null;
  }
  return (
    <LensRuntimeProvider runtime={testRuntime}>
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <SessionStoreProvider>
            <LayoutStoreProvider ephemeral>
              <SettingsProvider>
                <NavigationProvider>
                  <PluginNavBridge />
                  <Probe />
                  {children}
                </NavigationProvider>
              </SettingsProvider>
            </LayoutStoreProvider>
          </SessionStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>
  );
}

afterEach(cleanup);
beforeEach(() => {
  __resetPluginActivations();
  clearPanePickerContributionsForTest();
  clearSettingsContributionsForTest();
  for (const registered of listRegisteredExtensions()) {
    if (registered.id === "lens.nexus" || registered.id.startsWith("lens.test")) {
      unregisterExtension(registered.id);
    }
  }
});

it("activates hook-request providers in the workbench with no plugin surface mounted", async () => {
  const attention = {
    id: "lens.testattention",
    name: "Attention",
    version: "1.0.0",
    capabilities: ["events:hook-requests"],
  };
  const ordinary = { id: "lens.testordinary", name: "Ordinary", version: "1.0.0" };
  const getSnapshot = vi.fn(() => []);
  const unsubscribe = vi.fn();
  const activate = vi.fn((ctx: PluginContext) => {
    ctx.waitingAgentRequests?.bind({ getSnapshot, subscribe: () => unsubscribe });
  });
  const loadOrdinary = vi.fn(async () => ({ default: { activate: vi.fn() } }));
  const result = registerManifestPlugins({
    manifests: loadManifests(() => [attention, ordinary].map((raw) => ({ folder: raw.id, raw }))),
    entries: {
      [attention.id]: async () => ({ default: { activate } }),
      [ordinary.id]: loadOrdinary,
    },
  });
  expect(result.failed).toEqual([]);
  expect(activate).not.toHaveBeenCalled();

  function Workbench({ enabled }: { enabled: boolean }) {
    useHookRequestPluginActivation(enabled);
    return null;
  }

  const workbench = render(<Workbench enabled={false} />);
  expect(activate).not.toHaveBeenCalled();
  workbench.rerender(<Workbench enabled />);
  await waitFor(() => expect(activate).toHaveBeenCalledTimes(1));
  expect(getSnapshot).toHaveBeenCalledTimes(1);
  expect(loadOrdinary).not.toHaveBeenCalled();
  await act(() => unregisterExtension(attention.id));
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});

it("registers rail intent per surface without activating the plugin or changing placement", () => {
  const raw = {
    ...NEXUS_LIKE,
    contributes: {
      ...NEXUS_LIKE.contributes,
      surfaces: [
        { ...NEXUS_LIKE.contributes.surfaces[0], railBehavior: "follow" },
        NEXUS_LIKE.contributes.surfaces[1],
      ],
    },
  };
  const loader = vi.fn(async () => ({ default: GOOD_PLUGIN }));
  const result = registerManifestPlugins({
    manifests: loadManifests(() => [{ folder: raw.id, raw }]),
    entries: { [raw.id]: loader },
  });
  expect(result.failed).toEqual([]);
  const extension = listRegisteredExtensions().find((item) => item.id === raw.id)!;
  expect(extension.surfaces[0]).toMatchObject({ railBehavior: "follow", preferredSlot: "main" });
  expect(extension.surfaces[1]?.railBehavior).toBeUndefined();
  expect(extension.surfaces[1]?.preferredSlot).toBe("right");
  expect(loader).not.toHaveBeenCalled();
});

it("offers a plugin's Workspace block without starting the plugin or taking over the rail", () => {
  const raw = {
    ...NEXUS_LIKE,
    contributes: {
      ...NEXUS_LIKE.contributes,
      rail: [{ id: "today", placement: "workspace", label: "Today" }],
    },
  };
  const loader = vi.fn(async () => ({ default: GOOD_PLUGIN }));
  registerManifestPlugins({
    manifests: loadManifests(() => [{ folder: raw.id, raw }]),
    entries: { [raw.id]: loader },
  });
  const mine = <T extends { extension: { id: string } }>(items: T[]) =>
    items.filter((item) => item.extension.id === raw.id);
  expect(mine(listWorkspaceRailBlocks()).map(({ rail }) => rail.label)).toEqual(["Today"]);
  expect(mine(listInlineRailSections())).toEqual([]);
  expect(mine(listFooterRailSections())).toEqual([]);
  expect(loader).not.toHaveBeenCalled();
});

describe("manifest-owned branding", () => {
  it("shares the declared logo with picker and extension before activation", () => {
    const raw = {
      ...NEXUS_LIKE,
      logo: "assets/mark.svg",
      contributes: {
        ...NEXUS_LIKE.contributes,
        panePicker: [{ id: "branded", title: "Branded", surfaceId: "pane", icon: "MessageSquarePlus" }],
      },
    };
    const loader = vi.fn(async () => ({ default: GOOD_PLUGIN }));
    const result = registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: raw.id, raw }]),
      entries: { [raw.id]: loader },
      logoAssets: { "../../plugins/lens.testnexus/assets/mark.svg": "/assets/mark.svg" },
    });
    expect(result.failed).toEqual([]);
    const extension = listRegisteredExtensions().find((item) => item.id === raw.id)!;
    const picker = listPanePickerContributions()[0]!;
    expect(picker.Icon).toBe(extension.Icon);
    const { container } = render(<extension.Icon className="brand" />);
    expect((container.firstElementChild as HTMLElement).style.maskImage).toContain("/assets/mark.svg");
    expect(loader).not.toHaveBeenCalled();
  });

  it("fails only the plugin declaring a missing logo", () => {
    const raw = { ...NEXUS_LIKE, logo: "missing.svg" };
    const sibling = { id: "lens.testother", name: "Other", version: "1.0.0" };
    const result = registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: raw.id, raw }, { folder: sibling.id, raw: sibling }]),
      entries: {},
      logoAssets: {},
    });
    expect(result.registered).toEqual([sibling.id]);
    expect(result.failed).toEqual([{ pluginId: raw.id, error: expect.stringContaining("#logo asset not found") }]);
    expect(listRegisteredExtensions().some((item) => item.id === raw.id)).toBe(false);
  });

  it("loads the official Nexus asset through the generic bundled path", async () => {
    const raw = await realNexusManifestRaw();
    expect(raw.logo).toBe("assets/logo.svg");
    const result = registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.nexus", raw }]),
      entries: {},
    });
    expect(result.failed).toEqual([]);
    const extension = listRegisteredExtensions().find((item) => item.id === "lens.nexus")!;
    // Several entries of one plugin are told apart by their own icons.
    expect(listPanePickerContributions().filter((item) => item.owner === "plugin:lens.nexus")
      .map(({ title, icon, Icon }) => [title, icon, Icon])).toEqual([
      ["Agents", "Users", undefined], ["Channels", "Hash", undefined], ["Jobs", "RefreshCw", undefined],
    ]);
    const { container } = render(<extension.Icon />);
    const logoUrl = (await import("../../../plugins/lens.nexus/assets/logo.svg?url")).default;
    expect((container.firstElementChild as HTMLElement).style.maskImage).toBe(`url(${JSON.stringify(logoUrl)})`);
  });
});

describe("promoteManifest", () => {
  it("preserves newer project integration versions for incompatibility UI", () => {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (raw.contributes as Record<string, unknown>).projectIntegrations = [
      {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 2,
        title: "Project threads",
        goToLabel: "Go to thread",
      },
    ];

    const result = promoteManifest("lens.testnexus", raw);
    expect(result.error).toBeNull();
    expect(
      result.manifest?.contributes?.projectIntegrations?.[0]?.version,
    ).toBe(2);
  });

  it("rejects a main surface without headerInset, naming the exact fix", () => {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    delete (raw.contributes as { surfaces: { headerInset?: string }[] })
      .surfaces[0].headerInset;
    const result = promoteManifest("lens.testnexus", raw);
    expect(result.manifest).toBeNull();
    expect(result.error).toContain("[plugin-gate] lens.testnexus");
    expect(result.error).toContain('"headerInset": "offset" | "under"');
  });

  it("rejects folder/id mismatch and unknown capabilities", () => {
    expect(promoteManifest("wrong-folder", NEXUS_LIKE).error).toContain(
      "must match the manifest id",
    );
    const badCap = { ...NEXUS_LIKE, capabilities: ["telepathy"] };
    expect(promoteManifest("lens.testnexus", badCap).error).toContain(
      'unknown capability "telepathy"',
    );
  });

  it("rejects a non-main surface that declares headerInset", () => {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (raw.contributes as { surfaces: { headerInset?: string }[] })
      .surfaces[1].headerInset = "offset";
    const result = promoteManifest("lens.testnexus", raw);
    expect(result.manifest).toBeNull();
    expect(result.error).toContain("[plugin-gate] lens.testnexus");
    expect(result.error).toContain("headerInset is only valid for main surfaces");
    expect(result.error).toContain('Remove "headerInset"');
  });

  it("rejects a non-main surface that declares headerRightControls", () => {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    const contributes = raw.contributes as {
      surfaces: Array<Record<string, unknown>>;
    };
    contributes.surfaces[1]!.headerRightControls = true;
    const result = promoteManifest("lens.testnexus", raw);

    expect(result.manifest).toBeNull();
    expect(result.error).toContain(
      "HeaderRightControls are only valid for main surfaces",
    );
    expect(result.error).toContain('Remove "headerRightControls"');
  });

  it("promotes the real bundled nexus manifest clean", async () => {
    const raw = await realNexusManifestRaw();
    const result = promoteManifest("lens.nexus", raw);
    expect(result.error).toBeNull();
    expectRealNexusBornNativeShape(result.manifest!);
  });
});

describe("plugin settings contributions", () => {
  it("registers plugin settings contributions for the settings left rail", async () => {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    const contributes = raw.contributes as {
      surfaces: Array<Record<string, unknown>>;
      settings?: Array<Record<string, unknown>>;
    };
    contributes.surfaces.push({
      id: "settings-pane",
      label: "Plugin settings",
      slot: "main",
      chrome: "main",
      headerInset: "offset",
    });
    contributes.settings = [
      {
        id: "settings",
        title: "Plugin settings",
        category: "plugin",
        surfaceId: "settings-pane",
        dataBoundary: "plugin",
        rail: { label: "Plugin settings", order: 50 },
        sectionTabs: true,
        sections: [{ key: "voice", title: "Voice" }],
        rows: [{ id: "models", section: "voice", label: "Voice models" }],
      },
    ];

    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw }]),
      entries: entriesWith({
        activate(ctx) {
          ctx.surfaces.bind("home", () => <div />);
          ctx.surfaces.bind("pane", () => <div />);
          ctx.surfaces.bind("settings-pane", () => <div />);
          ctx.rail.bind("home-section", () => <div />);
        },
      }),
    });

    expect(listSettingsContributions()).toContainEqual(
      expect.objectContaining({
        id: "plugin:lens.testnexus:settings",
        owner: "plugin:lens.testnexus",
        title: "Plugin settings",
        dataBoundary: { kind: "plugin" },
        rail: expect.objectContaining({ label: "Plugin settings" }),
        sectionTabs: true,
        sections: [{ key: "voice", title: "Voice" }],
        rows: [{ id: "models", section: "voice", label: "Voice models" }],
        render: { surfaceId: "extension:lens.testnexus:settings-pane" },
      }),
    );
  });

  it("rejects plugin settings that reference undeclared surfaces", () => {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    const contributes = raw.contributes as {
      settings?: Array<Record<string, unknown>>;
    };
    contributes.settings = [
      {
        id: "settings",
        title: "Plugin settings",
        category: "plugin",
        surfaceId: "missing-pane",
        dataBoundary: "plugin",
      },
    ];

    const result = registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw }]),
      entries: entriesWith(GOOD_PLUGIN),
    });

    expect(result.failed[0]?.error).toContain(
      'settings("settings") references undeclared surface "missing-pane"',
    );
    expect(listSettingsContributions()).toEqual([]);
  });
});

describe("registerManifestPlugins", () => {
  it("registers and lazily binds a manifest-declared project integration", async () => {
    const refreshActionItems = vi.fn(async () => []);
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (raw.contributes as Record<string, unknown>).projectIntegrations = [
      {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Project threads",
        goToLabel: "Go to thread",
      },
    ];
    const plugin: LensPlugin = {
      activate(ctx) {
        ctx.surfaces.bind("home", () => <div />);
        ctx.surfaces.bind("pane", () => <div />);
        ctx.rail.bind("home-section", () => <div />);
        ctx.commands.bind("open-home", () => undefined);
        ctx.projectIntegrations.bind("nexus", {
          actionItems: {
            getSnapshot: () => [],
            subscribe: () => () => undefined,
            refresh: refreshActionItems,
          },
          Render: ({ projectId }) => <div>threads:{projectId}</div>,
          open: ({ projectId, selectedId }) => ({
            extensionId: "lens.testnexus",
            surfaceId: "home",
            params: { projectId, ...(selectedId ? { target: selectedId } : {}) },
          }),
        });
      },
    };

    const result = registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw }]),
      entries: entriesWith(plugin),
    });

    expect(result.failed).toEqual([]);
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    expect(registered.projectIntegrations).toMatchObject([
      {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
      },
    ]);
    expect(registered.projectIntegrations[0]!.activation?.getSnapshot()).toEqual({
      status: "idle",
    });
    const Render = registered.projectIntegrations[0]!.Render;
    render(
      <Render
        mode="summary"
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
      />,
    );
    expect(await screen.findByText("threads:project-7")).toBeTruthy();
    expect(registered.projectIntegrations[0]!.activation?.getSnapshot()).toEqual({
      status: "ready",
    });
    await expect(
      registered.projectIntegrations[0]!.actionItems?.refresh(),
    ).resolves.toEqual([]);
    expect(refreshActionItems).toHaveBeenCalledOnce();
  });

  it("fails activation when projectIntegrations.bind uses an undeclared id", async () => {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (raw.contributes as Record<string, unknown>).projectIntegrations = [
      {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Project threads",
        goToLabel: "Go to thread",
      },
    ];
    const plugin: LensPlugin = {
      activate(ctx) {
        GOOD_PLUGIN.activate(ctx);
        ctx.projectIntegrations.bind("other", {
          Render: () => <div />,
          open: ({ projectId }) => ({
            extensionId: "lens.testnexus",
            surfaceId: "home",
            params: { projectId },
          }),
        });
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw }]),
      entries: entriesWith(plugin),
    });
    const Render = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!.projectIntegrations[0]!.Render;

    render(
      <Render
        mode="summary"
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
      />,
    );

    expect((await screen.findByRole("alert")).textContent).toContain(
      "binds an id not declared",
    );
  });

  it("fails activation when a declared project integration is left unbound", async () => {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (raw.contributes as Record<string, unknown>).projectIntegrations = [
      {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Project threads",
        goToLabel: "Go to thread",
      },
    ];
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw }]),
      entries: entriesWith(GOOD_PLUGIN),
    });
    const Render = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!.projectIntegrations[0]!.Render;

    render(
      <Render
        mode="summary"
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
      />,
    );

    expect((await screen.findByRole("alert")).textContent).toContain("never bound");
  });

  it("opens the provider home without forwarding selectedId while the provider is not ready", () => {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (raw.contributes as Record<string, unknown>).projectIntegrations = [
      {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Project threads",
        goToLabel: "Go to thread",
      },
    ];
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw }]),
      entries: entriesWith(GOOD_PLUGIN),
    });
    const integration = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!.projectIntegrations[0]!;

    expect(
      integration.open({
        projectId: "project-7",
        selectedId: "link-1",
        runtimeLinks: [writerLink("link-1")],
      }),
    ).toEqual({
      extensionId: "lens.testnexus",
      surfaceId: "home",
      params: { projectId: "project-7" },
    });
  });

  it("registers static contributions BEFORE any plugin code loads", () => {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, any>;
    raw.contributes.surfaces[0].cardinality = 1;
    raw.contributes.surfaces[0].initialState = { open: true };
    const loader = vi.fn(async () => ({ default: GOOD_PLUGIN }));
    const result = registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw },
      ]),
      entries: { "lens.testnexus": loader },
    });
    expect(result.registered).toEqual(["lens.testnexus"]);
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    );
    expect(registered).toBeTruthy();
    expect(registered!.surfaces.map((s) => s.id).sort()).toEqual(
      ["home", "pane"],
    );
    expect(registered!.commands.map((command) => command.id)).toEqual([
      "lens.testnexus:open-home",
    ]);
    expect(registered!.surfaces.find((s) => s.id === "home")!.headerInset).toBe("offset");
    expect(registered!.surfaces.find((s) => s.id === "home")).toMatchObject({
      cardinality: 1,
    });
    expect(
      registered!.surfaces.find((s) => s.id === "home")!.instanceState?.create({
        regionId: "main",
        surface: {
          id: "home",
          kind: "extension",
          title: "Home",
          closePolicy: "close-leaf",
          regionAffinity: "main",
          extensionId: "lens.testnexus",
          extensionSurfaceId: "home",
        },
      }),
    ).toEqual({ open: true });
    expect(loader).not.toHaveBeenCalled(); // laziness: no code loaded yet
  });

  it("registers manifest pane picker contributions for declared plugin surfaces", () => {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (raw.contributes as Record<string, unknown>).panePicker = [
      {
        id: "open-pane",
        title: "Open test pane",
        description: "Open the test inspector",
        icon: "MessageSquarePlus",
        category: "test",
        surfaceId: "pane",
        defaultRegion: "right",
        defaultPlacement: "tab",
        params: { source: "manifest" },
      },
    ];
    const loader = vi.fn(async () => ({ default: GOOD_PLUGIN }));

    const result = registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw }]),
      entries: { "lens.testnexus": loader },
    });

    expect(result.failed).toEqual([]);
    expect(listPanePickerContributions()).toEqual([
      expect.objectContaining({
        id: "plugin:lens.testnexus:open-pane",
        owner: "plugin:lens.testnexus",
        title: "Open test pane",
        description: "Open the test inspector",
        icon: "MessageSquarePlus",
        category: "test",
        open: {
          surfaceId: "pane",
          defaultRegion: "right",
          defaultPlacement: "tab",
          params: { source: "manifest" },
        },
      }),
    ]);
    expect(panePickerOpenInput(listPanePickerContributions()[0]!)).toMatchObject(
      {
        kind: "extension",
        extensionId: "lens.testnexus",
        extensionSurfaceId: "pane",
        regionAffinity: "right",
        placement: "tab",
      },
    );
    expect(loader).not.toHaveBeenCalled();
  });

  it("rejects manifest pane picker entries for undeclared plugin surfaces", () => {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (raw.contributes as Record<string, unknown>).panePicker = [
      {
        id: "missing",
        title: "Missing pane",
        surfaceId: "missing-pane",
      },
    ];

    const result = registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw }]),
      entries: entriesWith(GOOD_PLUGIN),
    });

    expect(result.registered).toEqual([]);
    expect(result.failed[0]).toMatchObject({ pluginId: "lens.testnexus" });
    expect(result.failed[0].error).toContain("contributes.panePicker");
    expect(result.failed[0].error).toContain("missing-pane");
    expect(listPanePickerContributions()).toEqual([]);
  });

  it("registers the bundled nexus statically-declared shell before any plugin code loads", async () => {
    const raw = await realNexusManifestRaw();
    const loader = vi.fn(async () => ({ default: GOOD_PLUGIN }));
    const result = registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.nexus", raw }]),
      entries: { "lens.nexus": loader },
    });

    expect(result.registered).toEqual(["lens.nexus"]);
    expect(result.failed).toEqual([]);
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.nexus",
    );
    expect(registered).toBeTruthy();
    expect(listSettingsContributions()).toContainEqual(expect.objectContaining({
      id: "plugin:lens.nexus:settings",
      sectionTabs: true,
      sections: expect.arrayContaining([expect.objectContaining({ key: "memory" })]),
      rows: expect.arrayContaining([expect.objectContaining({ id: "limits", section: "memory" })]),
    }));
    expect(registered!.surfaces.map((surface) => surface.id)).toEqual([
      "nexus",
      "nexus-agents",
      "nexus-channels",
      "nexus-jobs",
      "nexus-settings",
      "nexus-mcps",
      "nexus-skills",
      "nexus-archived-threads",
      "nexus-conversation",
      "nexus-pane",
      "nexus-context",
      "nexus-agent-brief",
      "nexus-thread-brief",
    ]);
    expect(
      registered!.surfaces.find((surface) => surface.id === "nexus")!
        .headerInset,
    ).toBe("offset");
    expect(
      registered!.surfaces.find(
        (surface) => surface.id === "nexus-conversation",
      )!.headerInset,
    ).toBe("under");
    expect(registered!.commands.map((command) => command.id)).toEqual([
      "lens.nexus:open-dashboard",
      "lens.nexus:open-links",
      "lens.nexus:open-manager",
    ]);
    expect(loader).not.toHaveBeenCalled();
  });

  it("switches an open surface to the new module without waking the retired owner", async () => {
    const raw = { ...NEXUS_LIKE, id: "lens.testworkspace", capabilities: [],
      contributes: { surfaces: [NEXUS_LIKE.contributes.surfaces[0]] } };
    const item = loadManifests(() => [{ folder: raw.id, raw }])[0]!;
    const workspace = (label: string): LensPlugin => ({
      activate(ctx) { ctx.surfaces.bind("home", () => <div>{label}</div>); },
    });
    const old = await mountReviewedPlugin(item, workspace("Original workspace"), "");
    const extension = listRegisteredExtensions().find(e => e.id === item.pluginId)!;
    const Render = extension.surfaces.find(s => s.id === "home")!.Render;
    render(<Render {...paneProps()} />);
    expect(await screen.findByText("Original workspace")).toBeTruthy();
    await act(async () => { await old(); });
    const replacement = await mountReviewedPlugin(item, workspace("Updated workspace"), "");
    expect(await screen.findByText("Updated workspace")).toBeTruthy();
    await act(async () => { await replacement(); });
  });

  it("lazy-activates on first surface render and renders the bound component", async () => {
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: NEXUS_LIKE },
      ]),
      entries: entriesWith(GOOD_PLUGIN),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((s) => s.id === "home")!.Render;
    render(<Render {...paneProps()} />);
    await waitFor(() =>
      expect(screen.getByText("home-surface-content")).toBeTruthy(),
    );
  });

  it("forwards WorkbenchPane.paneContextBinding to the plugin Render props (C16 T7b carrier)", async () => {
    const CTX_PLUGIN: LensPlugin = {
      activate(ctx) {
        ctx.surfaces.bind("home", (props) => (
          <div>ctx:{props.paneContextBinding?.subject.id ?? "none"}</div>
        ));
        ctx.surfaces.bind("pane", () => <div>pane-content</div>);
        ctx.rail.bind("home-section", () => <div>rail-content</div>);
        ctx.commands.bind("open-home", () => ctx.nav.openSurface("home"));
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: NEXUS_LIKE },
      ]),
      entries: entriesWith(CTX_PLUGIN),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((s) => s.id === "home")!.Render;
    render(
      <Render
        {...paneProps({
          paneContextBinding: { subject: { kind: "lens.thread", id: "CTX-OK" } },
        })}
      />,
    );
    await waitFor(() => expect(screen.getByText("ctx:CTX-OK")).toBeTruthy());
  });

  it("forwards WorkbenchPane.contextScopeBinding to the plugin Render props (C17 carrier)", async () => {
    const SCOPE_PLUGIN: LensPlugin = {
      activate(ctx) {
        ctx.surfaces.bind("home", (props) => (
          <div>
            scope:
            {props.contextScopeBinding?.mode === "fixed"
              ? props.contextScopeBinding.target.id
              : "none"}
          </div>
        ));
        ctx.surfaces.bind("pane", () => <div>pane-content</div>);
        ctx.rail.bind("home-section", () => <div>rail-content</div>);
        ctx.commands.bind("open-home", () => ctx.nav.openSurface("home"));
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: NEXUS_LIKE },
      ]),
      entries: entriesWith(SCOPE_PLUGIN),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((s) => s.id === "home")!.Render;
    render(
      <Render
        {...paneProps({
          contextScopeBinding: {
            mode: "fixed",
            target: { kind: "egregore.session", id: "SESSION-OK" },
          },
        })}
      />,
    );
    await waitFor(() =>
      expect(screen.getByText("scope:SESSION-OK")).toBeTruthy(),
    );
  });

  it("forwards plugin surface title updates through the lazy surface bind", async () => {
    const hostUpdateParams = vi.fn();
    const TITLE_PLUGIN: LensPlugin = {
      activate(ctx) {
        ctx.surfaces.bind("home", (props) => (
          <button
            type="button"
            onClick={() =>
              props.updateParams(
                { mode: "thread", target: "egregore-lens" },
                { title: "# egregore-lens" },
              )
            }
          >
            Select chat
          </button>
        ));
        ctx.surfaces.bind("pane", () => <div>pane-content</div>);
        ctx.rail.bind("home-section", () => <div>rail-content</div>);
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: NEXUS_LIKE },
      ]),
      entries: entriesWith(TITLE_PLUGIN),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((s) => s.id === "home")!.Render;
    render(<Render {...{ ...paneProps(), updateParams: hostUpdateParams }} />);

    fireEvent.click(await screen.findByText("Select chat"));

    expect(hostUpdateParams).toHaveBeenCalledWith(
      { mode: "thread", target: "egregore-lens" },
      { title: "# egregore-lens" },
    );
  });

  it("forwards props.close when a layout-backed SurfaceContract owns a real close delegate", async () => {
    const hostClose = vi.fn();
    const CLOSE_PLUGIN: LensPlugin = {
      activate(ctx) {
        ctx.surfaces.bind("home", (props) => (
          <button type="button" onClick={() => props.close?.()}>
            Close tab
          </button>
        ));
        ctx.surfaces.bind("pane", () => <div>pane-content</div>);
        ctx.rail.bind("home-section", () => <div>rail-content</div>);
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: NEXUS_LIKE },
      ]),
      entries: entriesWith(CLOSE_PLUGIN),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((s) => s.id === "home")!.Render;
    const base = paneProps();
    const layoutContract = buildSurfaceContractFromInstance({
      surface: {
        id: "surf-layout-1",
        kind: "extension",
        title: "Home",
        closePolicy: "close-leaf",
        regionAffinity: "main",
        extensionId: "lens.testnexus",
        extensionSurfaceId: "home",
      },
      active: true,
      frame: "tile",
      header: DEFAULT_HEADER_CHROME,
      layoutActions: {
        closeSurface: hostClose,
      },
    });
    expect(layoutContract.actions.canClose).toBe(true);
    render(<Render {...{ ...base, contract: layoutContract }} />);

    fireEvent.click(await screen.findByText("Close tab"));
    expect(hostClose).toHaveBeenCalledTimes(1);
    expect(hostClose).toHaveBeenCalledWith("surf-layout-1");
  });

  // Cold-loading the conversation plugin can outlast the default timeout on CI.
  // Let this test finish its cleanup before the next surface mounts.
  it("omits props.close and omits Conversation's Close button for a native host-shaped SurfaceContract with no close delegate", { timeout: 30_000 }, async () => {
    const prevResizeObserver = globalThis.ResizeObserver;
    const prevWindowResizeObserver = window.ResizeObserver;
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;
    window.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;
    try {
      const { makeConversation } = await import(
        "../../../plugins/lens.nexus/ui/components/Conversation"
      );
      const { NexusUi } = await import(
        "../../../plugins/lens.nexus/ui/runtime"
      );
      const { exactAgentSideChatTarget } = await import(
        "../../../plugins/lens.nexus/ui/exactAgentSideChat"
      );
      const { createChatPlaneContract } = await import("../chat-plane");

      const gatewayUrl = "http://127.0.0.1:7777";
      const specialist = { gatewayUrl, agentId: "a_ace", sessionId: "s_1" };
      const ui = new NexusUi({
        backend: {
          invoke: vi.fn(async (verb: string) => {
            if (verb === "status") {
              return {
                configured: true,
                connected: true,
                writeAuthenticated: true,
                gatewayUrl,
                recordingMode: "gateway",
                sourceGeneration: "gen-1",
              };
            }
            if (verb === "members") {
              return {
                members: [
                  {
                    name: "ace",
                    agentId: "a_ace",
                    sessionId: "s_1",
                    agent: "claude",
                    presence: "online",
                  },
                ],
              };
            }
            if (verb === "threads") return { threads: [] };
            if (verb === "runtimes") return { runtimes: [] };
            if (verb === "queue_snapshot") {
              return {
                target: "ace",
                sessionId: "s_1",
                sourceGeneration: "gen-1",
                turnActive: false,
                steerCapability: "none",
                seq: 0,
                revision: 0,
                commands: [],
                sessionNotRetained: true,
                retiredReason: "session_not_retained",
              };
            }
            return {};
          }),
        },
        events: { on: () => () => {} },
        storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
        fail: vi.fn(),
        chatPlane: createChatPlaneContract(),
      } as unknown as ConstructorParameters<typeof NexusUi>[0]);
      await ui.store.refresh();

      const seenProps: Array<(() => void) | undefined> = [];
      const SideChat = makeConversation(ui);
      const NATIVE_PLUGIN: LensPlugin = {
        activate(ctx) {
          ctx.surfaces.bind("home", (props) => {
            seenProps.push(props.close);
            return <SideChat {...props} />;
          });
          ctx.surfaces.bind("pane", () => <div>pane-content</div>);
          ctx.rail.bind("home-section", () => <div>rail-content</div>);
        },
      };
      registerManifestPlugins({
        manifests: loadManifests(() => [
          { folder: "lens.testnexus", raw: NEXUS_LIKE },
        ]),
        entries: entriesWith(NATIVE_PLUGIN),
      });
      const registered = listRegisteredExtensions().find(
        (extension) => extension.id === "lens.testnexus",
      )!;
      const Render = registered.surfaces.find((s) => s.id === "home")!.Render;

      // Native host-shaped contract matching NativePaneWindow.tsx (no layoutActions)
      const nativeContract = buildSurfaceContractFromInstance({
        surface: {
          id: "surf-native-1",
          kind: "extension",
          title: "ace",
          closePolicy: "close-leaf",
          regionAffinity: "right",
          extensionId: "lens.testnexus",
          extensionSurfaceId: "home",
        },
        active: true,
        frame: "native",
        header: DEFAULT_HEADER_CHROME,
      });
      expect(typeof nativeContract.actions.close).toBe("function");
      expect(nativeContract.actions.canClose).toBe(false);

      // Direct buildSurfaceContract without canClose: true also keeps close disabled.
      const directContract = buildSurfaceContract({
        identity: {
          surfaceId: "surf-direct-1",
          kind: "extension",
          extensionId: "lens.testnexus",
          extensionSurfaceId: "home",
        },
        title: "ace",
        active: true,
        chrome: {
          regionId: "right",
          header: DEFAULT_HEADER_CHROME,
          frame: "native",
          safeAreaClassName: DEFAULT_HEADER_CHROME.safeAreaClassName,
        },
        capabilities: createUnavailableCapabilities("test"),
        actions: {
          updateParams() {},
          focus() {},
          close: vi.fn(),
        },
        bus: createNoopCompositionBus(),
        storage: memoryCompositionStorage("surf-direct-1"),
      });
      expect(directContract.actions.canClose).toBe(false);

      const ghostTarget = exactAgentSideChatTarget(specialist, "ace", "project-7");
      const base = paneProps({
        params: ghostTarget.params,
        chatBinding: ghostTarget.chatBinding,
        active: true,
      });

      const view = render(
        <LensRuntimeProvider runtime={testRuntime}>
          <Render {...{ ...base, contract: nativeContract }} />
        </LensRuntimeProvider>,
      );
      const notice = await screen.findByTestId("nexus-session-not-retained");
      expect(notice.textContent).toContain("This session no longer exists");
      expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
      expect(seenProps.every((value) => value === undefined)).toBe(true);

      view.rerender(
        <LensRuntimeProvider runtime={testRuntime}>
          <Render {...{ ...base, contract: directContract }} />
        </LensRuntimeProvider>,
      );
      expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
      expect(seenProps.every((value) => value === undefined)).toBe(true);
      ui.dispose();
    } finally {
      cleanup();
      globalThis.ResizeObserver = prevResizeObserver;
      window.ResizeObserver = prevWindowResizeObserver;
    }
  });

  it("seats manifest-declared HeaderRightControls through the lazy surface bind", async () => {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    const contributes = raw.contributes as {
      surfaces: Array<Record<string, unknown>>;
    };
    contributes.surfaces[0]!.headerRightControls = true;
    const plugin: LensPlugin = {
      activate(ctx) {
        (
          ctx.surfaces.bind as unknown as (
            id: string,
            render: ComponentType<unknown>,
            options: {
              HeaderRightControls: ComponentType<{
                active?: boolean;
                pane: WorkbenchPane;
              }>;
            },
          ) => void
        )("home", () => <div>home</div>, {
          HeaderRightControls: ({ active, pane }) => (
            <div
              data-active={String(active)}
              data-target={String(pane.params?.target ?? "")}
            >
              header-right
            </div>
          ),
        });
        ctx.surfaces.bind("pane", () => <div />);
        ctx.rail.bind("home-section", () => <div />);
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw }]),
      entries: entriesWith(plugin),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const HeaderRightControls = registered.surfaces.find((surface) =>
      surface.id === "home"
    )!.HeaderRightControls;
    expect(HeaderRightControls).toBeTypeOf("function");
    if (!HeaderRightControls) throw new Error("HeaderRightControls missing");

    render(
      <HeaderRightControls
        active
        pane={
          {
            active: true,
            params: { target: "core-leads" },
          } as unknown as WorkbenchPane
        }
        updateParams={() => {}}
      />,
    );

    await waitFor(() =>
      expect(screen.getByText("header-right")).toBeTruthy(),
    );
    expect(screen.getByText("header-right").getAttribute("data-active")).toBe(
      "true",
    );
    expect(screen.getByText("header-right").getAttribute("data-target")).toBe(
      "core-leads",
    );
  });

  it("activation failure renders the gate-error panel, not a blank", async () => {
    const broken: LensPlugin = {
      activate() {
        throw new Error("kaboom in activate");
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: NEXUS_LIKE },
      ]),
      entries: entriesWith(broken),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((s) => s.id === "home")!.Render;
    render(<Render {...paneProps()} />);
    const panel = await screen.findByTestId("plugin-gate-error");
    expect(panel.textContent).toContain("kaboom in activate");
  });

  it("gate cross-check: binding an undeclared id fails activation loudly", async () => {
    const overbinder: LensPlugin = {
      activate(ctx) {
        ctx.surfaces.bind("home", () => <div />);
        ctx.surfaces.bind("pane", () => <div />);
        ctx.surfaces.bind("smuggled", () => <div />);
        ctx.rail.bind("home-section", () => <div />);
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: NEXUS_LIKE },
      ]),
      entries: entriesWith(overbinder),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((s) => s.id === "home")!.Render;
    render(<Render {...paneProps()} />);
    const panel = await screen.findByTestId("plugin-gate-error");
    expect(panel.textContent).toContain('surfaces.bind("smuggled")');
    expect(panel.textContent).toContain("not declared in the manifest");
  });

  it("gate cross-check: bound HeaderRightControls require a manifest seat declaration", async () => {
    const plugin: LensPlugin = {
      activate(ctx) {
        ctx.surfaces.bind("home", () => <div />, {
          HeaderRightControls: () => <div>header-right</div>,
        });
        ctx.surfaces.bind("pane", () => <div />);
        ctx.rail.bind("home-section", () => <div />);
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: NEXUS_LIKE },
      ]),
      entries: entriesWith(plugin),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((s) => s.id === "home")!.Render;
    render(<Render {...paneProps()} />);
    const panel = await screen.findByTestId("plugin-gate-error");

    expect(panel.textContent).toContain('surfaces.bind("home")');
    expect(panel.textContent).toContain('"headerRightControls": true');
  });

  it("gate cross-check: a declared surface left unbound fails activation", async () => {
    const underbinder: LensPlugin = {
      activate(ctx) {
        ctx.surfaces.bind("home", () => <div />);
        ctx.rail.bind("home-section", () => <div />);
        // "pane" declared but never bound
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: NEXUS_LIKE },
      ]),
      entries: entriesWith(underbinder),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((s) => s.id === "home")!.Render;
    render(<Render {...paneProps()} />);
    const panel = await screen.findByTestId("plugin-gate-error");
    expect(panel.textContent).toContain('surface "pane" is declared');
    expect(panel.textContent).toContain("never bound");
  });

  it("a failing manifest fails ALONE — the good plugin still registers", () => {
    const bad = { ...NEXUS_LIKE, id: "lens.testbad", capabilities: ["nope"] };
    const result = registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testbad", raw: bad },
        { folder: "lens.testnexus", raw: NEXUS_LIKE },
      ]),
      entries: entriesWith(GOOD_PLUGIN),
    });
    expect(result.registered).toEqual(["lens.testnexus"]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].pluginId).toBe("lens.testbad");
  });

  it("gate rejects a main surface without headerInset through the manifest door", () => {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    delete (raw.contributes as { surfaces: { headerInset?: string }[] })
      .surfaces[0].headerInset;
    const result = registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw },
      ]),
      entries: entriesWith(GOOD_PLUGIN),
    });
    expect(result.registered).toEqual([]);
    expect(result.failed[0]).toMatchObject({ pluginId: "lens.testnexus" });
    expect(result.failed[0].error).toContain("[plugin-gate] lens.testnexus");
    expect(result.failed[0].error).toContain('"headerInset": "offset" | "under"');
  });

  it("gate rejects non-main headerInset through the manifest door", () => {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (raw.contributes as { surfaces: { headerInset?: string }[] })
      .surfaces[1].headerInset = "offset";
    const result = registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw },
      ]),
      entries: entriesWith(GOOD_PLUGIN),
    });
    expect(result.registered).toEqual([]);
    expect(result.failed[0]).toMatchObject({ pluginId: "lens.testnexus" });
    expect(result.failed[0].error).toContain(
      "headerInset is only valid for main surfaces",
    );
  });

  it("exposes ctx.chatPlane only when the kernel:chat-plane capability is declared", async () => {
    const seen: Array<PluginContext["chatPlane"]> = [];
    const probe: LensPlugin = {
      activate(ctx) {
        seen.push(ctx.chatPlane);
        ctx.surfaces.bind("home", () => <div>home</div>);
        ctx.surfaces.bind("pane", () => <div />);
        ctx.rail.bind("home-section", () => <div />);
      },
    };
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    raw.capabilities = ["storage", "kernel:chat-plane"];
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw },
      ]),
      entries: entriesWith(probe),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((surface) => surface.id === "home")!
      .Render;
    render(<Render {...paneProps()} />);
    await screen.findByText("home");

    expect(seen[0]?.buildConversation).toEqual(expect.any(Function));
    const contract = seen[0]!.buildConversation({
      identity: {
        chatId: "plugin:test",
        scope: "primary",
        presentation: "conversation",
      },
      transcript: { messages: [], rows: [] },
      composer: { submit: async () => {} },
    });
    expect(contract.core.identity.chatId).toBe("plugin:test");
  });

  it("exposes ctx.terminal only when the kernel:terminal capability is declared", async () => {
    const seen: Array<PluginContext["terminal"]> = [];
    const probe: LensPlugin = {
      activate(ctx) {
        seen.push(ctx.terminal);
        ctx.surfaces.bind("home", () => <div>home</div>);
        ctx.surfaces.bind("pane", () => <div />);
        ctx.rail.bind("home-section", () => <div />);
      },
    };
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    raw.capabilities = ["storage", "kernel:terminal"];
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw }]),
      entries: entriesWith(probe),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((surface) => surface.id === "home")!
      .Render;
    render(<Render {...paneProps()} />);
    await screen.findByText("home");

    expect(seen[0]?.registerProvider).toEqual(expect.any(Function));
    expect(seen[0]?.open).toEqual(expect.any(Function));
  });

  it("terminal plane rejects registering a provider outside the plugin namespace", async () => {
    const errors: unknown[] = [];
    const probe: LensPlugin = {
      activate(ctx) {
        try {
          ctx.terminal?.registerProvider("lens.plugins.other.terminal", {
            connect: async () => ({
              onOutput: () => () => undefined,
              write: () => undefined,
              resize: () => undefined,
              close: () => undefined,
            }),
          });
        } catch (error) {
          errors.push(error);
        }
        ctx.surfaces.bind("home", () => <div>home</div>);
        ctx.surfaces.bind("pane", () => <div />);
        ctx.rail.bind("home-section", () => <div />);
      },
    };
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    raw.capabilities = ["storage", "kernel:terminal"];
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw }]),
      entries: entriesWith(probe),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((surface) => surface.id === "home")!
      .Render;
    render(<Render {...paneProps()} />);
    await screen.findByText("home");

    expect(String(errors[0])).toMatch(/must be under "lens\.plugins\.testnexus\."/);
  });

  it("ctx.terminal.open reaches PluginNavBridge and opens a main terminal surface with the binding", async () => {
    const terminalBinding = {
      endpoint: {
        providerId: "lens.plugins.testnexus.terminal",
        endpointId: "agent:helper",
        title: "helper",
        writable: true,
      },
    };
    const termPlugin: LensPlugin = {
      activate(ctx) {
        ctx.surfaces.bind("home", () => (
          <div>
            <button
              type="button"
              onClick={() =>
                ctx.terminal?.open(terminalBinding, {
                  title: "helper terminal",
                  placement: "tab",
                })
              }
            >
              Open terminal
            </button>
          </div>
        ));
        ctx.surfaces.bind("pane", () => <div />);
        ctx.rail.bind("home-section", () => <div />);
      },
    };
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    raw.capabilities = ["storage", "kernel:terminal"];
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw }]),
      entries: entriesWith(termPlugin),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((surface) => surface.id === "home")!
      .Render;
    let probe: NavProbe | null = null;
    const current = () => {
      if (!probe) throw new Error("probe not mounted");
      return probe;
    };
    const terminalSurface = () =>
      Object.values(current().layout.state.surfaces).find(
        (surface) => surface.kind === "terminal",
      );

    render(
      <PluginNavWrapper onProbe={(next) => { probe = next; }}>
        <Render {...paneProps()} />
      </PluginNavWrapper>,
    );
    await screen.findByText("Open terminal");

    fireEvent.click(screen.getByText("Open terminal"));

    await waitFor(() => expect(terminalSurface()).toBeDefined());
    const surface = terminalSurface()!;
    expect(surface.terminalBinding).toEqual(terminalBinding);
    expect(surface.title).toBe("helper terminal");
    // opened into the main region as the active surface (placement: "tab")
    expect(current().layout.state.regions.main.activeSurfaceId).toBe(surface.id);
  });

  it("terminal main view: Back leaves it and Forward restores it (history round-trip)", async () => {
    const terminalBinding = {
      endpoint: {
        providerId: "lens.plugins.testnexus.terminal",
        endpointId: "agent:helper",
        title: "helper",
        writable: true,
      },
    };
    const probePlugin: LensPlugin = {
      activate(ctx) {
        ctx.surfaces.bind("home", () => <div>home surface</div>);
        ctx.surfaces.bind("pane", () => <div />);
        ctx.rail.bind("home-section", () => <div />);
      },
    };
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    raw.capabilities = ["storage", "kernel:terminal"];
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw }]),
      entries: entriesWith(probePlugin),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((surface) => surface.id === "home")!
      .Render;
    let probe: NavProbe | null = null;
    const current = () => {
      if (!probe) throw new Error("probe not mounted");
      return probe;
    };
    const activeMain = () => {
      const id = current().layout.state.regions.main.activeSurfaceId;
      return id ? current().layout.state.surfaces[id] : undefined;
    };

    render(
      <PluginNavWrapper onProbe={(next) => { probe = next; }}>
        <Render {...paneProps()} />
      </PluginNavWrapper>,
    );
    await screen.findByText("home surface");

    // Establish a non-terminal prior MAIN view.
    current().navigation.to({
      kind: "extension-surface",
      extensionId: "lens.testnexus",
      extensionSurfaceId: "home",
      params: {},
    });
    await waitFor(() => expect(activeMain()?.extensionSurfaceId).toBe("home"));

    // Navigate to the terminal main view.
    current().navigation.to({
      kind: "terminal",
      terminalBinding,
      title: "helper terminal",
    });
    await waitFor(() => expect(activeMain()?.kind).toBe("terminal"));
    expect(activeMain()?.terminalBinding).toEqual(terminalBinding);

    // Back leaves the terminal and restores the prior extension surface.
    expect(current().navigation.canGoBack).toBe(true);
    current().navigation.back();
    await waitFor(() => expect(activeMain()?.extensionSurfaceId).toBe("home"));
    expect(activeMain()?.kind).not.toBe("terminal");

    // Forward restores the terminal main view with the same binding.
    current().navigation.forward();
    await waitFor(() => expect(activeMain()?.kind).toBe("terminal"));
    expect(activeMain()?.terminalBinding).toEqual(terminalBinding);
  });

  it("rejects forced image attachments for default-unavailable plugin chat-plane conversations", async () => {
    const seen: Array<PluginContext["chatPlane"]> = [];
    const probe: LensPlugin = {
      activate(ctx) {
        seen.push(ctx.chatPlane);
        ctx.surfaces.bind("home", () => <div>home</div>);
        ctx.surfaces.bind("pane", () => <div />);
        ctx.rail.bind("home-section", () => <div />);
      },
    };
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    raw.capabilities = ["storage", "kernel:chat-plane"];
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw },
      ]),
      entries: entriesWith(probe),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((surface) => surface.id === "home")!
      .Render;
    render(<Render {...paneProps()} />);
    await screen.findByText("home");

    const contract = seen[0]!.buildConversation({
      identity: {
        chatId: "plugin:test",
        scope: "primary",
        presentation: "conversation",
      },
      transcript: { messages: [], rows: [] },
      composer: { submit: async () => {} },
    });

    await expect(
      contract.core.composer.submit({
        text: "hello",
        attachments: [
          { media_kind: "image", mime_type: "image/png", path: "/tmp/cat.png" },
        ],
      }),
    ).rejects.toThrow("plugin chat conversations carry no session add-ons");
  });

  it("forwards forced image attachments for plugin chat-plane conversations that declare image support", async () => {
    const seen: Array<PluginContext["chatPlane"]> = [];
    const submitted: unknown[] = [];
    const probe: LensPlugin = {
      activate(ctx) {
        seen.push(ctx.chatPlane);
        ctx.surfaces.bind("home", () => <div>home</div>);
        ctx.surfaces.bind("pane", () => <div />);
        ctx.rail.bind("home-section", () => <div />);
      },
    };
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    raw.capabilities = ["storage", "kernel:chat-plane"];
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw },
      ]),
      entries: entriesWith(probe),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((surface) => surface.id === "home")!
      .Render;
    render(<Render {...paneProps()} />);
    await screen.findByText("home");

    const contract = seen[0]!.buildConversation({
      identity: {
        chatId: "plugin:test",
        scope: "primary",
        presentation: "conversation",
      },
      transcript: { messages: [], rows: [] },
      composer: {
        submit: async (input) => {
          submitted.push(input);
        },
      },
      addOns: {
        attachments: {
          available: true,
          kinds: ["image"],
        },
      },
    });

    await contract.core.composer.submit({
      text: "hello",
      attachments: [
        { media_kind: "image", mime_type: "image/png", path: "/tmp/cat.png" },
      ],
    });

    expect(submitted).toEqual([
      {
        text: "hello",
        attachments: [
          { media_kind: "image", mime_type: "image/png", path: "/tmp/cat.png" },
        ],
      },
    ]);
  });

  it("rejects forced image attachments when a plugin declares attachments without image kind support", async () => {
    const seen: Array<PluginContext["chatPlane"]> = [];
    const submitted = vi.fn();
    const probe: LensPlugin = {
      activate(ctx) {
        seen.push(ctx.chatPlane);
        ctx.surfaces.bind("home", () => <div>home</div>);
        ctx.surfaces.bind("pane", () => <div />);
        ctx.rail.bind("home-section", () => <div />);
      },
    };
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    raw.capabilities = ["storage", "kernel:chat-plane"];
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw },
      ]),
      entries: entriesWith(probe),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((surface) => surface.id === "home")!
      .Render;
    render(<Render {...paneProps()} />);
    await screen.findByText("home");

    const contract = seen[0]!.buildConversation({
      identity: {
        chatId: "plugin:test",
        scope: "primary",
        presentation: "conversation",
      },
      transcript: { messages: [], rows: [] },
      composer: { submit: submitted },
      addOns: {
        attachments: {
          available: true,
          kinds: [],
        },
      },
    });

    await expect(
      contract.core.composer.submit({
        text: "hello",
        attachments: [
          { media_kind: "image", mime_type: "image/png", path: "/tmp/cat.png" },
        ],
      }),
    ).rejects.toThrow("This conversation cannot send image attachments.");
    expect(submitted).not.toHaveBeenCalled();
  });

  it("withholds ctx.chatPlane from plugins without the capability", async () => {
    let seen: PluginContext["chatPlane"] | "unset" = "unset";
    const probe: LensPlugin = {
      activate(ctx) {
        seen = ctx.chatPlane;
        ctx.surfaces.bind("home", () => <div>home</div>);
        ctx.surfaces.bind("pane", () => <div />);
        ctx.rail.bind("home-section", () => <div />);
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: NEXUS_LIKE },
      ]),
      entries: entriesWith(probe),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((surface) => surface.id === "home")!
      .Render;
    render(<Render {...paneProps()} />);
    await screen.findByText("home");
    expect(seen).toBeUndefined();
  });

  it("real nexus fails loudly when the chat-plane capability is missing", async () => {
    const raw = structuredClone(await realNexusManifestRaw()) as Record<string, unknown>;
    raw.capabilities = (raw.capabilities as string[]).filter(
      (capability) => capability !== "kernel:chat-plane",
    );
    const nexus = (await import("../../../plugins/lens.nexus/ui/index")).default;
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.nexus", raw }]),
      entries: {
        "lens.nexus": async () => ({ default: nexus as unknown as LensPlugin }),
      },
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.nexus",
    )!;
    const Render = registered.surfaces.find((surface) => surface.id === "nexus")!
      .Render;
    render(<Render {...paneProps()} />);
    const panel = await screen.findByTestId("plugin-gate-error");
    expect(panel.textContent).toContain('Declare capability "kernel:chat-plane"');
  });
});

describe("chat plane resolver ownership through the host (C13 §1)", () => {
  const RESOLVER_ID = "lens.testnexus.conversation";

  function chatPlaneManifest() {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    raw.capabilities = ["storage", "kernel:chat-plane"];
    (raw.contributes as Record<string, unknown>).projectIntegrations = [
      {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Project threads",
        goToLabel: "Go to thread",
      },
    ];
    return raw;
  }

  function integration(pluginId = "lens.testnexus") {
    return listRegisteredExtensions()
      .find((extension) => extension.id === pluginId)!
      .projectIntegrations.find((candidate) => candidate.id === "nexus")!;
  }

  async function activateAndWait(pluginId = "lens.testnexus") {
    integration(pluginId).activation!.activate();
    await waitFor(() =>
      expect(integration(pluginId).activation!.getSnapshot()).toEqual({ status: "ready" }),
    );
  }

  function bindRest(ctx: PluginContext) {
    GOOD_PLUGIN.activate(ctx);
    ctx.projectIntegrations.bind("nexus", {
      Render: () => <div />,
      open: ({ projectId }) => ({
        extensionId: "lens.testnexus",
        surfaceId: "home",
        params: { projectId },
      }),
    });
  }

  it("stamps the plugin id and the current activation; a stale or repeated disposer never removes the successor", async () => {
    const resolve = vi.fn(() => null);
    const resolver = { id: RESOLVER_ID, resolve };
    const disposers: Array<() => void> = [];
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: chatPlaneManifest() }]),
      entries: entriesWith({
        activate(ctx) {
          // Like lens.nexus: drop the previous activation's registration first,
          // then register the SAME resolver object again.
          disposers.at(-1)?.();
          disposers.push(ctx.chatPlane!.registerResolver(resolver));
          bindRest(ctx);
        },
      }),
    });

    await activateAndWait();
    const first = getChatPaneBindingResolverRegistration(RESOLVER_ID);
    expect(first?.owner?.pluginId).toBe("lens.testnexus");
    expect(first?.owner?.activation).toEqual(expect.any(Object));

    integration().activation!.retry();
    await activateAndWait();
    const second = getChatPaneBindingResolverRegistration(RESOLVER_ID);
    expect(second?.owner?.pluginId).toBe("lens.testnexus");
    expect(second?.owner?.activation).not.toBe(first?.owner?.activation);

    disposers[0]!();
    expect(getChatPaneBindingResolverRegistration(RESOLVER_ID)).toEqual(second);
    expect(resolve).not.toHaveBeenCalled();

    disposers[1]!();
    disposers[1]!();
    expect(getChatPaneBindingResolverRegistration(RESOLVER_ID)).toBeNull();
  });

  it("refuses a resolver id outside the plugin's namespace", async () => {
    const errors: unknown[] = [];
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: chatPlaneManifest() }]),
      entries: entriesWith({
        activate(ctx) {
          for (const id of ["lens.other.conversation", "lens.testnexus.nested.conversation"]) {
            try {
              ctx.chatPlane!.registerResolver({ id, resolve: () => null });
            } catch (error) {
              errors.push(error);
            }
          }
          bindRest(ctx);
        },
      }),
    });

    await activateAndWait();

    expect(errors.map(String)).toEqual([
      expect.stringMatching(
        /\[plugin-gate\] lens\.testnexus: chat pane binding resolver "lens\.other\.conversation" must be "lens\.testnexus\.<name>"/,
      ),
      expect.stringMatching(/"lens\.testnexus\.nested\.conversation" must be "lens\.testnexus\.<name>"/),
    ]);
    expect(getChatPaneBindingResolverRegistration("lens.other.conversation")).toBeNull();
    expect(getChatPaneBindingResolverRegistration("lens.testnexus.nested.conversation")).toBeNull();
  });

  it("fails the activation loudly when the plugin does not contain a refused registration", async () => {
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: chatPlaneManifest() }]),
      entries: entriesWith({
        activate(ctx) {
          ctx.chatPlane!.registerResolver({ id: "lens.other.conversation", resolve: () => null });
          bindRest(ctx);
        },
      }),
    });
    const Render = listRegisteredExtensions()
      .find((extension) => extension.id === "lens.testnexus")!
      .surfaces.find((surface) => surface.id === "home")!.Render;
    render(<Render {...paneProps()} />);

    const panel = await screen.findByTestId("plugin-gate-error");
    expect(panel.textContent).toContain('must be "lens.testnexus.<name>"');
  });

  it("refuses a registration from a retired activation's ctx", async () => {
    const contexts: PluginContext[] = [];
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: chatPlaneManifest() }]),
      entries: entriesWith({
        activate(ctx) {
          contexts.push(ctx);
          bindRest(ctx);
        },
      }),
    });
    await activateAndWait();
    integration().activation!.retry();
    await activateAndWait();

    expect(() =>
      contexts[0]!.chatPlane!.registerResolver({ id: RESOLVER_ID, resolve: () => null }),
    ).toThrow(/\[plugin-gate\] lens\.testnexus: .*retired activation/);
    expect(getChatPaneBindingResolverRegistration(RESOLVER_ID)).toBeNull();

    const dispose = contexts[1]!.chatPlane!.registerResolver({ id: RESOLVER_ID, resolve: () => null });
    expect(getChatPaneBindingResolverRegistration(RESOLVER_ID)?.owner?.pluginId).toBe(
      "lens.testnexus",
    );

    const unloading = unregisterExtension("lens.testnexus");
    expect(() =>
      contexts[1]!.chatPlane!.registerResolver({ id: "lens.testnexus.late", resolve: () => null }),
    ).toThrow(/retired activation/);
    await unloading;
    expect(getChatPaneBindingResolverRegistration("lens.testnexus.late")).toBeNull();
    dispose();
  });

  it("refuses a plugin id that a built-in registration already holds", async () => {
    const disposeCore = registerChatPaneBindingResolver({ id: RESOLVER_ID, resolve: () => null });
    const errors: unknown[] = [];
    try {
      registerManifestPlugins({
        manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: chatPlaneManifest() }]),
        entries: entriesWith({
          activate(ctx) {
            try {
              ctx.chatPlane!.registerResolver({ id: RESOLVER_ID, resolve: () => null });
            } catch (error) {
              errors.push(error);
            }
            bindRest(ctx);
          },
        }),
      });
      await activateAndWait();
      expect(String(errors[0])).toMatch(/already registered/);
      expect(getChatPaneBindingResolverRegistration(RESOLVER_ID)?.owner).toBeNull();
    } finally {
      disposeCore();
    }
  });

  // --- host-owned resolver lifetime (C13 §1) --------------------------------
  const BOUND = { resolverId: RESOLVER_ID, target: { id: "a" } } as const;

  function backing(binding: ChatPaneBinding) {
    return { binding, chatId: "backing", sessionId: "s_old" };
  }

  it("a failed activation's retained plane can neither register nor resolve, and does not block the successor", async () => {
    const contexts: PluginContext[] = [];
    let attempt = 0;
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: chatPlaneManifest() }]),
      entries: entriesWith({
        activate(ctx) {
          attempt += 1;
          contexts.push(ctx);
          // Never disposed: the plugin has no deactivate.
          ctx.chatPlane!.registerResolver({ id: RESOLVER_ID, resolve: backing });
          bindRest(ctx);
          if (attempt === 1) throw new Error("activation boom");
        },
      }),
    });
    integration().activation!.activate();
    await waitFor(() =>
      expect(integration().activation!.getSnapshot()).toEqual({
        status: "error",
        message: "activation boom",
      }),
    );

    expect(resolveChatPaneBinding(BOUND)).toBeNull();
    expect(getChatPaneBindingResolverRegistration(RESOLVER_ID)).toBeNull();
    expect(() =>
      contexts[0]!.chatPlane!.registerResolver({ id: "lens.testnexus.late", resolve: backing }),
    ).toThrow(/retired activation/);
    expect(getChatPaneBindingResolverRegistration("lens.testnexus.late")).toBeNull();

    // The successor registers the same id without HMR replacement.
    integration().activation!.retry();
    await activateAndWait();
    expect(getChatPaneBindingResolverRegistration(RESOLVER_ID)).toMatchObject({
      owner: { pluginId: "lens.testnexus" },
      ready: true,
    });
    expect(resolveChatPaneBinding(BOUND)?.chatId).toBe("backing");
  });

  it("a resolver leaked past a held unload is unavailable at once and never revived", async () => {
    let releaseDeactivate: () => void = () => undefined;
    const deactivate = vi.fn(
      () => new Promise<void>((resolve) => {
        releaseDeactivate = resolve;
      }),
    );
    const resolve = vi.fn(backing);
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: chatPlaneManifest() }]),
      entries: entriesWith({
        activate(ctx) {
          ctx.chatPlane!.registerResolver({ id: RESOLVER_ID, resolve });
          bindRest(ctx);
        },
        deactivate,
      }),
    });
    await activateAndWait();
    expect(resolveChatPaneBinding(BOUND)?.sessionId).toBe("s_old");
    resolve.mockClear();

    const unloading = unregisterExtension("lens.testnexus");
    // Admission and use close before any plugin cleanup runs.
    expect(resolveChatPaneBinding(BOUND)).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
    expect(getChatPaneBindingResolverRegistration(RESOLVER_ID)).toBeNull();
    await waitFor(() => expect(deactivate).toHaveBeenCalledOnce());
    expect(resolveChatPaneBinding(BOUND)).toBeNull();

    releaseDeactivate();
    await unloading;
    expect(resolveChatPaneBinding(BOUND)).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("drops a backing whose resolve call retired its own activation", async () => {
    let unloading: Promise<unknown> | undefined;
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: chatPlaneManifest() }]),
      entries: entriesWith({
        activate(ctx) {
          ctx.chatPlane!.registerResolver({
            id: RESOLVER_ID,
            resolve(binding) {
              unloading = unregisterExtension("lens.testnexus");
              return backing(binding);
            },
          });
          bindRest(ctx);
        },
      }),
    });
    await activateAndWait();

    expect(resolveChatPaneBinding(BOUND)).toBeNull();
    await unloading;
  });

  it("drops a backing whose resolve call replaced its own registration", async () => {
    const contexts: PluginContext[] = [];
    let dispose: () => void = () => undefined;
    let swapped = false;
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: chatPlaneManifest() }]),
      entries: entriesWith({
        activate(ctx) {
          contexts.push(ctx);
          dispose = ctx.chatPlane!.registerResolver({
            id: RESOLVER_ID,
            resolve(binding) {
              if (!swapped) {
                swapped = true;
                dispose();
                ctx.chatPlane!.registerResolver({
                  id: RESOLVER_ID,
                  resolve: (next) => ({ binding: next, chatId: "successor" }),
                });
              }
              return backing(binding);
            },
          });
          bindRest(ctx);
        },
      }),
    });
    await activateAndWait();

    expect(resolveChatPaneBinding(BOUND)).toBeNull();
    expect(resolveChatPaneBinding(BOUND)?.chatId).toBe("successor");
  });

  it("retry without the plugin's help: the old resolver is unavailable at once, the same id re-registers without HMR, and a late old cleanup cannot remove it", async () => {
    const resolver = { id: RESOLVER_ID, resolve: vi.fn(backing) };
    const disposers: Array<() => void> = [];
    const errors: unknown[] = [];
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: chatPlaneManifest() }]),
      entries: entriesWith({
        activate(ctx) {
          // Deliberately does NOT dispose the previous activation's registration.
          try {
            disposers.push(ctx.chatPlane!.registerResolver(resolver));
          } catch (error) {
            errors.push(error);
          }
          bindRest(ctx);
        },
        deactivate: () => {
          for (const dispose of disposers) dispose();
        },
      }),
    });
    await activateAndWait();
    const first = getChatPaneBindingResolverRegistration(RESOLVER_ID);
    expect(resolveChatPaneBinding(BOUND)?.chatId).toBe("backing");
    resolver.resolve.mockClear();

    integration().activation!.retry();
    expect(resolveChatPaneBinding(BOUND)).toBeNull();
    expect(resolver.resolve).not.toHaveBeenCalled();

    await activateAndWait();
    expect(errors).toEqual([]);
    const second = getChatPaneBindingResolverRegistration(RESOLVER_ID);
    expect(second?.owner?.activation).not.toBe(first?.owner?.activation);
    expect(second?.ready).toBe(true);

    disposers[0]!();
    expect(getChatPaneBindingResolverRegistration(RESOLVER_ID)).toEqual(second);
    expect(resolveChatPaneBinding(BOUND)?.chatId).toBe("backing");
  });

  it("registers while activating but serves no backing until the activation is ready", async () => {
    const seen: Array<unknown> = [];
    const resolve = vi.fn(backing);
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: chatPlaneManifest() }]),
      entries: entriesWith({
        activate(ctx) {
          ctx.chatPlane!.registerResolver({ id: RESOLVER_ID, resolve });
          seen.push(getChatPaneBindingResolverRegistration(RESOLVER_ID));
          seen.push(resolveChatPaneBinding(BOUND));
          bindRest(ctx);
        },
      }),
    });
    await activateAndWait();

    expect(seen[0]).toMatchObject({ owner: { pluginId: "lens.testnexus" }, ready: false });
    expect(seen[1]).toBeNull();
    expect(resolve).toHaveBeenCalledTimes(0);
    expect(getChatPaneBindingResolverRegistration(RESOLVER_ID)?.ready).toBe(true);
    expect(resolveChatPaneBinding(BOUND)?.chatId).toBe("backing");
  });

  function readyResolverPlugin(resolve = vi.fn(backing)) {
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: chatPlaneManifest() }]),
      entries: entriesWith({
        activate(ctx) {
          ctx.chatPlane!.registerResolver({ id: RESOLVER_ID, resolve });
          bindRest(ctx);
        },
      }),
    });
    return resolve;
  }

  it("retry revokes the outgoing resolver before idle is published, as seen from inside the idle subscriber", async () => {
    const resolve = readyResolverPlugin();
    await activateAndWait();
    resolve.mockClear();
    const atIdle: unknown[] = [];
    const unsubscribe = integration().activation!.subscribe(() => {
      if (integration().activation!.getSnapshot().status !== "idle") return;
      atIdle.push({
        resolved: resolveChatPaneBinding(BOUND),
        registration: getChatPaneBindingResolverRegistration(RESOLVER_ID),
      });
    });
    try {
      integration().activation!.retry();
    } finally {
      unsubscribe();
    }

    expect(atIdle).toEqual([{ resolved: null, registration: null }]);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("a throwing idle subscriber cannot prevent the outgoing resolver's revocation", async () => {
    readyResolverPlugin();
    await activateAndWait();
    const unsubscribe = integration().activation!.subscribe(() => {
      if (integration().activation!.getSnapshot().status === "idle") {
        throw new Error("idle listener boom");
      }
    });
    try {
      expect(() => integration().activation!.retry()).toThrow("idle listener boom");
    } finally {
      unsubscribe();
    }

    expect(resolveChatPaneBinding(BOUND)).toBeNull();
    expect(getChatPaneBindingResolverRegistration(RESOLVER_ID)).toBeNull();
  });

  it("reads the module's default export once; the ready publication uses that captured plugin", async () => {
    let defaultReads = 0;
    const plugin: LensPlugin = {
      activate(ctx) {
        ctx.chatPlane!.registerResolver({ id: RESOLVER_ID, resolve: backing });
        bindRest(ctx);
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: chatPlaneManifest() }]),
      entries: {
        "lens.testnexus": async () => ({
          get default() {
            defaultReads += 1;
            return plugin;
          },
        }),
      },
    });
    await activateAndWait();

    expect(defaultReads).toBe(1);
  });

  /**
   * One module object across activations, like a reload that returns the
   * same module: the plugin keeps its CURRENT disposer in a module variable
   * and its deactivate calls that variable (the lens.nexus pattern).
   */
  function sharedModulePlugin(options: {
    holdFirstActivate?: Promise<void>;
    holdDeactivate?: Promise<void>;
    /** Delay (ms, on the test clock) before the Nth load resolves. */
    loadDelayMs?: (load: number) => number;
  }) {
    const events: string[] = [];
    let current: (() => void) | null = null;
    let count = 0;
    let loads = 0;
    const shared: LensPlugin = {
      async activate(ctx) {
        count += 1;
        const n = count;
        events.push(`activate#${n}`);
        current?.();
        current = ctx.chatPlane!.registerResolver({
          id: RESOLVER_ID,
          resolve: (binding) => ({ binding, chatId: `backing#${n}` }),
        });
        bindRest(ctx);
        if (n === 1 && options.holdFirstActivate) await options.holdFirstActivate;
      },
      async deactivate() {
        events.push("deactivate");
        if (options.holdDeactivate) await options.holdDeactivate;
        current?.();
        current = null;
        events.push("deactivated");
      },
    };
    const moduleObject = { default: shared };
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: chatPlaneManifest() }]),
      entries: {
        "lens.testnexus": async () => {
          loads += 1;
          const delay = options.loadDelayMs?.(loads) ?? 0;
          if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
          return moduleObject;
        },
      },
    });
    return events;
  }

  async function settle(turns = 5) {
    for (let index = 0; index < turns; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  it("a superseded activation's host cleanup runs before the successor activates, so it cannot dispose the successor", async () => {
    let releaseFirst: () => void = () => undefined;
    const events = sharedModulePlugin({
      holdFirstActivate: new Promise<void>((resolve) => {
        releaseFirst = resolve;
      }),
    });
    integration().activation!.activate();
    await waitFor(() => expect(events).toEqual(["activate#1"]));

    integration().activation!.retry();
    expect(resolveChatPaneBinding(BOUND)).toBeNull();
    await settle();
    // The successor has not started while the predecessor is still in activate().
    expect(events).toEqual(["activate#1"]);

    releaseFirst();
    await activateAndWait();
    expect(events).toEqual(["activate#1", "deactivate", "deactivated", "activate#2"]);
    expect(getChatPaneBindingResolverRegistration(RESOLVER_ID)).toMatchObject({
      owner: { pluginId: "lens.testnexus" },
      ready: true,
    });
    expect(resolveChatPaneBinding(BOUND)?.chatId).toBe("backing#2");
  });

  it("a held predecessor deactivate keeps the successor loading (not activated) while revocation stays immediate", async () => {
    let releaseFirst: () => void = () => undefined;
    let releaseDeactivate: () => void = () => undefined;
    const events = sharedModulePlugin({
      holdFirstActivate: new Promise<void>((resolve) => {
        releaseFirst = resolve;
      }),
      holdDeactivate: new Promise<void>((resolve) => {
        releaseDeactivate = resolve;
      }),
    });
    integration().activation!.activate();
    await waitFor(() => expect(events).toEqual(["activate#1"]));
    integration().activation!.retry();
    expect(resolveChatPaneBinding(BOUND)).toBeNull();

    releaseFirst();
    await waitFor(() => expect(events).toEqual(["activate#1", "deactivate"]));
    await settle();
    expect(events).toEqual(["activate#1", "deactivate"]);
    expect(integration().activation!.getSnapshot()).toEqual({ status: "loading" });
    expect(getChatPaneBindingResolverRegistration(RESOLVER_ID)).toBeNull();

    releaseDeactivate();
    await activateAndWait();
    expect(events).toEqual(["activate#1", "deactivate", "deactivated", "activate#2"]);
    expect(resolveChatPaneBinding(BOUND)?.chatId).toBe("backing#2");
  });

  it("a successor from a DIFFERENT module object does not wait; the late old cleanup still runs and cannot touch it", async () => {
    const events: string[] = [];
    let releaseFirst: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let loads = 0;
    // Each load returns a NEW module object with its own module state.
    const freshModule = () => {
      loads += 1;
      const n = loads;
      let current: (() => void) | null = null;
      const plugin: LensPlugin = {
        async activate(ctx) {
          events.push(`activate#${n}`);
          current = ctx.chatPlane!.registerResolver({
            id: RESOLVER_ID,
            resolve: (binding) => ({ binding, chatId: `backing#${n}` }),
          });
          bindRest(ctx);
          if (n === 1) await held;
        },
        deactivate() {
          events.push(`deactivate#${n}`);
          current?.();
          current = null;
        },
      };
      return { default: plugin };
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: chatPlaneManifest() }]),
      entries: { "lens.testnexus": async () => freshModule() },
    });
    integration().activation!.activate();
    await waitFor(() => expect(events).toEqual(["activate#1"]));
    integration().activation!.retry();
    await activateAndWait();
    expect(events).toEqual(["activate#1", "activate#2"]);
    expect(resolveChatPaneBinding(BOUND)?.chatId).toBe("backing#2");

    releaseFirst();
    await waitFor(() => expect(events).toEqual(["activate#1", "activate#2", "deactivate#1"]));
    expect(resolveChatPaneBinding(BOUND)?.chatId).toBe("backing#2");
  });

  // --- the same-object wait bound (fake clock) ------------------------------
  const PREDECESSOR_BUSY =
    "The previous plugin instance hasn't finished. Retry after it finishes, or restart Lens.";
  const fakeClockCleanups: Array<() => void> = [];

  async function flushFake() {
    for (let index = 0; index < 10; index += 1) await vi.advanceTimersByTimeAsync(0);
  }

  /** Runs on a fake clock; held predecessors are released and watchers stopped even on failure. */
  async function withFakeClock(run: () => Promise<void>) {
    vi.useFakeTimers();
    try {
      await run();
    } finally {
      for (const stop of fakeClockCleanups.splice(0)) stop();
      await flushFake();
      vi.useRealTimers();
    }
  }

  function watchErrors() {
    const errors: string[] = [];
    fakeClockCleanups.push(
      integration().activation!.subscribe(() => {
        const snapshot = integration().activation!.getSnapshot();
        if (snapshot.status === "error") errors.push(snapshot.message);
      }),
    );
    return errors;
  }

  /** Activation #1 is held inside activate(); a retry makes #2 wait on it. */
  async function heldPredecessor(loadDelayMs?: (load: number) => number) {
    let releaseFirst: () => void = () => undefined;
    const events = sharedModulePlugin({
      holdFirstActivate: new Promise<void>((resolve) => {
        releaseFirst = resolve;
      }),
      loadDelayMs,
    });
    const release = () => releaseFirst();
    fakeClockCleanups.push(release);
    integration().activation!.activate();
    await flushFake();
    expect(events).toEqual(["activate#1"]);
    return { events, release };
  }

  it("expires 10 s after the successor actually starts waiting, with one visible error and no activation", () =>
    withFakeClock(async () => {
      // The successor's own load takes 3 s; its wait starts only after that.
      const { events } = await heldPredecessor((load) => (load === 2 ? 3_000 : 0));
      const errors = watchErrors();
      integration().activation!.retry();
      expect(resolveChatPaneBinding(BOUND)).toBeNull();

      await vi.advanceTimersByTimeAsync(12_999);
      expect(integration().activation!.getSnapshot()).toEqual({ status: "loading" });
      expect(errors).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      expect(integration().activation!.getSnapshot()).toEqual({
        status: "error",
        message: PREDECESSOR_BUSY,
      });
      expect(errors).toEqual([PREDECESSOR_BUSY]);
      expect(events).toEqual(["activate#1"]);
      expect(resolveChatPaneBinding(BOUND)).toBeNull();
    }));

  it("a waiter superseded while waiting publishes nothing; only the current waiter errors, once", () =>
    withFakeClock(async () => {
      const { events } = await heldPredecessor();
      const errors = watchErrors();
      integration().activation!.retry();
      await flushFake();
      await vi.advanceTimersByTimeAsync(5_000);
      integration().activation!.retry();
      await flushFake();

      // The first waiter's bound passes after it was superseded.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(integration().activation!.getSnapshot()).toEqual({ status: "loading" });
      expect(errors).toEqual([]);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(errors).toEqual([PREDECESSOR_BUSY]);
      expect(events).toEqual(["activate#1"]);
    }));

  async function expiredSuccessor() {
    const held = await heldPredecessor();
    const errors = watchErrors();
    integration().activation!.retry();
    await flushFake();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(errors).toEqual([PREDECESSOR_BUSY]);
    return { ...held, errors };
  }

  it("a late predecessor release after expiry never activates, cleans up or re-publishes the timed-out successor", () =>
    withFakeClock(async () => {
      const { events, release, errors } = await expiredSuccessor();
      release();
      await flushFake();
      await vi.advanceTimersByTimeAsync(30_000);

      // Only the predecessor's own host cleanup ran (once); #2 never activated.
      expect(events).toEqual(["activate#1", "deactivate", "deactivated"]);
      expect(integration().activation!.getSnapshot()).toEqual({
        status: "error",
        message: PREDECESSOR_BUSY,
      });
      expect(errors).toEqual([PREDECESSOR_BUSY]);
      expect(getChatPaneBindingResolverRegistration(RESOLVER_ID)).toBeNull();
    }));

  it("an explicit retry after the predecessor settles activates normally", () =>
    withFakeClock(async () => {
      const { events, release, errors } = await expiredSuccessor();
      release();
      await flushFake();

      integration().activation!.retry();
      await flushFake();
      expect(integration().activation!.getSnapshot()).toEqual({ status: "ready" });
      expect(events).toEqual(["activate#1", "deactivate", "deactivated", "activate#2"]);
      expect(resolveChatPaneBinding(BOUND)?.chatId).toBe("backing#2");
      expect(errors).toEqual([PREDECESSOR_BUSY]);
    }));

  it("is not a timeout on ordinary activation: a slow activate with no predecessor still becomes ready", () =>
    withFakeClock(async () => {
      registerManifestPlugins({
        manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: chatPlaneManifest() }]),
        entries: entriesWith({
          async activate(ctx) {
            ctx.chatPlane!.registerResolver({ id: RESOLVER_ID, resolve: backing });
            bindRest(ctx);
            await new Promise((resolve) => setTimeout(resolve, 20_000));
          },
        }),
      });
      const errors = watchErrors();
      integration().activation!.activate();
      await flushFake();
      await vi.advanceTimersByTimeAsync(20_000);
      await flushFake();
      expect(integration().activation!.getSnapshot()).toEqual({ status: "ready" });
      expect(errors).toEqual([]);
    }));

  it("a retry during a held unload waits for that unload's cleanup before activating", async () => {
    let releaseDeactivate: () => void = () => undefined;
    const events = sharedModulePlugin({
      holdDeactivate: new Promise<void>((resolve) => {
        releaseDeactivate = resolve;
      }),
    });
    await activateAndWait();
    const retained = integration();
    const unloading = unregisterExtension("lens.testnexus");
    expect(resolveChatPaneBinding(BOUND)).toBeNull();
    await waitFor(() => expect(events).toEqual(["activate#1", "deactivate"]));

    retained.activation!.retry();
    await settle();
    expect(events).toEqual(["activate#1", "deactivate"]);

    releaseDeactivate();
    await unloading;
    await waitFor(() =>
      expect(events).toEqual(["activate#1", "deactivate", "deactivated", "activate#2"]),
    );
  });

  // This shows the real plugin's resolver REGISTRATION through the real host
  // grant. It does not show a successful activation: in jsdom the activation
  // later ends in `error` at the interop step (no interop transport).
  it("registers the real lens.nexus resolver unmodified (registration only; activation does not complete in jsdom)", async () => {
    const raw = await realNexusManifestRaw();
    const nexus = (await import("../../../plugins/lens.nexus/ui/index"))
      .default as unknown as LensPlugin;
    vi.useFakeTimers();
    try {
      const seen: Array<ReturnType<typeof getChatPaneBindingResolverRegistration>> = [];
      // An observer around the real module: it records the registry right after
      // the plugin's own activate() returns and changes nothing else.
      const observed: LensPlugin = {
        activate(ctx) {
          const result = nexus.activate(ctx);
          seen.push(getChatPaneBindingResolverRegistration("lens.nexus.conversation"));
          return result;
        },
        deactivate: () => nexus.deactivate?.(),
      };
      registerManifestPlugins({
        manifests: loadManifests(() => [{ folder: "lens.nexus", raw }]),
        entries: { "lens.nexus": async () => ({ default: observed }) },
      });
      integration("lens.nexus").activation!.activate();
      await vi.advanceTimersByTimeAsync(0);
      expect(seen).toHaveLength(1);

      // Registered and stamped, but not usable as backing while activating.
      expect(seen[0]?.owner?.pluginId).toBe("lens.nexus");
      expect(seen[0]?.owner?.activation).toEqual(expect.any(Object));
      expect(seen[0]?.ready).toBe(false);
      // The activation retries interop registration with bounded backoff and then
      // settles; in jsdom it fails at the interop step, never on the resolver
      // fence, and the host retires the resolver.
      await vi.advanceTimersByTimeAsync(60_000);
      const snapshot = integration("lens.nexus").activation!.getSnapshot();
      expect(snapshot.status).toBe("error");
      if (snapshot.status === "error") {
        expect(snapshot.message).not.toMatch(/chat pane binding resolver/);
        expect(getChatPaneBindingResolverRegistration("lens.nexus.conversation")).toBeNull();
      }

      await unregisterExtension("lens.nexus");
      expect(getChatPaneBindingResolverRegistration("lens.nexus.conversation")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

const WRITER_RECEIPT = {
  id: "link-1",
  kind: "nexus-thread",
  source: "http://127.0.0.1:8765",
  targetId: "ops",
  role: "related",
  createdAt: 1,
  updatedAt: 2,
} as const;

function writerLink(id: string) {
  return {
    id,
    project_id: "project-7",
    kind: "nexus-thread",
    source: "http://127.0.0.1:8765",
    target_id: "ops",
    role: "related",
    created_at: 1,
    updated_at: 1,
    metadata: {},
    provider_id: "lens.testnexus",
    integration_id: "nexus",
  };
}

describe("project integration runtime link write door", () => {
  type Seen = Record<"nexus" | "action-board", ProjectIntegrationRenderProps[]>;

  function manifestWith(nexusRuntimeLinks: unknown, withActionBoard = true) {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (raw.contributes as Record<string, unknown>).projectIntegrations = [
      {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Project threads",
        goToLabel: "Go to thread",
        ...(nexusRuntimeLinks ? { runtimeLinks: nexusRuntimeLinks } : {}),
      },
      ...(withActionBoard
        ? [
            {
              id: "action-board",
              contract: "lens.project-action-board",
              version: 1,
              title: "Action Board",
              goToLabel: "Go to Action Board",
            },
          ]
        : []),
    ];
    return raw;
  }

  function recordingPlugin(seen: Seen, ids: Array<"nexus" | "action-board">): LensPlugin {
    return {
      activate(ctx) {
        GOOD_PLUGIN.activate(ctx);
        for (const id of ids) {
          ctx.projectIntegrations.bind(id, {
            Render: (props) => {
              seen[id].push(props);
              return (
                <div>
                  {id}:{props.runtimeLinkActions ? "writer" : "read-only"}
                </div>
              );
            },
            open: ({ projectId }) => ({
              extensionId: "lens.testnexus",
              surfaceId: "home",
              params: { projectId },
            }),
          });
        }
      },
    };
  }

  function hostActions() {
    return {
      add: vi.fn(async (): Promise<RuntimeLinkResult> => ({
        status: "committed",
        receipt: WRITER_RECEIPT,
      })),
      remove: vi.fn(async (): Promise<RuntimeLinkResult> => ({
        status: "committed",
        receipt: WRITER_RECEIPT,
      })),
    };
  }

  function contribution(id: "nexus" | "action-board") {
    return listRegisteredExtensions()
      .find((extension) => extension.id === "lens.testnexus")!
      .projectIntegrations.find((integration) => integration.id === id)!;
  }

  function renderIntegration(id: "nexus" | "action-board", actions: ProjectRuntimeLinkActions) {
    const { Render } = contribution(id);
    return render(
      <Render
        mode="summary"
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
        runtimeLinkActions={actions}
      />,
    );
  }

  function lastActions(seen: Seen): ProjectRuntimeLinkActions {
    const actions = seen.nexus.at(-1)?.runtimeLinkActions;
    expect(actions).toBeTruthy();
    return actions!;
  }

  it("never forwards host actions to an integration whose manifest does not declare writes", async () => {
    const seen: Seen = { nexus: [], "action-board": [] };
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: manifestWith(undefined, false) },
      ]),
      entries: entriesWith(recordingPlugin(seen, ["nexus"])),
    });
    expect(contribution("nexus").runtimeLinkWrite).toBeUndefined();

    renderIntegration("nexus", hostActions());

    expect(await screen.findByText("nexus:read-only")).toBeTruthy();
    expect(seen.nexus.length).toBeGreaterThan(0);
    expect(seen.nexus.every((props) => !("runtimeLinkActions" in props))).toBe(true);
  });

  it("gives only the declaring integration a fenced writer, never its non-declaring sibling", async () => {
    const seen: Seen = { nexus: [], "action-board": [] };
    const host = hostActions();
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: manifestWith({ write: ["nexus-thread"] }) },
      ]),
      entries: entriesWith(recordingPlugin(seen, ["nexus", "action-board"])),
    });
    expect(contribution("nexus").runtimeLinkWrite).toEqual({ kinds: ["nexus-thread"] });
    expect(contribution("action-board").runtimeLinkWrite).toBeUndefined();

    renderIntegration("action-board", host);
    renderIntegration("nexus", host);
    expect(await screen.findByText("nexus:writer")).toBeTruthy();
    expect(screen.getByText("action-board:read-only")).toBeTruthy();
    expect(seen["action-board"].every((props) => !("runtimeLinkActions" in props))).toBe(true);

    const actions = lastActions(seen);
    expect(actions).not.toBe(host);
    const input = { kind: "nexus-thread", source: "http://127.0.0.1:8765", targetId: "ops" };
    await expect(actions.add(input)).resolves.toEqual({
      status: "committed",
      receipt: WRITER_RECEIPT,
    });
    await expect(actions.remove({ id: "link-1" })).resolves.toEqual({
      status: "committed",
      receipt: WRITER_RECEIPT,
    });
    expect(host.add).toHaveBeenCalledWith(input);
    expect(host.remove).toHaveBeenCalledWith({ id: "link-1" });
  });

  it("retires a writer retained across retry or deactivation without calling the host", async () => {
    const seen: Seen = { nexus: [], "action-board": [] };
    const host = hostActions();
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: manifestWith({ write: ["nexus-thread"] }, false) },
      ]),
      entries: entriesWith(recordingPlugin(seen, ["nexus"])),
    });
    renderIntegration("nexus", host);
    await screen.findByText("nexus:writer");
    const beforeRetry = lastActions(seen);

    contribution("nexus").activation!.retry();
    await expect(
      beforeRetry.add({ kind: "nexus-thread", source: "s", targetId: "t" }),
    ).resolves.toMatchObject({ status: "refused", code: "retired", committed: false });

    await waitFor(() => expect(lastActions(seen)).not.toBe(beforeRetry));
    const afterRetry = lastActions(seen);
    await expect(afterRetry.remove({ id: "link-1" })).resolves.toMatchObject({
      status: "committed",
    });
    expect(host.remove).toHaveBeenCalledOnce();

    // Retired from the moment deactivation starts, not only once it finishes.
    const unloading = unregisterExtension("lens.testnexus");
    await expect(afterRetry.remove({ id: "link-1" })).resolves.toMatchObject({
      code: "retired",
      committed: false,
    });
    await unloading;
    expect(host.add).not.toHaveBeenCalled();
    expect(host.remove).toHaveBeenCalledOnce();
  });

  it("keeps the honest commit disposition when the activation retires mid-call", async () => {
    const seen: Seen = { nexus: [], "action-board": [] };
    const host = hostActions();
    const settle: Array<(result: RuntimeLinkResult) => void> = [];
    host.add.mockImplementation(
      () => new Promise<RuntimeLinkResult>((resolve) => settle.push(resolve)),
    );
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: manifestWith({ write: ["nexus-thread"] }, false) },
      ]),
      entries: entriesWith(recordingPlugin(seen, ["nexus"])),
    });
    renderIntegration("nexus", host);
    await screen.findByText("nexus:writer");
    const actions = lastActions(seen);
    const input = { kind: "nexus-thread", source: "s", targetId: "t" };

    const committed = actions.add(input);
    const conflict = actions.add(input);
    const unknown = actions.add(input);
    contribution("nexus").activation!.retry();
    settle[0]!({ status: "committed", receipt: WRITER_RECEIPT });
    settle[1]!({ status: "refused", code: "owner_conflict", message: "taken" });
    settle[2]!({ status: "refused", code: "unknown", message: "lost" });

    await expect(committed).resolves.toMatchObject({ code: "retired", committed: true });
    await expect(conflict).resolves.toMatchObject({ code: "retired", committed: false });
    await expect(unknown).resolves.toMatchObject({ code: "unknown" });
  });

  it("ignores a runtimeLinkWrite a plugin tries to set through its binding", async () => {
    const seen: Seen = { nexus: [], "action-board": [] };
    const plugin: LensPlugin = {
      activate(ctx) {
        GOOD_PLUGIN.activate(ctx);
        ctx.projectIntegrations.bind("nexus", {
          Render: (props) => {
            seen.nexus.push(props);
            return <div>{props.runtimeLinkActions ? "writer" : "read-only"}</div>;
          },
          open: ({ projectId }) => ({
            extensionId: "lens.testnexus",
            surfaceId: "home",
            params: { projectId },
          }),
          // @ts-expect-error the write capability is read from the manifest, never bound
          runtimeLinkWrite: { kinds: ["nexus-thread"] },
        });
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: manifestWith(undefined, false) },
      ]),
      entries: entriesWith(plugin),
    });

    renderIntegration("nexus", hostActions());

    expect(await screen.findByText("read-only")).toBeTruthy();
    expect(contribution("nexus").runtimeLinkWrite).toBeUndefined();
    expect(seen.nexus.every((props) => !("runtimeLinkActions" in props))).toBe(true);
  });

  it.each(["add", "remove"] as const)(
    "retires a %s whose input getter unregisters the plugin: no write, no refresh, each field read once",
    async (op) => {
      const seen: Seen = { nexus: [], "action-board": [] };
      registerManifestPlugins({
        manifests: loadManifests(() => [
          { folder: "lens.testnexus", raw: manifestWith({ write: ["nexus-thread"] }, false) },
        ]),
        entries: entriesWith(recordingPlugin(seen, ["nexus"])),
      });
      const storage = {
        addScopedRuntimeLink: vi.fn(async () => WRITER_RECEIPT),
        removeScopedRuntimeLink: vi.fn(async () => WRITER_RECEIPT),
      };
      const refreshDetail = vi.fn(async () => null);
      const host = createProjectRuntimeLinkActions({
        owned: {
          extension: listRegisteredExtensions().find((extension) => extension.id === "lens.testnexus")!,
          integration: contribution("nexus"),
        },
        projectId: "project-7",
        storage,
        isCurrent: () => true,
        refreshDetail,
      })!;
      renderIntegration("nexus", host);
      await screen.findByText("nexus:writer");
      const actions = lastActions(seen);
      let unloading: Promise<unknown> | undefined;
      let reads = 0;
      const retire = () => {
        reads += 1;
        unloading = unregisterExtension("lens.testnexus");
      };
      const result = await (op === "add"
        ? actions.add({
            kind: "nexus-thread",
            source: "s",
            get targetId() {
              retire();
              return "t";
            },
          })
        : actions.remove({
            get id() {
              retire();
              return "link-1";
            },
          }));
      await unloading;
      expect(result).toMatchObject({ status: "refused", code: "retired", committed: false });
      expect(storage.addScopedRuntimeLink).not.toHaveBeenCalled();
      expect(storage.removeScopedRuntimeLink).not.toHaveBeenCalled();
      expect(refreshDetail).not.toHaveBeenCalled();
      expect(reads).toBe(1);
    },
  );

  it("passes the host's runtime links through to a ready provider's open", async () => {
    const open = vi.fn((input: { projectId: string }) => ({
      extensionId: "lens.testnexus",
      surfaceId: "home",
      params: { projectId: input.projectId },
    }));
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: manifestWith({ write: ["nexus-thread"] }, false) },
      ]),
      entries: entriesWith({
        activate(ctx) {
          GOOD_PLUGIN.activate(ctx);
          ctx.projectIntegrations.bind("nexus", { Render: () => <div>ready</div>, open });
        },
      }),
    });
    renderIntegration("nexus", hostActions());
    await screen.findByText("ready");
    const input = {
      projectId: "project-7",
      selectedId: "link-1",
      runtimeLinks: [writerLink("link-1")],
    };

    contribution("nexus").open(input);

    expect(open).toHaveBeenCalledWith(input);
  });
});

describe("project integration open admission (C35)", () => {
  const OPEN_ACTION = "lens.testnexus:projectIntegrations.open";
  const INPUT = { projectId: "project-7", selectedId: null, runtimeLinks: [] };
  type RawOpen = (input: unknown) => unknown;
  let providerOpen: RawOpen = () => null;
  let retainedCtx: PluginContext | null = null;
  /** When set, bound instead of the default binding (for getter-shaped bindings). */
  let customBinding: (() => unknown) | null = null;
  let providerDeactivate: (() => void | Promise<void>) | undefined;

  function openManifest(pluginId = "lens.testnexus") {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    raw.id = pluginId;
    const contributes = raw.contributes as { surfaces: Array<Record<string, unknown>> } & Record<string, unknown>;
    contributes.surfaces = [
      contributes.surfaces[0]!,
      { id: "conversation", label: "Conversation", slot: "main", chrome: "main", headerInset: "under" },
      contributes.surfaces[1]!,
      {
        id: "side-chat",
        label: "Side chat",
        slot: "right",
        chrome: "inspector",
        listed: false,
        restorableParams: ["mode", "target", "agentId", "sessionId", "gatewayUrl", "projectId"],
      },
    ];
    raw.capabilities = ["storage", "kernel:chat-plane"];
    contributes.projectIntegrations = [
      {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Project threads",
        goToLabel: "Go to thread",
        fleet: { kinds: ["nexus-agent"], label: "Linked agent" },
      },
    ];
    return raw;
  }

  function openPlugin(): LensPlugin {
    return {
      activate(ctx) {
        retainedCtx = ctx;
        ctx.surfaces.bind("home", () => <div>home</div>);
        ctx.surfaces.bind("conversation", () => <div>conversation-surface</div>);
        ctx.surfaces.bind("pane", () => <div />);
        ctx.surfaces.bind("side-chat", () => <div>side-chat-surface</div>);
        ctx.rail.bind("home-section", () => <div />);
        ctx.commands.bind("open-home", () => undefined);
        ctx.chatPlane!.registerResolver({ id: `${ctx.manifest.id}.chat`, resolve: () => null });
        ctx.projectIntegrations.bind(
          "nexus",
          (customBinding?.() ?? {
            Render: () => <div>provider-render</div>,
            open: (input: unknown) => providerOpen(input) as ProjectIntegrationOpenTarget,
          }) as Parameters<typeof ctx.projectIntegrations.bind>[1],
        );
      },
      deactivate: () => providerDeactivate?.(),
    };
  }

  function contribution(pluginId = "lens.testnexus") {
    return listRegisteredExtensions()
      .find((extension) => extension.id === pluginId)!
      .projectIntegrations.find((candidate) => candidate.id === "nexus")!;
  }

  async function readyProvider(pluginId = "lens.testnexus") {
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: pluginId, raw: openManifest(pluginId) }]),
      entries: { [pluginId]: async () => ({ default: openPlugin() }) },
    });
    contribution(pluginId).activation!.activate();
    await waitFor(() =>
      expect(contribution(pluginId).activation!.getSnapshot()).toEqual({ status: "ready" }),
    );
  }

  function openReports(action = OPEN_ACTION) {
    return vi
      .mocked(surfaceUserActionError)
      .mock.calls.filter(([, options]) => options.action === action);
  }

  function expectOneLoudRefusal(action = OPEN_ACTION) {
    const reports = openReports(action);
    expect(reports).toHaveLength(1);
    expect(reports[0]![1].toast).not.toBe(false);
  }

  const valid = () => ({
    extensionId: "lens.testnexus",
    surfaceId: "conversation",
    params: { mode: "session", target: "helper", projectId: "project-7" },
    title: "helper",
  });

  /** A main open result: a target, not an acknowledgement or a refusal. */
  function mainTarget(result: ReturnType<ProjectIntegrationContribution["open"]>) {
    if (!result || "status" in result) throw new Error("expected a main target");
    return result;
  }

  beforeEach(() => {
    vi.mocked(surfaceUserActionError).mockClear();
    providerOpen = () => null;
    retainedCtx = null;
    customBinding = null;
    providerDeactivate = undefined;
  });

  it("passes a valid main open through as plain values equal to the provider's target", async () => {
    await readyProvider();
    const raw = valid();
    providerOpen = () => raw;
    const result = mainTarget(contribution().open(INPUT));

    expect(result).toEqual(raw);
    expect(result).not.toBe(raw);
    expect(result.params).not.toBe(raw.params);
    expect(openReports()).toHaveLength(0);
    // Today's navigation request, computed from the provider's own object.
    expect(projectIntegrationViewRef(result)).toStrictEqual(projectIntegrationViewRef(raw));
  });

  it("keeps the genuine not-ready home fallback exactly", () => {
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: openManifest() }]),
      entries: { "lens.testnexus": () => new Promise(() => undefined) },
    });
    expect(contribution().open({ ...INPUT, selectedId: "link-1" })).toEqual({
      extensionId: "lens.testnexus",
      surfaceId: "home",
      params: { projectId: "project-7" },
    });
    expect(openReports()).toHaveLength(0);
  });

  it.each([
    ["null", () => null],
    ["undefined", () => undefined],
    ["a string", () => "lens.testnexus:home"],
    ["a throw", () => {
      throw new Error("provider open boom");
    }],
    ["a foreign extension", () => ({ ...valid(), extensionId: "lens.other" })],
    ["an undeclared surface", () => ({ ...valid(), surfaceId: "nowhere" })],
    ["a declared surface that is not main", () => ({ ...valid(), surfaceId: "pane" })],
    ["a non-string extension id", () => ({ ...valid(), extensionId: 7 })],
    ["missing params", () => ({ extensionId: "lens.testnexus", surfaceId: "conversation" })],
    ["array params", () => ({ ...valid(), params: ["x"] })],
    ["a number param", () => ({ ...valid(), params: { projectId: 7 } })],
    ["an undefined param", () => ({ ...valid(), params: { projectId: undefined } })],
    ["an object param", () => ({ ...valid(), params: { projectId: { id: "x" } } })],
    ["too many params", () => ({
      ...valid(),
      params: Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`k${index}`, "v"])),
    })],
    ["an over-long param value", () => ({ ...valid(), params: { target: "x".repeat(4097) } })],
    ["an over-long param key", () => ({ ...valid(), params: { ["k".repeat(65)]: "v" } })],
  ])("refuses %s once, loudly, with null and no provider-home fallback", async (_label, make) => {
    await readyProvider();
    providerOpen = make as RawOpen;

    expect(contribution().open(INPUT)).toBeNull();
    expectOneLoudRefusal();
  });

  it.each(["extensionId", "surfaceId", "params", "title"] as const)(
    "contains a throwing %s getter as one refusal",
    async (field) => {
      await readyProvider();
      providerOpen = () => {
        const target: Record<string, unknown> = valid();
        Object.defineProperty(target, field, {
          enumerable: true,
          get() {
            throw new Error(`${field} getter boom`);
          },
        });
        return target;
      };

      expect(contribution().open(INPUT)).toBeNull();
      expectOneLoudRefusal();
    },
  );

  it("contains a throwing param getter and a throwing params key enumeration", async () => {
    await readyProvider();
    providerOpen = () => ({
      ...valid(),
      params: Object.defineProperty({}, "projectId", {
        enumerable: true,
        get() {
          throw new Error("param boom");
        },
      }),
    });
    expect(contribution().open(INPUT)).toBeNull();
    providerOpen = () => ({
      ...valid(),
      params: new Proxy({}, { ownKeys() { throw new Error("keys boom"); } }),
    });
    expect(contribution().open(INPUT)).toBeNull();
    expect(openReports()).toHaveLength(2);
  });

  it("reads each field once: a getter that changes between reads cannot swap the opened target", async () => {
    await readyProvider();
    const reads: Record<string, number> = {};
    const changing = (field: string, first: unknown, later: unknown) => ({
      enumerable: true,
      get() {
        reads[field] = (reads[field] ?? 0) + 1;
        return reads[field] === 1 ? first : later;
      },
    });
    providerOpen = () =>
      Object.defineProperties(
        {},
        {
          extensionId: changing("extensionId", "lens.testnexus", "lens.other"),
          surfaceId: changing("surfaceId", "conversation", "pane"),
          params: changing("params", { target: "helper" }, { target: 9 }),
          title: changing("title", "helper", "x".repeat(500)),
        },
      );

    const result = contribution().open(INPUT);
    expect(result).toEqual({
      extensionId: "lens.testnexus",
      surfaceId: "conversation",
      params: { target: "helper" },
      title: "helper",
    });
    expect(reads).toEqual({ extensionId: 1, surfaceId: 1, params: 1, title: 1 });

    // A getter whose FIRST value is foreign is refused.
    providerOpen = () =>
      Object.defineProperties(valid(), {
        extensionId: { enumerable: true, get: () => "lens.other" },
      });
    expect(contribution().open(INPUT)).toBeNull();
    expectOneLoudRefusal();
  });

  // --- Part B correction: host-owned reports and currency at each step -----
  function revokedProxy() {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  }
  function hostileError() {
    return {
      get message(): string {
        throw new Error("message getter boom");
      },
      toString(): string {
        throw new Error("toString boom");
      },
    };
  }

  it.each([
    ["a revoked Proxy", revokedProxy],
    ["an object whose message getter and toString throw", hostileError],
    ["a Symbol", () => Symbol("provider")],
  ])("reports a thrown %s with a host-owned Error, never the provider's value", async (_label, make) => {
    await readyProvider();
    providerOpen = () => {
      throw make();
    };

    expect(contribution().open(INPUT)).toBeNull();
    expectOneLoudRefusal();
    const [reported] = openReports()[0]!;
    expect(reported).toBeInstanceOf(Error);
    expect((reported as Error).message).toMatch(/^\[plugin-gate\] lens\.testnexus: project integration "nexus" open threw\.$/);
  });

  it("Bento: a non-formattable thrown value still gives one report, null, no navigation and no uncaught error", async () => {
    await readyProvider();
    providerOpen = () => {
      throw revokedProxy();
    };
    let navigation: NavProbe["navigation"] | null = null;
    const mounted = await mountWithNavigation(
      <BentoFor onNavigate={(target) => navigation!.to(projectIntegrationViewRef(target))} />,
    );
    navigation = mounted.current().navigation;
    const { uncaught, stop } = watchUncaught();
    try {
      fireEvent.click(await screen.findByRole("button", { name: /Go to thread/ }));
    } finally {
      stop();
    }

    expect(mounted.spies.to).not.toHaveBeenCalled();
    expect(mounted.spies.record).not.toHaveBeenCalled();
    expect(uncaught).not.toHaveBeenCalled();
    expectOneLoudRefusal();
  });

  it.each([
    ["a non-string value", { zzDistinctParamKey42zz: 7 }],
    ["an over-long value", { zzDistinctParamKey42zz: "v".repeat(4097) }],
  ])("never echoes the provider's param key for %s, in the report or the log", async (_label, params) => {
    await readyProvider();
    providerOpen = () => ({ ...valid(), params });
    const info = vi.spyOn(console, "info");
    try {
      expect(contribution().open(INPUT)).toBeNull();
      expectOneLoudRefusal();
      const [error, options] = openReports()[0]!;
      expect((error as Error).message).not.toContain("zzDistinctParamKey42zz");
      expect(JSON.stringify(options.details)).not.toContain("zzDistinctParamKey42zz");
      // The refusal WAS logged; the key is not in it.
      const logged = recentInteractions(400).filter(
        (entry) => entry.message === `${OPEN_ACTION}:error`,
      );
      expect(logged.length).toBeGreaterThan(0);
      expect(JSON.stringify(recentInteractions(400))).not.toContain("zzDistinctParamKey42zz");
      expect(JSON.stringify(info.mock.calls)).not.toContain("zzDistinctParamKey42zz");
    } finally {
      info.mockRestore();
    }
  });

  it("never reflects provider-supplied ids in a refusal", async () => {
    await readyProvider();
    const long = `lens.other.${"x".repeat(10_000)}`;
    for (const target of [
      { ...valid(), extensionId: long },
      { ...valid(), surfaceId: long },
    ]) {
      providerOpen = () => target;
      expect(contribution().open(INPUT)).toBeNull();
    }
    const reports = openReports();
    expect(reports).toHaveLength(2);
    for (const [error, options] of reports) {
      expect((error as Error).message).not.toContain("xxxx");
      expect((error as Error).message.length).toBeLessThan(200);
      expect(JSON.stringify(options.details)).not.toContain("xxxx");
    }
  });

  /** A binding whose `open` is a getter, so acquiring the method is observable. */
  function countingBinding(onAcquire: () => void, call: RawOpen) {
    const counts = { acquire: 0, call: 0 };
    customBinding = () => ({
      Render: () => <div>provider-render</div>,
      get open() {
        counts.acquire += 1;
        onAcquire();
        return (input: unknown) => {
          counts.call += 1;
          return call(input);
        };
      },
    });
    return counts;
  }

  /** A target whose fields are getters, so inspecting the result is observable. */
  function countingTarget(onRead: () => void = () => undefined) {
    const reads = { count: 0 };
    const target = valid();
    const shaped = {};
    for (const [key, value] of Object.entries(target)) {
      Object.defineProperty(shaped, key, {
        enumerable: true,
        get() {
          reads.count += 1;
          onRead();
          return value;
        },
      });
    }
    return { shaped, reads };
  }

  it("retired before the provider is touched (a held unload): no acquire, no call, one refusal", async () => {
    let release: (() => void) | null = null;
    providerDeactivate = () => new Promise<void>((resolve) => {
      release = resolve;
    });
    const counts = countingBinding(() => undefined, () => valid());
    await readyProvider();
    const seat = contribution();
    counts.acquire = 0;
    const unloading = unregisterExtension("lens.testnexus");
    try {
      // The plugin's cleanup is held: the host still reports ready, but the
      // generation is gone.
      await waitFor(() => expect(release).not.toBeNull());
      expect(seat.activation!.getSnapshot()).toEqual({ status: "ready" });
      expect(seat.open(INPUT)).toBeNull();
      expect(counts).toEqual({ acquire: 0, call: 0 });
      expectOneLoudRefusal();
    } finally {
      await waitFor(() => expect(release).not.toBeNull());
      release!();
      await unloading;
    }
  });

  it("retired between acquiring open and invoking it: no call, one refusal", async () => {
    let retireOnAcquire = false;
    const counts = countingBinding(
      () => {
        if (retireOnAcquire) contribution().activation!.retry();
      },
      () => valid(),
    );
    await readyProvider();
    counts.acquire = 0;
    retireOnAcquire = true;

    expect(contribution().open(INPUT)).toBeNull();
    expect(counts).toEqual({ acquire: 1, call: 0 });
    expectOneLoudRefusal();
  });

  it("retired during the call: the result is never inspected, one refusal", async () => {
    const { shaped, reads } = countingTarget();
    countingBinding(() => undefined, () => {
      contribution().activation!.retry();
      return shaped;
    });
    await readyProvider();

    expect(contribution().open(INPUT)).toBeNull();
    expect(reads.count).toBe(0);
    expectOneLoudRefusal();
  });

  it("retired while the result is read: refused at the final fence, one refusal", async () => {
    let retired = false;
    const { shaped, reads } = countingTarget(() => {
      if (!retired) {
        retired = true;
        contribution().activation!.retry();
      }
    });
    countingBinding(() => undefined, () => shaped);
    await readyProvider();

    expect(contribution().open(INPUT)).toBeNull();
    expect(reads.count).toBe(4);
    expectOneLoudRefusal();
  });

  it("shares one title rule: the dashboard's export is the neutral port module's", async () => {
    const neutralModules = import.meta.glob<{
      projectIntegrationTitle: unknown;
      PROJECT_INTEGRATION_TITLE_MAX: unknown;
    }>("../../ports/extensions/projectIntegrationTitle.ts");
    const load = neutralModules["../../ports/extensions/projectIntegrationTitle.ts"];
    expect(load).toBeTypeOf("function");
    const neutral = await load!();
    const dashboard = await import("@/ui/extensions/projects-dashboard/projectIntegrationNavigation");
    expect(dashboard.projectIntegrationTitle).toBe(neutral.projectIntegrationTitle);
    expect(dashboard.PROJECT_INTEGRATION_TITLE_MAX).toBe(neutral.PROJECT_INTEGRATION_TITLE_MAX);
  });

  it("bounds the title with the existing rule and drops a non-string title", async () => {
    await readyProvider();
    providerOpen = () => ({ ...valid(), title: `  ${"a".repeat(200)}\u0007 ` });
    expect(mainTarget(contribution().open(INPUT)).title).toBe("a".repeat(120));
    providerOpen = () => ({ ...valid(), title: "  Helper\u0000\u0007  ops " });
    expect(mainTarget(contribution().open(INPUT)).title).toBe("Helper ops");
    providerOpen = () => ({ ...valid(), title: 42 });
    expect(contribution().open(INPUT)).not.toHaveProperty("title");
    expect(openReports()).toHaveLength(0);
  });

  it.each([
    ["unloads the plugin", () => void unregisterExtension("lens.testnexus")],
    ["retries the activation", () => contribution().activation!.retry()],
    ["rebinds the integration through a retained ctx", () =>
      retainedCtx!.projectIntegrations.bind("nexus", {
        Render: () => null,
        open: () => valid(),
      })],
  ])("refuses a target whose own open call %s", async (_label, retire) => {
    await readyProvider();
    providerOpen = () => {
      retire();
      return valid();
    };

    expect(contribution().open(INPUT)).toBeNull();
    expectOneLoudRefusal();
  });

  // --- both callers through the real adapter and real navigation ----------
  // Every navigation value the tree sees is wrapped (it can be re-created
  // between renders), so a call from either caller is recorded.
  async function mountWithNavigation(children: React.ReactNode) {
    let probe: NavProbe | null = null;
    const spies = { to: vi.fn(), record: vi.fn() };
    const wrapped = new WeakSet<object>();
    const wrap = (navigation: NavProbe["navigation"]) => {
      if (wrapped.has(navigation)) return;
      wrapped.add(navigation);
      const to = navigation.to.bind(navigation);
      const record = navigation.record.bind(navigation);
      Object.assign(navigation, {
        to: (ref: Parameters<typeof to>[0]) => {
          spies.to(ref);
          to(ref);
        },
        record: (ref: Parameters<typeof record>[0]) => {
          spies.record(ref);
          record(ref);
        },
      });
    };
    render(
      <PluginNavWrapper
        onProbe={(next) => {
          wrap(next.navigation);
          probe = next;
        }}
      >
        {children}
      </PluginNavWrapper>,
    );
    await waitFor(() => expect(probe).not.toBeNull());
    const current = () => probe!;
    const surfaceIds = () => Object.keys(current().layout.state.surfaces).sort();
    return { current, spies, surfaceIds };
  }

  function watchUncaught() {
    const uncaught = vi.fn();
    window.addEventListener("error", uncaught);
    return { uncaught, stop: () => window.removeEventListener("error", uncaught) };
  }

  function BentoFor({ onNavigate }: { onNavigate: (target: ProjectIntegrationOpenTarget) => void }) {
    return (
      <ProjectIntegrationBento
        state={{ status: "ready", pluginId: "lens.testnexus", version: "0.0.1", contract: contribution() }}
        expanded={false}
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={() => undefined}
        onNavigate={onNavigate}
      />
    );
  }

  it("Bento: a refused open navigates nowhere, records nothing, reports once and throws nothing", async () => {
    await readyProvider();
    providerOpen = () => ({ ...valid(), extensionId: "lens.other" });
    let navigation: NavProbe["navigation"] | null = null;
    const mounted = await mountWithNavigation(
      <BentoFor onNavigate={(target) => navigation!.to(projectIntegrationViewRef(target))} />,
    );
    navigation = mounted.current().navigation;
    const before = mounted.surfaceIds();
    const { uncaught, stop } = watchUncaught();
    try {
      fireEvent.click(await screen.findByRole("button", { name: /Go to thread/ }));
    } finally {
      stop();
    }

    expect(mounted.spies.to).not.toHaveBeenCalled();
    expect(mounted.spies.record).not.toHaveBeenCalled();
    expect(mounted.surfaceIds()).toEqual(before);
    expect(uncaught).not.toHaveBeenCalled();
    expectOneLoudRefusal();
  });

  it("Bento: a throwing provider open is contained the same way", async () => {
    await readyProvider();
    providerOpen = () => {
      throw new Error("provider open boom");
    };
    let navigation: NavProbe["navigation"] | null = null;
    const mounted = await mountWithNavigation(
      <BentoFor onNavigate={(target) => navigation!.to(projectIntegrationViewRef(target))} />,
    );
    navigation = mounted.current().navigation;
    const { uncaught, stop } = watchUncaught();
    try {
      fireEvent.click(await screen.findByRole("button", { name: /Go to thread/ }));
    } finally {
      stop();
    }

    expect(mounted.spies.to).not.toHaveBeenCalled();
    expect(uncaught).not.toHaveBeenCalled();
    expectOneLoudRefusal();
  });

  it("Bento: a valid main open sends today's navigation request exactly once", async () => {
    await readyProvider();
    const raw = valid();
    providerOpen = () => raw;
    let navigation: NavProbe["navigation"] | null = null;
    const mounted = await mountWithNavigation(
      <BentoFor onNavigate={(target) => navigation!.to(projectIntegrationViewRef(target))} />,
    );
    navigation = mounted.current().navigation;
    fireEvent.click(await screen.findByRole("button", { name: /Go to thread/ }));

    expect(mounted.spies.to).toHaveBeenCalledOnce();
    expect(mounted.spies.to.mock.calls[0]![0]).toStrictEqual({
      kind: "extension-surface",
      extensionId: "lens.testnexus",
      extensionSurfaceId: "conversation",
      params: { mode: "session", target: "helper", projectId: "project-7" },
      title: "helper",
    });
    expect(mounted.spies.to.mock.calls[0]![0]).toStrictEqual(projectIntegrationViewRef(raw));
    await waitFor(() => {
      const main = mounted.current().layout.state.regions.main.activeSurfaceId;
      expect(main ? mounted.current().layout.state.surfaces[main]?.params : null).toEqual(raw.params);
    });
    expect(openReports()).toHaveLength(0);
  });

  const FLEET_LINK: ProjectRuntimeLink = {
    id: "link-1",
    project_id: "project-7",
    kind: "nexus-agent",
    source: "http://127.0.0.1:8765",
    target_id: "a_helper",
    role: "related",
    created_at: 1,
    updated_at: 1,
    metadata: { label: "helper" },
    provider_id: "lens.nexus",
    integration_id: "nexus",
  };

  function FleetOpen() {
    const fleet = useProjectLinkedFleet({ projectId: "project-7", links: [FLEET_LINK] });
    const member = fleet.members[0];
    return member ? (
      <button type="button" onClick={() => fleet.open(member)}>
        open-member
      </button>
    ) : null;
  }

  const nexusTarget = () => ({ ...valid(), extensionId: "lens.nexus" });

  it("Fleet: a refused open navigates nowhere, records nothing, reports once and throws nothing", async () => {
    await readyProvider("lens.nexus");
    providerOpen = () => ({ ...nexusTarget(), surfaceId: "pane" });
    const mounted = await mountWithNavigation(<FleetOpen />);
    const before = mounted.surfaceIds();
    const { uncaught, stop } = watchUncaught();
    try {
      fireEvent.click(await screen.findByRole("button", { name: "open-member" }));
    } finally {
      stop();
    }

    expect(mounted.spies.to).not.toHaveBeenCalled();
    expect(mounted.spies.record).not.toHaveBeenCalled();
    expect(mounted.surfaceIds()).toEqual(before);
    expect(uncaught).not.toHaveBeenCalled();
    expectOneLoudRefusal("lens.nexus:projectIntegrations.open");
  });

  it("Fleet: a valid main open sends today's navigation request exactly once", async () => {
    await readyProvider("lens.nexus");
    const raw = nexusTarget();
    providerOpen = () => raw;
    const mounted = await mountWithNavigation(<FleetOpen />);
    fireEvent.click(await screen.findByRole("button", { name: "open-member" }));

    expect(mounted.spies.to).toHaveBeenCalledOnce();
    expect(mounted.spies.to.mock.calls[0]![0]).toStrictEqual(projectIntegrationViewRef(raw));
    expect(openReports("lens.nexus:projectIntegrations.open")).toHaveLength(0);
  });

  it("Fleet: the genuine not-ready fallback still opens the provider's home", async () => {
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.nexus", raw: openManifest("lens.nexus") }]),
      entries: { "lens.nexus": () => new Promise(() => undefined) },
    });
    const mounted = await mountWithNavigation(<FleetOpen />);
    fireEvent.click(await screen.findByRole("button", { name: "open-member" }));

    expect(mounted.spies.to).toHaveBeenCalledOnce();
    expect(mounted.spies.to.mock.calls[0]![0]).toStrictEqual({
      kind: "extension-surface",
      extensionId: "lens.nexus",
      extensionSurfaceId: "home",
      params: { projectId: "project-7" },
    });
    expect(openReports("lens.nexus:projectIntegrations.open")).toHaveLength(0);
  });

  // --- C35 side-chat unit: the provider's own right-slot surface ----------
  const SIDE_GATEWAY = "http://127.0.0.1:8765";
  const sideBinding = (agentId = "a_helper", label = "helper", extra: Record<string, unknown> = {}) => ({
    resolverId: "lens.testnexus.chat",
    target: { mode: "session", gatewayUrl: SIDE_GATEWAY, agentId, sessionId: "s_1" },
    bindingRef: { subject: { kind: "lens.plugins.test.agent", id: agentId, label }, title: label },
    ...extra,
  });
  const sideTarget = (overrides: Record<string, unknown> = {}) => ({
    extensionId: "lens.testnexus",
    surfaceId: "side-chat",
    params: {
      mode: "session",
      target: "helper",
      agentId: "a_helper",
      sessionId: "s_1",
      gatewayUrl: SIDE_GATEWAY,
      projectId: "project-7",
    },
    title: "helper",
    chatBinding: sideBinding(),
    ...overrides,
  });

  async function mountedSide() {
    await readyProvider();
    const mounted = await mountWithNavigation(null);
    const layout = () => mounted.current().layout.state;
    const rightIds = () => surfaceIdsInTree(layout().regions.right.tree);
    const open = () => {
      let result: ReturnType<ProjectIntegrationContribution["open"]> = null;
      act(() => {
        result = contribution().open(INPUT);
      });
      return result as ReturnType<ProjectIntegrationContribution["open"]>;
    };
    return { mounted, layout, rightIds, open };
  }

  it("opens the provider's own right-slot side target as its own tab and acknowledges it", async () => {
    const side = await mountedSide();
    const mainBefore = side.layout().regions.main.activeSurfaceId;
    providerOpen = () => sideTarget();

    const result = side.open();

    expect(result).toEqual({ status: "opened", surfaceId: expect.any(String) });
    const surfaceId = (result as { surfaceId: string }).surfaceId;
    await waitFor(() => expect(side.rightIds()).toEqual([surfaceId]));
    const surface = side.layout().surfaces[surfaceId]!;
    expect(surface).toMatchObject({
      extensionId: "lens.testnexus",
      extensionSurfaceId: "side-chat",
      title: "helper",
      params: sideTarget().params,
      chatBinding: sideBinding(),
    });
    expect(side.layout().regions.right.activeSurfaceId).toBe(surfaceId);
    // The dashboard (whatever main shows) stays; nothing reaches navigation.
    expect(side.layout().regions.main.activeSurfaceId).toBe(mainBefore);
    expect(side.mounted.spies.to).not.toHaveBeenCalled();
    expect(side.mounted.spies.record).not.toHaveBeenCalled();
    expect(openReports()).toHaveLength(0);
  });

  it("refocuses the same binding instead of duplicating it, retitled; another identity opens another tab", async () => {
    const side = await mountedSide();
    providerOpen = () => sideTarget();
    const first = side.open() as { surfaceId: string };
    await waitFor(() => expect(side.rightIds()).toEqual([first.surfaceId]));

    // Renamed: same exact identity, new label and title.
    providerOpen = () =>
      sideTarget({
        title: "helper-renamed",
        params: { ...sideTarget().params, target: "helper-renamed" },
        chatBinding: sideBinding("a_helper", "helper-renamed"),
      });
    const again = side.open();
    expect(again).toEqual({ status: "refocused", surfaceId: first.surfaceId });
    await waitFor(() =>
      expect(side.layout().surfaces[first.surfaceId]?.title).toBe("helper-renamed"),
    );
    expect(side.rightIds()).toEqual([first.surfaceId]);

    providerOpen = () =>
      sideTarget({
        params: { ...sideTarget().params, agentId: "a_ace", target: "ace" },
        title: "ace",
        chatBinding: sideBinding("a_ace", "ace"),
      });
    const other = side.open() as { status: string; surfaceId: string };
    expect(other.status).toBe("opened");
    expect(other.surfaceId).not.toBe(first.surfaceId);
    await waitFor(() => expect(side.rightIds().sort()).toEqual([first.surfaceId, other.surfaceId].sort()));
    expect(side.mounted.spies.to).not.toHaveBeenCalled();
    expect(openReports()).toHaveLength(0);
  });

  it("reads the binding once: a changing getter cannot swap it", async () => {
    const side = await mountedSide();
    let reads = 0;
    providerOpen = () =>
      Object.defineProperty(sideTarget(), "chatBinding", {
        enumerable: true,
        get() {
          reads += 1;
          return reads === 1 ? sideBinding() : sideBinding("a_other");
        },
      });
    const result = side.open() as { surfaceId: string };
    expect(reads).toBe(1);
    await waitFor(() =>
      expect(side.layout().surfaces[result.surfaceId]?.chatBinding).toEqual(sideBinding()),
    );
  });

  function sizedBinding(bytes: number) {
    const base = sideBinding("a_helper", "helper", { metadata: { pad: "" } });
    const baseBytes = new TextEncoder().encode(JSON.stringify(base)).length;
    const pad = "x".repeat(bytes - baseBytes);
    const binding = sideBinding("a_helper", "helper", { metadata: { pad } });
    expect(new TextEncoder().encode(JSON.stringify(binding)).length).toBe(bytes);
    return binding;
  }

  it("admits a binding of exactly 2 KiB UTF-8 and refuses one byte more", async () => {
    const side = await mountedSide();
    providerOpen = () => sideTarget({ chatBinding: sizedBinding(2048) });
    expect(side.open()).toMatchObject({ status: "opened" });
    providerOpen = () => sideTarget({ chatBinding: sizedBinding(2049) });
    expect(side.open()).toBeNull();
    expectOneLoudRefusal();
  });

  it("counts UTF-8 bytes, not UTF-16 units", async () => {
    const side = await mountedSide();
    // 2-byte characters: well under 2048 UTF-16 units, over 2048 UTF-8 bytes.
    const binding = sideBinding("a_helper", "helper", { metadata: { pad: "é".repeat(1100) } });
    expect(JSON.stringify(binding).length).toBeLessThan(2048);
    expect(new TextEncoder().encode(JSON.stringify(binding)).length).toBeGreaterThan(2048);
    providerOpen = () => sideTarget({ chatBinding: binding });
    expect(side.open()).toBeNull();
    expectOneLoudRefusal();
  });

  it.each([
    ["a main surface carrying a binding", () => sideTarget({ surfaceId: "conversation" })],
    ["a right surface without a binding", () => sideTarget({ chatBinding: undefined })],
    ["a param the side surface does not restore", () =>
      sideTarget({ params: { ...sideTarget().params, extra: "x" } })],
    ["an unregistered resolver", () =>
      sideTarget({ chatBinding: { ...sideBinding(), resolverId: "lens.testnexus.missing" } })],
    ["another plugin's namespace", () =>
      sideTarget({ chatBinding: { ...sideBinding(), resolverId: "lens.other.chat" } })],
    ["an invalid binding shape", () => sideTarget({ chatBinding: { target: {} } })],
    ["a binding with a function", () =>
      sideTarget({ chatBinding: { ...sideBinding(), metadata: { run: () => undefined } } })],
    ["a binding with undefined", () =>
      sideTarget({ chatBinding: { ...sideBinding(), metadata: { gone: undefined } } })],
    ["a binding that is a class instance", () =>
      sideTarget({ chatBinding: new (class Binding { resolverId = "lens.testnexus.chat"; target = {}; })() })],
    ["a binding nested too deeply", () =>
      sideTarget({ chatBinding: { ...sideBinding(), metadata: { a: { b: { c: {} } } } } })],
    ["a binding with too many values", () =>
      sideTarget({
        chatBinding: {
          ...sideBinding(),
          metadata: Object.fromEntries(Array.from({ length: 70 }, (_, index) => [`k${index}`, 1])),
        },
      })],
    ["a throwing binding getter", () =>
      Object.defineProperty(sideTarget(), "chatBinding", {
        enumerable: true,
        get() {
          throw new Error("binding getter boom");
        },
      })],
  ])("refuses %s once, loudly, with null, no tab and no navigation", async (_label, make) => {
    const side = await mountedSide();
    const before = side.mounted.surfaceIds();
    providerOpen = make as RawOpen;

    expect(side.open()).toBeNull();
    expectOneLoudRefusal();
    expect(side.mounted.surfaceIds()).toEqual(before);
    expect(side.mounted.spies.to).not.toHaveBeenCalled();
    expect(side.mounted.spies.record).not.toHaveBeenCalled();
  });

  it("admits a binding nested to the depth bound", async () => {
    const side = await mountedSide();
    providerOpen = () => sideTarget({ chatBinding: { ...sideBinding(), metadata: { a: { b: {} } } } });
    expect(side.open()).toMatchObject({ status: "opened" });
  });

  it("refuses a resolver registered without an owner (built-in), without calling it", async () => {
    const resolve = vi.fn(() => null);
    const dispose = registerChatPaneBindingResolver({ id: "lens.testnexus.builtin", resolve });
    try {
      const side = await mountedSide();
      providerOpen = () =>
        sideTarget({ chatBinding: { ...sideBinding(), resolverId: "lens.testnexus.builtin" } });
      expect(side.open()).toBeNull();
      expectOneLoudRefusal();
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("refuses a side target whose own open retires the provider, before any tab opens", async () => {
    const side = await mountedSide();
    const before = side.mounted.surfaceIds();
    providerOpen = () => {
      contribution().activation!.retry();
      return sideTarget();
    };
    expect(side.open()).toBeNull();
    expectOneLoudRefusal();
    expect(side.mounted.surfaceIds()).toEqual(before);
  });

  it("refuses when no workbench is mounted to open it", async () => {
    await readyProvider();
    providerOpen = () => sideTarget();
    expect(contribution().open(INPUT)).toBeNull();
    expectOneLoudRefusal();
  });

  it("raises the existing floating chat without docking it or adding a tab", async () => {
    const side = await mountedSide();
    const mainSurfaceId = side.layout().activeSurfaceId;
    providerOpen = () => sideTarget();
    const first = side.open() as { surfaceId: string };
    await waitFor(() => expect(side.rightIds()).toEqual([first.surfaceId]));
    act(() => side.mounted.current().layout.floatSurface(first.surfaceId));
    await waitFor(() => expect(side.rightIds()).toEqual([]));

    const focused = side.layout();
    expect(focused.activeSurfaceId).toBe(first.surfaceId);
    expect(side.open()).toEqual({ status: "refocused", surfaceId: first.surfaceId });
    expect(side.layout()).toBe(focused);

    act(() => side.mounted.current().layout.restoreLayout({
      ...focused,
      activeRegionId: "main",
      activeSurfaceId: mainSurfaceId,
    }));
    const before = side.layout().floating[0]!;
    expect(side.layout().activeSurfaceId).toBe(mainSurfaceId);
    expect(side.open()).toEqual({ status: "refocused", surfaceId: first.surfaceId });
    expect(openReports()).toHaveLength(0);
    expect(side.rightIds()).toEqual([]);
    expect(side.layout().floating.map((overlay) => overlay.ref.surfaceId)).toEqual([first.surfaceId]);
    expect(side.layout().floating[0]!.zIndex).toBeGreaterThan(before.zIndex);
    expect(side.layout().activeSurfaceId).toBe(first.surfaceId);
  });

  it("restores a closed bottom region and focuses the exact existing chat", async () => {
    const side = await mountedSide();
    providerOpen = () => sideTarget();
    const { surfaceId } = side.open() as { surfaceId: string };
    act(() => side.mounted.current().layout.moveSurface(surfaceId, "bottom"));
    act(() => side.mounted.current().layout.closeRegion("bottom"));
    expect(side.layout().regions.bottom.mode).toBe("closed");

    expect(side.open()).toEqual({ status: "refocused", surfaceId });
    expect(side.layout().regions.bottom.mode).toBe("open");
    expect(side.layout().regions.bottom.activeSurfaceId).toBe(surfaceId);
    expect(side.rightIds()).toEqual([]);
    expect(openReports()).toHaveLength(0);
  });

  it("still reports a foreign binding occupying the derived side-tab ID", async () => {
    const side = await mountedSide();
    providerOpen = () => sideTarget();
    const { surfaceId } = side.open() as { surfaceId: string };
    await waitFor(() => expect(side.rightIds()).toEqual([surfaceId]));
    act(() => side.mounted.current().layout.moveSurface(surfaceId, "main"));
    const moved = side.layout();
    act(() => side.mounted.current().layout.restoreLayout({
      ...moved,
      surfaces: {
        ...moved.surfaces,
        [surfaceId]: { ...moved.surfaces[surfaceId]!, chatBinding: sideBinding("a_other") },
      },
    }));
    const before = side.layout();

    expect(side.open()).toBeNull();
    expectOneLoudRefusal();
    expect(side.layout()).toBe(before);
  });

  it("Bento: Open on a side target opens the tab and navigates nowhere", async () => {
    await readyProvider();
    providerOpen = () => sideTarget();
    let navigation: NavProbe["navigation"] | null = null;
    const mounted = await mountWithNavigation(
      <BentoFor onNavigate={(target) => navigation!.to(projectIntegrationViewRef(target))} />,
    );
    navigation = mounted.current().navigation;
    fireEvent.click(await screen.findByRole("button", { name: /Go to thread/ }));

    await waitFor(() =>
      expect(surfaceIdsInTree(mounted.current().layout.state.regions.right.tree)).toHaveLength(1),
    );
    expect(mounted.spies.to).not.toHaveBeenCalled();
    expect(mounted.spies.record).not.toHaveBeenCalled();
    expect(openReports()).toHaveLength(0);
  });

  it("Fleet: a side target opens the tab and navigates nowhere", async () => {
    await readyProvider("lens.nexus");
    providerOpen = () =>
      sideTarget({
        extensionId: "lens.nexus",
        chatBinding: { ...sideBinding(), resolverId: "lens.nexus.chat" },
      });
    const mounted = await mountWithNavigation(<FleetOpen />);
    fireEvent.click(await screen.findByRole("button", { name: "open-member" }));

    await waitFor(() =>
      expect(surfaceIdsInTree(mounted.current().layout.state.regions.right.tree)).toHaveLength(1),
    );
    expect(mounted.spies.to).not.toHaveBeenCalled();
    expect(openReports("lens.nexus:projectIntegrations.open")).toHaveLength(0);
  });
});

describe("project integration fleet source", () => {
  const FLEET_LINK = writerLink("link-1");

  function manifestWithFleet(fleet: unknown) {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (raw.contributes as Record<string, unknown>).projectIntegrations = [
      {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Project threads",
        goToLabel: "Go to thread",
        ...(fleet ? { fleet } : {}),
      },
    ];
    return raw;
  }

  function fleetPlugin(
    rowsFor: (links: readonly ProjectIntegrationRuntimeLink[]) => readonly ProjectFleetLinkRow[],
    extra: Record<string, unknown> = {},
  ) {
    const listeners = new Set<() => void>();
    const refresh = vi.fn(async (links: readonly ProjectIntegrationRuntimeLink[]) => rowsFor(links));
    const plugin: LensPlugin = {
      activate(ctx) {
        GOOD_PLUGIN.activate(ctx);
        ctx.projectIntegrations.bind("nexus", {
          Render: () => <div>ready</div>,
          open: ({ projectId }) => ({ extensionId: "lens.testnexus", surfaceId: "home", params: { projectId } }),
          fleet: {
            getSnapshot: rowsFor,
            subscribe: (listener: () => void) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
            refresh,
          },
          ...extra,
        });
      },
    };
    return { plugin, refresh, notify: () => listeners.forEach((listener) => listener()) };
  }

  function nexusContribution() {
    return listRegisteredExtensions()
      .find((extension) => extension.id === "lens.testnexus")!
      .projectIntegrations.find((integration) => integration.id === "nexus")!;
  }

  const rows = (links: readonly ProjectIntegrationRuntimeLink[]): ProjectFleetLinkRow[] =>
    links.map((link) => ({ linkId: link.id, label: "ace", state: "online" }));

  it("takes PM eligibility only from the manifest and retires a capture on retry", async () => {
    const raw = manifestWithFleet({ kinds: ["agent", "other"], label: "Agent" });
    const contributes = raw.contributes as { projectIntegrations: Record<string, unknown>[] };
    contributes.projectIntegrations[0].projectManagerKind = "agent";
    const provider = fleetPlugin(rows, { projectManagerDeclaration: { kinds: ["other"] } });
    const manifests = loadManifests(() => [{ folder: "lens.testnexus", raw }]);
    expect(manifests[0].error).toBeNull();
    registerManifestPlugins({ manifests, entries: entriesWith(provider.plugin) });
    const contribution = nexusContribution();
    const declaration = contribution.projectManagerDeclaration!;
    expect(declaration.kinds).toEqual(["agent"]);
    expect(declaration.capture()).toBeNull();
    await contribution.actionItems!.refresh();
    const isCurrent = declaration.capture()!;
    expect(isCurrent()).toBe(true);
    contribution.activation!.retry();
    await waitFor(() => expect(declaration.capture()?.()).toBe(true));
    expect(isCurrent()).toBe(false);
  });

  it("exposes only frozen manifest page components before and after activation", async () => {
    const raw = manifestWithFleet({ kinds: ["nexus-agent"], label: "Agent" });
    const contributes = raw.contributes as { projectIntegrations: Record<string, unknown>[] };
    const declaration = { id: "agent-activity", version: 1, source: "fleet" };
    contributes.projectIntegrations[0].pageComponents = [declaration];
    const provider = fleetPlugin(rows, { pageComponents: [{ id: "smuggled", render: vi.fn() }] });
    const manifests = loadManifests(() => [{ folder: "lens.testnexus", raw }]);
    expect(manifests[0].error).toBeNull();
    registerManifestPlugins({ manifests, entries: entriesWith(provider.plugin) });
    const contribution = nexusContribution();
    expect(contribution.pageComponents).toEqual([declaration]);
    expect(Object.isFrozen(contribution.pageComponents)).toBe(true);
    expect(Object.isFrozen(contribution.pageComponents![0])).toBe(true);
    expect(provider.refresh).not.toHaveBeenCalled();
    await contribution.fleet!.refresh([FLEET_LINK]);
    expect(nexusContribution().pageComponents).toEqual([declaration]);
  });

  it("omits undeclared page components even with a real Fleet binding", async () => {
    const raw = manifestWithFleet({ kinds: ["nexus-agent"], label: "Agent" });
    const provider = fleetPlugin(rows, {
      pageComponents: [{ id: "agent-activity", version: 1, source: "fleet" }],
    });
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw }]),
      entries: entriesWith(provider.plugin),
    });
    await nexusContribution().fleet!.refresh([FLEET_LINK]);
    expect(nexusContribution()).not.toHaveProperty("pageComponents");
  });

  it("rejects ambiguous or executable page declarations", () => {
    const good = { id: "agent-activity", version: 1, source: "fleet" };
    for (const bad of [
      null, [], good, [null], [good, good], [{ ...good, id: "provider.foo" }],
      [{ ...good, id: "a".repeat(65) }], [{ ...good, id: "activity\n" }],
      [{ ...good, version: 2 }], [{ ...good, version: true }],
      [{ ...good, source: "runtimeLinks" }], [{ ...good, render: vi.fn() }],
    ]) {
      const raw = manifestWithFleet({ kinds: ["nexus-agent"], label: "Agent" });
      const contributes = raw.contributes as { projectIntegrations: Record<string, unknown>[] };
      contributes.projectIntegrations[0].pageComponents = bad;
      const result = promoteManifest("lens.testnexus", raw);
      expect(result.manifest).toBeNull();
      expect(result.error).toContain("projectIntegrations[0].pageComponents");
    }
  });

  it("declares Fleet kinds and label from the manifest before the plugin activates", async () => {
    const provider = fleetPlugin(rows);
    registerManifestPlugins({
      manifests: loadManifests(() => [
        {
          folder: "lens.testnexus",
          raw: manifestWithFleet({ kinds: ["nexus-agent"], label: "Nexus agent" }),
        },
      ]),
      entries: entriesWith(provider.plugin),
    });
    const contribution = nexusContribution();
    expect(contribution.fleetDeclaration).toEqual({ kinds: ["nexus-agent"], label: "Nexus agent" });
    expect(Object.isFrozen(contribution.fleetDeclaration)).toBe(true);
    // Not activated yet: the provider cannot project, so the host falls back.
    expect(contribution.fleet!.getSnapshot([FLEET_LINK])).toBeNull();

    await expect(contribution.fleet!.refresh([FLEET_LINK])).resolves.toEqual(rows([FLEET_LINK]));
    expect(provider.refresh).toHaveBeenCalledWith([FLEET_LINK]);
    expect(contribution.fleet!.getSnapshot([FLEET_LINK])).toEqual(rows([FLEET_LINK]));
  });

  it("exposes no Fleet without a manifest declaration, whatever the binding supplies", async () => {
    const provider = fleetPlugin(rows, {
      // A binding cannot declare Fleet kinds; only the manifest can.
      fleetDeclaration: { kinds: ["nexus-agent"], label: "Smuggled" },
      projectManagerDeclaration: { kinds: ["nexus-agent"] },
    });
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: manifestWithFleet(undefined) }]),
      entries: entriesWith(provider.plugin),
    });
    await nexusContribution().actionItems!.refresh();
    expect(nexusContribution().fleetDeclaration).toBeUndefined();
    expect(nexusContribution().projectManagerDeclaration).toBeUndefined();
    expect(nexusContribution().fleet).toBeUndefined();
  });

  it("isolates a provider whose subscribe throws, falling back to null across activations", async () => {
    let broken = true;
    const listeners = new Set<() => void>();
    const plugin: LensPlugin = {
      activate(ctx) {
        GOOD_PLUGIN.activate(ctx);
        const failNow = broken;
        ctx.projectIntegrations.bind("nexus", {
          Render: () => <div>ready</div>,
          open: ({ projectId }) => ({ extensionId: "lens.testnexus", surfaceId: "home", params: { projectId } }),
          fleet: {
            getSnapshot: rows,
            subscribe: (listener: () => void) => {
              if (failNow) throw new Error("provider subscribe broke");
              listeners.add(listener);
              return () => {
                throw new Error("provider cleanup broke");
              };
            },
            refresh: async (links) => rows(links),
          },
        });
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: manifestWithFleet({ kinds: ["nexus-agent"], label: "Nexus agent" }) },
      ]),
      entries: entriesWith(plugin),
    });
    const fleet = nexusContribution().fleet!;
    const listener = vi.fn();
    let unsubscribe: () => void = () => undefined;
    expect(() => {
      unsubscribe = fleet.subscribe(listener);
    }).not.toThrow();
    await fleet.refresh([FLEET_LINK]);
    // The failing binding cannot project: the host falls back.
    expect(fleet.getSnapshot([FLEET_LINK])).toBeNull();
    await expect(fleet.refresh([FLEET_LINK])).resolves.toBeNull();

    broken = false;
    nexusContribution().activation!.retry();
    await waitFor(() => expect(fleet.getSnapshot([FLEET_LINK])).toEqual(rows([FLEET_LINK])));
    expect(listeners.size).toBe(1);
    expect(() => unsubscribe()).not.toThrow();
  });

  it("re-binds subscribers across activation and drops a refresh that outlived its activation", async () => {
    let generation = 0;
    const settle: Array<() => void> = [];
    const provider = fleetPlugin((links) =>
      links.map((link) => ({ linkId: link.id, label: `gen-${generation}`, state: "online" as const })),
    );
    provider.refresh.mockImplementation(
      (links: readonly ProjectIntegrationRuntimeLink[]) =>
        new Promise((resolve) => {
          const label = `gen-${generation}`;
          settle.push(() =>
            resolve(links.map((link) => ({ linkId: link.id, label, state: "online" as const }))),
          );
        }),
    );
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: manifestWithFleet({ kinds: ["nexus-agent"], label: "Nexus agent" }) },
      ]),
      entries: entriesWith(provider.plugin),
    });
    const fleet = nexusContribution().fleet!;
    const listener = vi.fn();
    const unsubscribe = fleet.subscribe(listener);

    const first = fleet.refresh([FLEET_LINK]);
    await waitFor(() => expect(settle).toHaveLength(1));
    expect(listener).toHaveBeenCalled();
    listener.mockClear();
    provider.notify();
    expect(listener).toHaveBeenCalledTimes(1);

    generation = 1;
    nexusContribution().activation!.retry();
    await waitFor(() => expect(fleet.getSnapshot([FLEET_LINK])).not.toBeNull());
    settle[0]!();
    // The retired activation's rows are not returned; the current ones are.
    await expect(first).resolves.toEqual([{ linkId: "link-1", label: "gen-1", state: "online" }]);
    unsubscribe();
    listener.mockClear();
    provider.notify();
    expect(listener).not.toHaveBeenCalled();
  });

  it("reads no working directories from a binding without the method (C35)", async () => {
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: manifestWithFleet({ kinds: ["nexus-agent"], label: "Nexus agent" }) },
      ]),
      entries: entriesWith(fleetPlugin(rows).plugin),
    });
    await expect(nexusContribution().fleet!.workdirs!([FLEET_LINK])).resolves.toBeNull();
  });

  it("forwards working-directory reads to the current activation only (C35, C44)", async () => {
    const declared = manifestWithFleet({ kinds: ["nexus-agent"], label: "Nexus agent" });
    const settle: Array<() => void> = [];
    const workdirs = vi.fn(
      (links: readonly ProjectIntegrationRuntimeLink[]) =>
        new Promise<{ linkId: string; path: string }[]>((resolve) => {
          settle.push(() => resolve(links.map((link) => ({ linkId: link.id, path: "/work/lens-ace" }))));
        }),
    );
    const plugin: LensPlugin = {
      activate(ctx) {
        GOOD_PLUGIN.activate(ctx);
        ctx.projectIntegrations.bind("nexus", {
          Render: () => <div>ready</div>,
          open: ({ projectId }) => ({ extensionId: "lens.testnexus", surfaceId: "home", params: { projectId } }),
          fleet: {
            getSnapshot: rows,
            subscribe: () => () => undefined,
            refresh: async (links) => rows(links),
            workdirs,
          },
        });
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: declared }]),
      entries: entriesWith(plugin),
    });
    const fleet = nexusContribution().fleet!;
    const first = fleet.workdirs!([FLEET_LINK]);
    await waitFor(() => expect(settle).toHaveLength(1));
    settle[0]!();
    await expect(first).resolves.toEqual([{ linkId: "link-1", path: "/work/lens-ace" }]);
    expect(workdirs).toHaveBeenCalledWith([FLEET_LINK]);

    // A read that outlives its activation returns nothing.
    const stale = fleet.workdirs!([FLEET_LINK]);
    await waitFor(() => expect(settle).toHaveLength(2));
    nexusContribution().activation!.retry();
    await waitFor(() => expect(fleet.getSnapshot([FLEET_LINK])).not.toBeNull());
    settle[1]!();
    await expect(stale).resolves.toBeNull();
  });
});

describe("project integration comment delivery", () => {
  const AGENT_LINK = { ...writerLink("link-agent"), kind: "nexus-agent", target_id: "a_ace" };
  const INPUT = { link: AGENT_LINK, message: "[lens] Comment on T-1\nPing", idempotencyKey: "lens-comment:snap-1" };

  function manifestWith(fleet: unknown) {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (raw.contributes as Record<string, unknown>).projectIntegrations = [
      {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Project threads",
        goToLabel: "Go to thread",
        ...(fleet ? { fleet } : {}),
      },
    ];
    return raw;
  }

  function deliveryPlugin(send: (input: unknown) => unknown, extra: Record<string, unknown> = {}) {
    const calls: unknown[] = [];
    const plugin: LensPlugin = {
      activate(ctx) {
        GOOD_PLUGIN.activate(ctx);
        ctx.projectIntegrations.bind("nexus", {
          Render: () => <div>ready</div>,
          open: ({ projectId }) => ({ extensionId: "lens.testnexus", surfaceId: "home", params: { projectId } }),
          // A hostile provider may answer anything: the host reads it once.
          commentDelivery: {
            send: ((input: unknown) => {
              calls.push(input);
              return send(input);
            }) as never,
          },
          ...extra,
        });
      },
    };
    return { plugin, calls };
  }

  function register(plugin: LensPlugin, fleet: unknown = { kinds: ["nexus-agent"], label: "Nexus agent" }) {
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: manifestWith(fleet) }]),
      entries: entriesWith(plugin),
    });
    return listRegisteredExtensions()
      .find((extension) => extension.id === "lens.testnexus")!
      .projectIntegrations.find((integration) => integration.id === "nexus")!;
  }

  it("activates the provider and returns its receipt as a frozen plain value", async () => {
    const provider = deliveryPlugin(async () => ({ status: "accepted", messageId: "m_7", extra: "dropped" }));
    const contribution = register(provider.plugin);

    const result = await contribution.commentDelivery!.send(INPUT);

    expect(result).toEqual({ status: "accepted", messageId: "m_7" });
    expect(Object.isFrozen(result)).toBe(true);
    expect(provider.calls).toEqual([INPUT]);
    expect(Object.isFrozen(provider.calls[0])).toBe(true);
  });

  it("is offered only for a manifest Fleet declaration and only for its kinds", async () => {
    const undeclared = deliveryPlugin(async () => ({ status: "accepted", messageId: "m_1" }));
    expect(register(undeclared.plugin, null).commentDelivery).toBeUndefined();
    __resetPluginActivations();
    unregisterExtension("lens.testnexus");

    const declared = deliveryPlugin(async () => ({ status: "accepted", messageId: "m_1" }));
    const contribution = register(declared.plugin);
    const thread = await contribution.commentDelivery!.send({ ...INPUT, link: writerLink("link-thread") });
    expect(thread).toMatchObject({ status: "refused" });
    expect(declared.calls).toEqual([]);
  });

  it("refuses a malformed request before the provider is touched", async () => {
    const provider = deliveryPlugin(async () => ({ status: "accepted", messageId: "m_1" }));
    const contribution = register(provider.plugin);
    for (const bad of [
      { ...INPUT, message: "   " },
      { ...INPUT, message: "x".repeat(20_001) },
      { ...INPUT, idempotencyKey: "has space" },
      { ...INPUT, link: null },
    ]) {
      await expect(contribution.commentDelivery!.send(bad as never)).resolves.toMatchObject({ status: "refused" });
    }
    expect(provider.calls).toEqual([]);
  });

  it("reads file-owner agents only from the current declared Fleet provider and sends to an exact row", async () => {
    const local = { gatewayUrl: "http://localhost:8080", agentId: "a_ace", node: null, label: "ace", state: "offline" };
    const peer = { ...local, node: "remote", label: "ace@remote", state: "online" };
    const duplicate = { ...local, agentId: "a_duplicate" };
    const send = vi.fn(async (_request: unknown) => ({ status: "accepted", messageId: "m_file", privateField: "dropped" }));
    const refresh = vi.fn(async () => undefined);
    const projected = vi.fn(() => [
      { ...local, privateField: "dropped" }, peer, duplicate, duplicate, { ...peer, node: "INVALID" },
    ]);
    const provider = deliveryPlugin(async () => ({}), { commentDelivery: {
      send: vi.fn(),
      fileOwners: { getSnapshot: projected, subscribe: () => () => undefined, refresh, send },
    } });

    expect(register(provider.plugin, null).commentDelivery?.fileOwners).toBeUndefined();
    __resetPluginActivations();
    unregisterExtension("lens.testnexus");
    const fileOwners = register(provider.plugin).commentDelivery!.fileOwners!;
    expect(fileOwners.getSnapshot()).toEqual([]);
    await fileOwners.refresh();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(fileOwners.getSnapshot()).toEqual([local, peer]);

    const request = {
      gatewayUrl: peer.gatewayUrl, agentId: peer.agentId, node: peer.node,
      message: INPUT.message, idempotencyKey: INPUT.idempotencyKey,
    };
    await expect(fileOwners.send({ ...request, node: "other" })).resolves.toMatchObject({ status: "refused" });
    await expect(fileOwners.send({ ...request, idempotencyKey: "not valid" })).resolves.toMatchObject({ status: "refused" });
    await expect(fileOwners.send({ ...request, gatewayUrl: "http://localhost:7070" })).resolves.toMatchObject({ status: "refused" });
    expect(send).not.toHaveBeenCalled();
    await expect(fileOwners.send(request)).resolves.toEqual({ status: "accepted", messageId: "m_file" });
    expect(send).toHaveBeenCalledWith(request);
    expect(Object.isFrozen(send.mock.calls[0]?.[0])).toBe(true);

    __resetPluginActivations();
    expect(fileOwners.getSnapshot()).toEqual([]);
    await expect(fileOwners.send(request)).resolves.toMatchObject({ status: "refused" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("says so when the provider binds no delivery, and never fabricates a receipt", async () => {
    const plugin: LensPlugin = {
      activate(ctx) {
        GOOD_PLUGIN.activate(ctx);
        ctx.projectIntegrations.bind("nexus", {
          Render: () => <div>ready</div>,
          open: ({ projectId }) => ({ extensionId: "lens.testnexus", surfaceId: "home", params: { projectId } }),
        });
      },
    };
    const result = await register(plugin).commentDelivery!.send(INPUT);
    expect(result).toEqual({ status: "refused", reason: "Test Nexus cannot send comments." });
  });

  it("maps a throw, a rejection or an unreadable answer to unknown, and bounds the provider's words", async () => {
    const answers: Array<() => unknown> = [
      () => {
        throw new Error("secret detail");
      },
      () => Promise.reject(new Error("secret detail")),
      () => ({ status: "accepted" }),
      () => ({ status: "delivered", messageId: "m_1" }),
      () => ({ status: "refused", reason: "Agent\u0007 is gone " + "x".repeat(400) }),
    ];
    let next = 0;
    const provider = deliveryPlugin(() => answers[next++]());
    const contribution = register(provider.plugin);
    const results = [];
    for (let index = 0; index < answers.length; index += 1) {
      results.push(await contribution.commentDelivery!.send(INPUT));
    }
    expect(results.slice(0, 4).map((result) => result.status)).toEqual(["unknown", "unknown", "unknown", "unknown"]);
    expect(JSON.stringify(results.slice(0, 2))).not.toContain("secret detail");
    const refused = results[4] as { status: string; reason: string };
    expect(refused.status).toBe("refused");
    expect(refused.reason.length).toBeLessThanOrEqual(300);
    expect(/[\u0000-\u001f]/.test(refused.reason)).toBe(false);
  });
});

describe("project integration action items read status", () => {
  function manifestWithIntegration() {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (raw.contributes as Record<string, unknown>).projectIntegrations = [
      {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Project threads",
        goToLabel: "Go to thread",
      },
    ];
    return raw;
  }

  /** A provider whose actionItems source reports `status()` (omitted when null). */
  function statusPlugin(status: (() => unknown) | null) {
    const listeners = new Set<() => void>();
    const plugin: LensPlugin = {
      activate(ctx) {
        GOOD_PLUGIN.activate(ctx);
        ctx.projectIntegrations.bind("nexus", {
          Render: () => <div>ready</div>,
          open: ({ projectId }) => ({
            extensionId: "lens.testnexus",
            surfaceId: "home",
            params: { projectId },
          }),
          actionItems: {
            getSnapshot: () => [],
            subscribe: (listener: () => void) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
            refresh: async () => [],
            ...(status
              ? { readStatus: status as NonNullable<ProjectActionItemsSource["readStatus"]> }
              : {}),
          },
        });
      },
    };
    return { plugin, notify: () => listeners.forEach((listener) => listener()) };
  }

  function register(plugin: LensPlugin) {
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: manifestWithIntegration() }]),
      entries: entriesWith(plugin),
    });
    const contribution = listRegisteredExtensions()
      .find((extension) => extension.id === "lens.testnexus")!
      .projectIntegrations.find((integration) => integration.id === "nexus")!;
    return { contribution, source: contribution.actionItems! };
  }

  it("forwards the current provider's status and reports none before activation", async () => {
    let status: unknown = { state: "stale", error: "Backend offline" };
    const provider = statusPlugin(() => status);
    const { contribution, source } = register(provider.plugin);

    expect(typeof source.readStatus).toBe("function");
    expect(contribution.activation!.getSnapshot()).toEqual({ status: "idle" });
    expect(source.readStatus!()).toBeUndefined();

    const listener = vi.fn();
    const unsubscribe = source.subscribe(listener);
    await source.refresh();
    expect(contribution.activation!.getSnapshot()).toEqual({ status: "ready" });
    expect(source.readStatus!()).toEqual({ state: "stale", error: "Backend offline" });

    listener.mockClear();
    status = { state: "current" };
    provider.notify();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(source.readStatus!()).toEqual({ state: "current" });
    unsubscribe();
  });

  it("leaves no stale status and fabricates no current one while an activation is retired and retried", async () => {
    let generation = 0;
    const provider = statusPlugin(() =>
      generation === 0
        ? { state: "stale", error: "Backend offline" }
        : { state: "current" },
    );
    const { contribution, source } = register(provider.plugin);
    const listener = vi.fn();
    const unsubscribe = source.subscribe(listener);
    await source.refresh();
    expect(source.readStatus!()).toEqual({ state: "stale", error: "Backend offline" });

    generation = 1;
    listener.mockClear();
    contribution.activation!.retry();
    expect(contribution.activation!.getSnapshot().status).not.toBe("ready");
    expect(source.readStatus!()).toBeUndefined();
    expect(listener).toHaveBeenCalled();

    await waitFor(() =>
      expect(contribution.activation!.getSnapshot()).toEqual({ status: "ready" }),
    );
    expect(source.readStatus!()).toEqual({ state: "current" });
    unsubscribe();
  });

  it("stays absent for a provider that does not implement readStatus", async () => {
    const { source } = register(statusPlugin(null).plugin);
    await source.refresh();
    expect(source.readStatus!()).toBeUndefined();
  });

  it("isolates a provider readStatus that throws or returns an unknown shape", async () => {
    let behaviour: "throw" | "garbage" = "throw";
    const { source } = register(
      statusPlugin(() => {
        if (behaviour === "throw") throw new Error("provider status broke");
        return { state: "fresh-ish" };
      }).plugin,
    );
    await source.refresh();
    expect(() => source.readStatus!()).not.toThrow();
    expect(source.readStatus!()).toBeUndefined();
    behaviour = "garbage";
    expect(source.readStatus!()).toBeUndefined();
  });

  // The provider controls every object the door touches (the binding, its
  // actionItems source, the readStatus property and the returned status), so
  // the whole read is one contained transaction: any getter or call may
  // throw or retire the activation, and only a status read in full from the
  // still-current activation and binding is returned.

  /** A binding built by the test; getters are defined, never spread. */
  function bindingPlugin(build: (base: Record<string, unknown>) => object) {
    const plugin: LensPlugin = {
      activate(ctx) {
        GOOD_PLUGIN.activate(ctx);
        const base: Record<string, unknown> = {
          Render: () => <div>ready</div>,
          open: ({ projectId }: { projectId: string }) => ({
            extensionId: "lens.testnexus",
            surfaceId: "home",
            params: { projectId },
          }),
        };
        ctx.projectIntegrations.bind(
          "nexus",
          build(base) as Parameters<PluginContext["projectIntegrations"]["bind"]>[1],
        );
      },
    };
    return plugin;
  }

  function sourceWith(extra: PropertyDescriptorMap) {
    return Object.defineProperties(
      { getSnapshot: () => [], subscribe: () => () => undefined, refresh: async () => [] },
      extra,
    );
  }

  async function settle(contribution: ReturnType<typeof register>["contribution"]) {
    await waitFor(() =>
      expect(contribution.activation!.getSnapshot()).toEqual({ status: "ready" }),
    );
  }

  it("review witness: isolates the provider readStatus accessor", async () => {
    const { source } = register(
      bindingPlugin((base) =>
        Object.assign(base, {
          actionItems: sourceWith({
            readStatus: {
              get() {
                throw new Error("readStatus getter broke");
              },
            },
          }),
        }),
      ),
    );
    await source.refresh();
    expect(() => source.readStatus!()).not.toThrow();
    expect(source.readStatus!()).toBeUndefined();
  });

  it("review witness: isolates returned status accessors", async () => {
    const { source } = register(
      statusPlugin(() => ({
        get state() {
          throw new Error("status state getter broke");
        },
      })).plugin,
    );
    await source.refresh();
    expect(() => source.readStatus!()).not.toThrow();
    expect(source.readStatus!()).toBeUndefined();
  });

  it("review witness: drops a status returned after its call retires the activation", async () => {
    let retire = () => {};
    const { source, contribution } = register(
      statusPlugin(() => {
        retire();
        return { state: "stale", error: "retired provider status" };
      }).plugin,
    );
    await source.refresh();
    retire = () => contribution.activation!.retry();
    const result = source.readStatus!();
    retire = () => {};
    expect(contribution.activation!.getSnapshot().status).not.toBe("ready");
    expect(result).toBeUndefined();
    await settle(contribution);
  });

  it("drops a status when the binding's actionItems getter retires the activation", async () => {
    let retire = () => {};
    const source = sourceWith({
      readStatus: { value: () => ({ state: "stale", error: "from a retired binding" }) },
    });
    const { source: door, contribution } = register(
      bindingPlugin((base) =>
        Object.defineProperty(base, "actionItems", {
          get() {
            retire();
            return source;
          },
        }),
      ),
    );
    await door.refresh();
    retire = () => contribution.activation!.retry();
    const result = door.readStatus!();
    retire = () => {};
    expect(result).toBeUndefined();
    await settle(contribution);
  });

  it("drops a status when the readStatus getter retires the activation", async () => {
    let retire = () => {};
    const { source, contribution } = register(
      bindingPlugin((base) =>
        Object.assign(base, {
          actionItems: sourceWith({
            readStatus: {
              get() {
                retire();
                return () => ({ state: "stale", error: "from a retired getter" });
              },
            },
          }),
        }),
      ),
    );
    await source.refresh();
    retire = () => contribution.activation!.retry();
    const result = source.readStatus!();
    retire = () => {};
    expect(result).toBeUndefined();
    await settle(contribution);
  });

  it("drops a status when reading its state or error retires the activation", async () => {
    for (const field of ["state", "error"] as const) {
      __resetPluginActivations();
      unregisterExtension("lens.testnexus");
      let retire = () => {};
      const { source, contribution } = register(
        statusPlugin(() => ({
          get state() {
            if (field === "state") retire();
            return "stale";
          },
          get error() {
            if (field === "error") retire();
            return "from a retired status";
          },
        })).plugin,
      );
      await source.refresh();
      retire = () => contribution.activation!.retry();
      const result = source.readStatus!();
      retire = () => {};
      expect(result, field).toBeUndefined();
      await settle(contribution);
    }
  });

  it("reads the source, the readStatus property and each status field exactly once into a plain status", async () => {
    const reads = { actionItems: 0, readStatus: 0, state: 0, error: 0 };
    const source = sourceWith({
      readStatus: {
        get() {
          reads.readStatus += 1;
          return () => ({
            get state() {
              reads.state += 1;
              return "stale";
            },
            get error() {
              reads.error += 1;
              return "Backend offline";
            },
          });
        },
      },
    });
    const { source: door } = register(
      bindingPlugin((base) =>
        Object.defineProperty(base, "actionItems", {
          get() {
            reads.actionItems += 1;
            return source;
          },
        }),
      ),
    );
    await door.refresh();
    Object.assign(reads, { actionItems: 0, readStatus: 0, state: 0, error: 0 });

    const status = door.readStatus!();

    expect(status).toEqual({ state: "stale", error: "Backend offline" });
    expect(Object.getOwnPropertyDescriptor(status, "state")).toHaveProperty("value", "stale");
    expect(reads).toEqual({ actionItems: 1, readStatus: 1, state: 1, error: 1 });
  });
});

// Pin (C35 "Decisions source"): the dashboard's `decisions` source is
// host-only. Only the bundled Action Board supplies it; a manifest binding
// cannot, because the adapter builds each contribution field by field. This
// guards existing adapter behaviour, so it passes before the source exists.
describe("project integration decisions source is host-only", () => {
  it("never carries a manifest binding's decisions onto the contribution, before or after activation", async () => {
    const smuggled = {
      subscribe: vi.fn(() => () => undefined),
      getSnapshot: vi.fn(() => null),
      refresh: vi.fn(),
    };
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (raw.contributes as Record<string, unknown>).projectIntegrations = [
      {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Project threads",
        goToLabel: "Go to thread",
      },
    ];
    const extra: Record<string, unknown> = { decisions: smuggled };
    const plugin: LensPlugin = {
      activate(ctx) {
        GOOD_PLUGIN.activate(ctx);
        ctx.projectIntegrations.bind("nexus", {
          Render: () => <div>ready</div>,
          open: ({ projectId }) => ({ extensionId: "lens.testnexus", surfaceId: "home", params: { projectId } }),
          ...extra,
        });
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw }]),
      entries: entriesWith(plugin),
    });
    const contribution = () =>
      listRegisteredExtensions()
        .find((extension) => extension.id === "lens.testnexus")!
        .projectIntegrations.find((integration) => integration.id === "nexus")!;
    expect("decisions" in contribution()).toBe(false);
    await contribution().actionItems!.refresh();
    expect(contribution().activation!.getSnapshot()).toEqual({ status: "ready" });
    expect("decisions" in contribution()).toBe(false);
    expect(smuggled.subscribe).not.toHaveBeenCalled();
    expect(smuggled.getSnapshot).not.toHaveBeenCalled();
  });

  it("never carries a manifest binding's ProjectView (the project tab's full view) onto the contribution", async () => {
    const ProjectView = vi.fn(() => <div>smuggled board</div>);
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (raw.contributes as Record<string, unknown>).projectIntegrations = [
      { id: "nexus", contract: "lens.project-nexus", version: 1, title: "Project threads", goToLabel: "Go to thread" },
    ];
    const extra: Record<string, unknown> = { ProjectView };
    const plugin: LensPlugin = {
      activate(ctx) {
        GOOD_PLUGIN.activate(ctx);
        ctx.projectIntegrations.bind("nexus", {
          Render: () => <div>ready</div>,
          open: ({ projectId }) => ({ extensionId: "lens.testnexus", surfaceId: "home", params: { projectId } }),
          ...extra,
        });
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw }]),
      entries: entriesWith(plugin),
    });
    const contribution = () =>
      listRegisteredExtensions()
        .find((extension) => extension.id === "lens.testnexus")!
        .projectIntegrations.find((integration) => integration.id === "nexus")!;
    await contribution().actionItems!.refresh();
    expect(contribution().activation!.getSnapshot()).toEqual({ status: "ready" });
    expect("ProjectView" in contribution()).toBe(false);
    expect(ProjectView).not.toHaveBeenCalled();
  });

  it("carries a manifest-declared projectTab onto the contribution", async () => {
    const declaredRaw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (declaredRaw.contributes as Record<string, unknown>).projectIntegrations = [
      {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Project threads",
        goToLabel: "Go to thread",
        projectTab: { label: "Hub" },
      },
    ];
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: declaredRaw }]),
      entries: entriesWith(GOOD_PLUGIN),
    });
    const declared = () =>
      listRegisteredExtensions()
        .find((extension) => extension.id === "lens.testnexus")!
        .projectIntegrations.find((integration) => integration.id === "nexus")!;
    expect(declared().projectTab).toEqual({ label: "Hub" });
    expect(Object.isFrozen(declared().projectTab)).toBe(true);
    await declared().actionItems!.refresh();
    expect(declared().projectTab).toEqual({ label: "Hub" });
  });

  it("never carries a binding-smuggled projectTab onto the contribution", async () => {
    const undeclaredRaw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (undeclaredRaw.contributes as Record<string, unknown>).projectIntegrations = [
      { id: "nexus", contract: "lens.project-nexus", version: 1, title: "Project threads", goToLabel: "Go to thread" },
    ];
    const smuggled: Record<string, unknown> = { projectTab: { label: "Smuggled" } };
    const plugin: LensPlugin = {
      activate(ctx) {
        GOOD_PLUGIN.activate(ctx);
        ctx.projectIntegrations.bind("nexus", {
          Render: () => <div>ready</div>,
          open: ({ projectId }) => ({ extensionId: "lens.testnexus", surfaceId: "home", params: { projectId } }),
          ...smuggled,
        });
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: undeclaredRaw }]),
      entries: entriesWith(plugin),
    });
    const undeclared = () =>
      listRegisteredExtensions()
        .find((extension) => extension.id === "lens.testnexus")!
        .projectIntegrations.find((integration) => integration.id === "nexus")!;
    expect("projectTab" in undeclared()).toBe(false);
    expect("projectTabBadge" in undeclared()).toBe(false);
    await undeclared().actionItems!.refresh();
    expect("projectTab" in undeclared()).toBe(false);
    expect("projectTabBadge" in undeclared()).toBe(false);
  });

  it("exposes a fenced projectTabBadge only when projectTab is declared and drops invalid counts", async () => {
    const declaredRaw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (declaredRaw.contributes as Record<string, unknown>).projectIntegrations = [
      {
        id: "changes",
        contract: "lens.project-changes",
        version: 1,
        title: "Changes",
        goToLabel: "Open changes",
        projectTab: { label: "Changes" },
      },
    ];
    let reported: unknown = 3;
    const listeners = new Set<() => void>();
    const plugin: LensPlugin = {
      activate(ctx) {
        GOOD_PLUGIN.activate(ctx);
        ctx.projectIntegrations.bind("changes", {
          Render: () => <div>ready</div>,
          projectTabBadge: {
            getCount: () => reported as number | null,
            subscribe: (_projectId, listener) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
          },
          open: ({ projectId }) => ({ extensionId: "lens.testnexus", surfaceId: "home", params: { projectId } }),
        });
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: declaredRaw }]),
      entries: entriesWith(plugin),
    });
    const badge = listRegisteredExtensions()
      .find((extension) => extension.id === "lens.testnexus")!
      .projectIntegrations.find((integration) => integration.id === "changes")!
      .projectTabBadge!;
    expect(badge.getCount("proj-1")).toBeNull();
    const onChange = vi.fn();
    const stop = badge.subscribe("proj-1", onChange);
    await waitFor(() => expect(badge.getCount("proj-1")).toBe(3));
    reported = -5;
    expect(badge.getCount("proj-1")).toBeNull();
    reported = 1.5;
    expect(badge.getCount("proj-1")).toBeNull();
    reported = 2;
    for (const listener of listeners) listener();
    expect(onChange).toHaveBeenCalled();
    expect(badge.getCount("proj-1")).toBe(2);
    stop();
  });

  it("refuses malformed projectTab declarations in manifests", () => {
    const cases: Array<Record<string, unknown>> = [
      { label: "   " },
      { label: "a".repeat(33) },
      { label: "Bad\nTab" },
      { label: "Hub", extra: true },
    ];
    for (const bad of cases) {
      const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
      (raw.contributes as Record<string, unknown>).projectIntegrations = [
        {
          id: "nexus",
          contract: "lens.project-nexus",
          version: 1,
          title: "Project threads",
          goToLabel: "Go to thread",
          projectTab: bad,
        },
      ];
      const result = promoteManifest("lens.testnexus", raw);
      expect(result.manifest).toBeNull();
      expect(result.error).toContain("[plugin-gate] lens.testnexus");
    }
  });

  it("never carries a manifest binding's HeaderControls (the Overview panel's header controls) onto the contribution", async () => {
    const HeaderControls = vi.fn(() => <div>smuggled controls</div>);
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (raw.contributes as Record<string, unknown>).projectIntegrations = [
      { id: "nexus", contract: "lens.project-nexus", version: 1, title: "Project threads", goToLabel: "Go to thread" },
    ];
    const extra: Record<string, unknown> = { HeaderControls };
    const plugin: LensPlugin = {
      activate(ctx) {
        GOOD_PLUGIN.activate(ctx);
        ctx.projectIntegrations.bind("nexus", {
          Render: () => <div>ready</div>,
          open: ({ projectId }) => ({ extensionId: "lens.testnexus", surfaceId: "home", params: { projectId } }),
          ...extra,
        });
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw }]),
      entries: entriesWith(plugin),
    });
    const contribution = () =>
      listRegisteredExtensions()
        .find((extension) => extension.id === "lens.testnexus")!
        .projectIntegrations.find((integration) => integration.id === "nexus")!;
    await contribution().actionItems!.refresh();
    expect(contribution().activation!.getSnapshot()).toEqual({ status: "ready" });
    expect("HeaderControls" in contribution()).toBe(false);
    expect(HeaderControls).not.toHaveBeenCalled();
  });
});

describe("dev proof seam (window.__lensPluginProof)", () => {
  type ProofSeam = {
    forceBackendFailure(wire: string, on?: boolean): void;
    disablePlugin(id: string): Promise<boolean>;
    enablePlugin(id: string): boolean;
    manifestSourceMarker: { registered: string[] } | null;
  };
  const seam = (): ProofSeam =>
    (window as unknown as Record<string, unknown>).__lensPluginProof as ProofSeam;

  it("exposes the marker and drives disable -> enable round-trips", async () => {
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: NEXUS_LIKE },
      ]),
      entries: entriesWith(GOOD_PLUGIN),
    });
    expect(seam().manifestSourceMarker?.registered).toContain("lens.testnexus");

    expect(await seam().disablePlugin("lens.testnexus")).toBe(true);
    expect(
      listRegisteredExtensions().some((e) => e.id === "lens.testnexus"),
    ).toBe(false);

    expect(seam().enablePlugin("lens.testnexus")).toBe(true);
    expect(
      listRegisteredExtensions().some((e) => e.id === "lens.testnexus"),
    ).toBe(true);
    expect(await seam().disablePlugin("unknown.plugin")).toBe(false);
  });

  it("runs activated plugin teardown before disable removes the host", async () => {
    const deactivate = vi.fn();
    const plugin: LensPlugin = {
      ...GOOD_PLUGIN,
      deactivate,
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: NEXUS_LIKE },
      ]),
      entries: entriesWith(plugin),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((surface) => surface.id === "home")!
      .Render;
    render(<Render {...paneProps()} />);
    await screen.findByText("home-surface-content");

    await seam().disablePlugin("lens.testnexus");

    expect(deactivate).toHaveBeenCalledOnce();
  });

  it("forceBackendFailure makes ctx invoke reject and routes through fail", async () => {
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: NEXUS_LIKE },
      ]),
      entries: {
        "lens.testnexus": async () => ({
          default: {
            activate(ctx) {
              ctx.surfaces.bind("home", function Probe() {
                return <div>probe</div>;
              });
              ctx.surfaces.bind("pane", () => <div />);
              ctx.rail.bind("home-section", () => <div />);
              void ctx.backend
                .invoke("status")
                .catch((error) => ctx.fail("status", error));
            },
          },
        }),
      },
    });
    seam().forceBackendFailure("testnexus.status");
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((s) => s.id === "home")!.Render;
    render(<Render {...paneProps()} />);
    // surface still renders (no blank) even though the invoke failed
    await screen.findByText("probe");
    seam().forceBackendFailure("testnexus.status", false);
  });
});

describe("plugin ctx.nav", () => {
  function OpenComment({ taskRef = "T-12", threadRef = "TH-2" }) {
    return <button type="button" onClick={() => {
      window.dispatchEvent(new CustomEvent("lens:plugin-nav-open-surface", {
        detail: { extensionId: "lens.action-board", surfaceId: "action-board-task", params: { taskRef, threadRef } },
      }));
    }}>Open comment</button>;
  }

  function ChatRegions() {
    const layout = useLayoutPort();
    return (["main", "right", "bottom"] as const).map((id) => <RegionFrame
      key={id} region={layout.state.regions[id]} port={layout} header={DEFAULT_HEADER_CHROME}
      renderSurface={(surface) => surface.kind === "chat"
        ? <div><input aria-label={id + " draft"} /><OpenComment /></div>
        : <div>Task discussion</div>}
    />);
  }

  it("shows the task above a maximized chat and preserves the maximized composer", async () => {
    const board = registerBundledExtension(ACTION_BOARD_EXTENSION_META, registerActionBoardExtension, { source: "legacy-builtin" });
    function Overlays() {
      const layout = useLayoutPort();
      return (
        <TiledLayout
          port={layout}
          renderSurface={(surface) =>
            surface.kind === "chat"
              ? <div><input aria-label="maximized draft" /><OpenComment /></div>
              : <div>{surface.params?.threadRef as string}</div>
          }
        />
      );
    }
    try {
      let probe!: NavProbe;
      render(<PluginNavWrapper onProbe={(next) => { probe = next; }}><Overlays /></PluginNavWrapper>);
      act(() => { probe.layout.maximizeSurface(probe.layout.state.activeSurfaceId); });
      const draft = screen.getByRole("textbox", { name: "maximized draft" });
      fireEvent.change(draft, { target: { value: "draft in full screen" } });
      const chip = screen.getByRole("button", { name: "Open comment" });
      chip.focus();
      fireEvent.click(chip);
      expect(screen.getByText("TH-2").closest(".lens-floating-surface-layer")).toBeTruthy();
      expect(screen.getByRole("textbox", { name: "maximized draft" })).toBe(draft);
      expect((draft as HTMLInputElement).value).toBe("draft in full screen");
      const overlay = probe.layout.state.floating[0]!;
      fireEvent.click(chip);
      expect(probe.layout.state.floating.map(entry => entry.id)).toEqual([overlay.id]);
      expect(probe.layout.state.activeSurfaceId).toBe(overlay.ref.surfaceId);
    } finally {
      await board.dispose();
    }
  });

  it.each([false, true])("opens a ticket from a rail chat in main without opening the drawer (previously below=%s)", async (below) => {
    const board = registerBundledExtension(ACTION_BOARD_EXTENSION_META, registerActionBoardExtension, { source: "legacy-builtin" });
    try {
      let probe!: NavProbe;
      render(<PluginNavWrapper onProbe={(next) => { probe = next; }}><ChatRegions /></PluginNavWrapper>);
      let previous: string | undefined;
      if (below) {
        act(() => openTaskTab(probe.layout, "T-12"));
        previous = probe.layout.state.regions.main.activeSurfaceId!;
        act(() => probe.layout.moveSurface(previous!, "bottom"));
        expect(probe.layout.state.regions.bottom.activeSurfaceId).toBe(previous);
      }
      act(() => { probe.layout.openSurface({ kind: "chat", sessionId: "rail-chat", regionAffinity: "right", placement: "tab" }); });
      const draft = screen.getByRole("textbox", { name: "right draft" });
      draft.focus();
      act(() => {
        if (below) openTaskTab(probe.layout, "T-12");
        else window.dispatchEvent(new CustomEvent("lens:plugin-nav-open-surface", {
          detail: { extensionId: "lens.action-board", surfaceId: "action-board-task", params: { taskRef: "T-12" } },
        }));
      });
      const { regions, surfaces } = probe.layout.state;
      const id = regions.main.activeSurfaceId!;
      expect(surfaces[id]?.params?.taskRef).toBe("T-12");
      if (below) expect(id).toBe(previous);
      expect(surfaceIdsInTree(regions.bottom.tree)).not.toContain(id);
      expect(screen.getByRole("textbox", { name: "right draft" })).toBe(draft);
    } finally {
      await board.dispose();
    }
  });

  it.each([false, true])("keeps the initiating right chat mounted when opening a discussion (existing=%s)", async (existing) => {
    const board = registerBundledExtension(ACTION_BOARD_EXTENSION_META, registerActionBoardExtension, { source: "legacy-builtin" });
    try {
      let probe!: NavProbe;
      render(<PluginNavWrapper onProbe={(next) => { probe = next; }}><ChatRegions /></PluginNavWrapper>);
      let existingId: string | null = null;
      if (existing) {
        fireEvent.click(screen.getByRole("button", { name: "Open comment" }));
        existingId = probe.layout.state.regions.right.activeSurfaceId;
      }
      act(() => { probe.layout.openSurface({ kind: "chat", sessionId: "exact-side-chat", regionAffinity: "right", placement: "tab" }); });
      const sideDraft = screen.getByRole("textbox", { name: "right draft" });
      fireEvent.change(sideDraft, { target: { value: "unfinished" } });
      const sideOpen = sideDraft.parentElement!.querySelector("button")!;
      sideOpen.focus();
      fireEvent.click(sideOpen);
      expect(screen.getByRole("textbox", { name: "right draft" })).toBe(sideDraft);
      expect((sideDraft as HTMLInputElement).value).toBe("unfinished");
      expect(probe.layout.state.regions.bottom.mode).toBe("closed");
      const id = probe.layout.state.regions.main.activeSurfaceId;
      const params = probe.layout.state.surfaces[id!]?.params;
      expect(params).toEqual({
        taskRef: "T-12", threadRef: "TH-2", ...(existing ? { threadOpenRequest: expect.any(String) } : {}),
      });
      if (existing) expect(id).toBe(existingId);
      fireEvent.click(sideOpen);
      expect(probe.layout.state.regions.main.activeSurfaceId).toBe(id);
      expect(probe.layout.state.surfaces[id!]?.params?.threadOpenRequest).not.toBe(params?.threadOpenRequest);
      act(() => { probe.layout.openSurface({ kind: "chat", sessionId: "other-chat", regionAffinity: "bottom", placement: "tab" }); });
      const bottomDraft = screen.getByRole("textbox", { name: "bottom draft" });
      const bottomOpen = bottomDraft.parentElement!.querySelector("button")!;
      bottomOpen.focus();
      fireEvent.click(bottomOpen);
      expect(screen.getByRole("textbox", { name: "bottom draft" })).toBe(bottomDraft);
      expect(probe.layout.state.regions.right.activeSurfaceId).toBe(id);
      expect(Object.values(probe.layout.state.surfaces).filter(s => s.extensionSurfaceId === "action-board-task")).toHaveLength(1);
    } finally {
      await board.dispose();
    }
  });
  it("keeps the main chat while opening and refocusing independent task/comment tabs", async () => {
    const board = registerBundledExtension(ACTION_BOARD_EXTENSION_META, registerActionBoardExtension, { source: "legacy-builtin" });
    try {
      let probe!: NavProbe;
      render(<PluginNavWrapper onProbe={(next) => { probe = next; }}><ChatRegions /></PluginNavWrapper>);
      const draft = screen.getByRole("textbox", { name: "main draft" });
      fireEvent.change(draft, { target: { value: "still working" } });
      draft.focus();
      const main = probe.layout.state.regions.main;
      const to = vi.spyOn(probe.navigation, "to");
      const open = (taskRef: string, threadRef: string) => {
        act(() => {
          window.dispatchEvent(new CustomEvent("lens:plugin-nav-open-surface", {
            detail: { extensionId: "lens.action-board", surfaceId: "action-board-task",
              params: { taskRef, threadRef } },
          }));
        });
        return probe.layout.state.regions.right.activeSurfaceId!;
      };
      const first = open("T-12", "TH-2");
      act(() => { probe.layout.updateSurfaceParams(first, {}, { title: "T-12 · Pay invoices" }); });
      const second = open("T-12", "TH-3");
      const third = open("T-13", "TH-2");
      expect(new Set([first, second, third]).size).toBe(3);
      expect(open("T-12", "TH-2")).toBe(first);
      expect(probe.layout.state.regions.right.tree).toMatchObject({
        type: "leaf", tabSurfaceIds: [first, second, third],
      });
      expect(probe.layout.state.surfaces[first]).toMatchObject({ params: { taskRef: "T-12", threadRef: "TH-2" } });
      expect(probe.layout.state.surfaces[first]?.title).toBe("T-12 · Pay invoices");
      expect(resolveChatPaneBinding(probe.layout.state.surfaces[first]?.chatBinding)).toMatchObject({ chatId: "T-12/TH-2" });
      expect(probe.layout.state.regions.main).toEqual(main);
      expect(screen.getByRole("textbox", { name: "main draft" })).toBe(draft);
      expect((draft as HTMLInputElement).value).toBe("still working");
      expect(to).not.toHaveBeenCalled();
    } finally {
      await board.dispose();
    }
  });
  it.each([false, true])("opens the first Board List ticket after restart in the rail and swaps it (parked detail %s)", async (parked) => {
    const board = registerBundledExtension(ACTION_BOARD_EXTENSION_META, registerActionBoardExtension, { source: "legacy-builtin" });
    try {
      let probe!: NavProbe;
      render(<PluginNavWrapper onProbe={(next) => { probe = next; }}><ChatRegions /></PluginNavWrapper>);
      const regions = () => probe.layout.state.regions;
      if (parked) {
        // Simulate a legacy persisted global Board with an exclusive parked detail companion.
        const [boardInput] = buildExtensionSurfaceOpenInputs({ extensionId: "lens.action-board", surfaceId: "action-board", params: {} });
        const [detailInput] = buildExtensionSurfaceOpenInputs({ extensionId: "lens.action-board", surfaceId: "action-board-detail", params: {} });
        const detailSurfaceId = detailInput!.surfaceId!;
        act(() => {
          probe.layout.openTab!(boardInput!);
        });
        act(() => {
          const state = probe.layout.state;
          probe.layout.restoreLayout({
            ...state,
            surfaces: {
              ...state.surfaces,
              [detailSurfaceId]: {
                id: detailSurfaceId,
                kind: "extension",
                extensionId: "lens.action-board",
                extensionSurfaceId: "action-board-detail",
                title: detailInput!.title ?? "Action",
                regionAffinity: "right",
                closePolicy: "close-leaf",
                regionClaim: "exclusive",
                companionOf: { extensionId: "lens.action-board", extensionSurfaceId: "action-board" },
                exit: { kind: "close-surface", surfaceId: detailSurfaceId },
              },
            },
            regions: {
              ...state.regions,
              right: {
                ...state.regions.right,
                mode: "closed",
                tree: null,
                activeSurfaceId: null,
                previousTree: { id: "leaf-legacy-detail", type: "leaf", surfaceId: detailSurfaceId },
                previousActiveSurfaceId: detailSurfaceId,
              },
            },
          });
        });
        expect(surfaceIdsInTree(regions().right.previousTree ?? null)).toContain(detailSurfaceId);
      }
      const main = regions().main.activeSurfaceId;
      const select = (ref: string, previous: string | null) => {
        let selected: string | null = null;
        act(() => { selected = openTaskTabReplacing(probe.layout, ref, previous); });
        expect(selected).toBeTruthy();
        expect(regions().main.activeSurfaceId).toBe(main);
        expect(regions().right.mode).toBe("open");
        expect(regions().right.activeSurfaceId).toBe(selected);
        return selected;
      };
      const first = select("T-12", null);
      const next = select("T-13", first);
      expect(surfaceIdsInTree(regions().right.tree)).not.toContain(first);
      expect(select("T-13", next)).toBe(next);
    } finally {
      await board.dispose();
    }
  });
  // still governs ordinary references and replacing an existing main ticket.
  it("opens a ticket as a tab in the top pane for references, one tab per ticket, swap in place", async () => {
    const board = registerBundledExtension(ACTION_BOARD_EXTENSION_META, registerActionBoardExtension, { source: "legacy-builtin" });
    try {
      let probe!: NavProbe;
      render(<PluginNavWrapper onProbe={(next) => { probe = next; }}><ChatRegions /></PluginNavWrapper>);
      const main = () => probe.layout.state.regions.main;
      const shown = () => probe.layout.state.surfaces[main().activeSurfaceId ?? ""]?.params?.taskRef;
      const tickets = () => Object.values(probe.layout.state.surfaces).filter((s) => s.extensionSurfaceId === "action-board-task");
      const lane = main().activeSurfaceId!;
      act(() => probe.layout.closeRegion("right"));
      act(() => openTaskTab(probe.layout, "T-12"));
      expect(shown()).toBe("T-12");
      expect(probe.layout.state.regions.right.mode).not.toBe("open");
      const first = main().activeSurfaceId!;
      // (Operator): the ticket replaces main's one thing (was: a tab
      // beside the lane). Opening it again finds the same tab.
      expect(surfaceIdsInTree(main().tree)).toEqual([first]);
      expect(probe.layout.state.surfaces[lane]).toBeUndefined();
      act(() => openTaskTab(probe.layout, "T-12"));
      expect([shown(), main().activeSurfaceId, tickets()]).toEqual(["T-12", first, [expect.objectContaining({ id: first })]]);
      let swapped: string | null = null;
      act(() => { swapped = openTaskTabReplacing(probe.layout, "T-13", first); });
      expect([shown(), main().activeSurfaceId]).toEqual(["T-13", swapped]);
      expect(tickets().map((s) => s.params?.taskRef)).toEqual(["T-13"]);
      act(() => { openTaskTabReplacing(probe.layout, "T-14", swapped); });
      expect(shown()).toBe("T-14");
      expect(tickets().map((s) => s.params?.taskRef)).toEqual(["T-14"]);
    } finally {
      await board.dispose();
    }
  });
  it("brings a ticket into the right rail from the center and from a float, and leaves the center's ticket alone", async () => {
    const board = registerBundledExtension(ACTION_BOARD_EXTENSION_META, registerActionBoardExtension, { source: "legacy-builtin" });
    try {
      let probe!: NavProbe;
      render(<PluginNavWrapper onProbe={(next) => { probe = next; }}><ChatRegions /></PluginNavWrapper>);
      const inRail = () => surfaceIdsInTree(probe.layout.state.regions.right.tree);
      act(() => probe.layout.closeRegion("right"));
      act(() => openTaskTab(probe.layout, "T-12"));
      const center = probe.layout.state.regions.main.activeSurfaceId!;
      act(() => { openTaskInRail(probe.layout, "T-13", center); });
      expect(probe.layout.state.regions.main.activeSurfaceId).toBe(center);
      expect(probe.layout.state.surfaces[center]?.params?.taskRef).toBe("T-12");
      expect(probe.layout.state.surfaces[probe.layout.state.regions.right.activeSurfaceId!]?.params?.taskRef).toBe("T-13");
      act(() => { openTaskInRail(probe.layout, "T-12"); });
      expect(inRail()).toContain(center);
      expect(surfaceIdsInTree(probe.layout.state.regions.main.tree)).not.toContain(center);
      act(() => probe.layout.floatSurface(center));
      expect(inRail()).not.toContain(center);
      act(() => { openTaskInRail(probe.layout, "T-12"); });
      expect(inRail()).toContain(center);
      expect(probe.layout.state.floating).toEqual([]);
    } finally {
      await board.dispose();
    }
  });
  it("phone ticket navigation preserves the previous chat and ticket for Back", async () => {
    const board = registerBundledExtension(ACTION_BOARD_EXTENSION_META, registerActionBoardExtension, { source: "legacy-builtin" });
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    try {
      let probe!: NavProbe;
      render(<PluginNavWrapper onProbe={(next) => { probe = next; }}><ChatRegions /></PluginNavWrapper>);
      const main = () => probe.layout.state.regions.main;
      const chat = main().activeSurfaceId!;
      act(() => probe.layout.closeRegion("right"));
      act(() => openTaskTab(probe.layout, "T-12"));
      const first = main().activeSurfaceId!;
      act(() => { openTaskTabReplacing(probe.layout, "T-13", first); });
      const second = main().activeSurfaceId!;
      expect(probe.layout.state.surfaces[second]?.params?.taskRef).toBe("T-13");
      act(() => openTaskTab(probe.layout, "T-12"));
      expect(main().activeSurfaceId).toBe(first);
      expect(surfaceIdsInTree(main().tree).sort()).toEqual([chat, first, second].sort());
      expect(probe.layout.state.regions.right.mode).not.toBe("open");
    } finally {
      delete document.documentElement.dataset.lensMobile;
      vi.unstubAllGlobals();
      await board.dispose();
    }
  });
  // Hand check "Go to source" on a ticket chip while an agent's lane fills the
  // centre only switched the left sidebar on the first try. It navigates the centre to the
  // project's dashboard, then opens the ticket with the layout the chip was given.
  // (main design; replaces "... and the ticket in the rail"): the ticket is a tab in the
  // top pane beside the dashboard's tab and the lane's.
  it("Go to source on a ticket from a lane opens the dashboard and the ticket as tabs in the top pane, first try", async () => {
    const board = registerBundledExtension(ACTION_BOARD_EXTENSION_META, registerActionBoardExtension, { source: "legacy-builtin" });
    const projects = registerBundledExtension(PROJECTS_EXTENSION_META, registerProjectsExtension, { source: "legacy-builtin" });
    try {
      let probe!: NavProbe;
      render(<PluginNavWrapper onProbe={(next) => { probe = next; }}><ChatRegions /></PluginNavWrapper>);
      screen.getByRole("textbox", { name: "main draft" }).focus();
      const lane = probe.layout.state.regions.main.activeSurfaceId;
      // The chip holds the layout from its last render.
      const chipLayout = probe.layout;
      vi.spyOn(referenceLoaders, "aliasLoader").mockImplementation((alias) => async () => ({ status: "ready", data: { kind: "task", task: { id: alias, ref: alias, egregoreProjectId: "p1" } } }) as never);
      const go = async (alias: string, layout = probe.layout) => {
        await act(async () => { await goToSource({ kind: "ticket", alias }, { layout, navigation: probe.navigation }); });
        const now = probe.layout.state;
        const mainKinds = surfaceIdsInTree(now.regions.main.tree).map((id) => now.surfaces[id]?.extensionSurfaceId ?? now.surfaces[id]?.kind);
        return {
          shown: now.surfaces[now.regions.main.activeSurfaceId ?? ""]?.params?.taskRef,
          dashboardTab: mainKinds.includes("projects-dashboard"),
          tickets: Object.values(now.surfaces).filter((s) => s.extensionSurfaceId === "action-board-task").length,
        };
      };
      // (Operator): each open replaces main's one thing (was: the
      // dashboard and the ticket as tabs beside the lane). First try still
      // shows the ticket.
      expect(await go("T-12", chipLayout)).toEqual({ shown: "T-12", dashboardTab: false, tickets: 1 });
      expect(surfaceIdsInTree(probe.layout.state.regions.main.tree)).not.toContain(lane);
      expect(probe.layout.state.regions.right.mode).not.toBe("open");
      // From the ticket itself: the next ticket replaces it.
      (document.activeElement as HTMLElement | null)?.blur();
      expect(await go("T-13")).toEqual({ shown: "T-13", dashboardTab: false, tickets: 1 });
      // From a channel in the rail.
      act(() => { probe.layout.openSurface({ kind: "chat", sessionId: "channel", regionAffinity: "right", placement: "tab" }); });
      screen.getByRole("textbox", { name: "right draft" }).focus();
      expect(await go("T-14")).toEqual({ shown: "T-14", dashboardTab: false, tickets: 1 });
    } finally {
      await projects.dispose();
      await board.dispose();
    }
  });
  it.each([true, false])("opens another registered surface only with its declared capability (granted=%s)", async (granted) => {
    let context: PluginContext;
    const raw = { ...NEXUS_LIKE, capabilities: [...NEXUS_LIKE.capabilities, ...(granted ? ["plugin:lens.target:open"] : [])] };
    const target = { ...NEXUS_LIKE, id: "lens.target" };
    const caller: LensPlugin = {
      activate(ctx) { context = ctx; return GOOD_PLUGIN.activate(ctx); },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: raw.id, raw }, { folder: target.id, raw: target }]),
      entries: { ...entriesWith(caller), [target.id]: async () => ({ default: GOOD_PLUGIN }) },
    });
    const Home = listRegisteredExtensions().find((entry) => entry.id === raw.id)!.surfaces[0]!.Render;
    render(<Home {...paneProps()} />);
    await screen.findByText("home-surface-content");
    const open = vi.fn((event: Event) => { (event as CustomEvent).detail.handled = true; });
    window.addEventListener("lens:plugin-nav-open-surface", open);
    try {
      const visit = () => context.nav.openSurface("lens.target:home", { taskRef: "T-63" });
      if (granted) {
        visit();
        expect((open.mock.calls[0]![0] as CustomEvent).detail).toMatchObject({
          extensionId: "lens.target", surfaceId: "home", params: { taskRef: "T-63" },
        });
      } else {
        expect(visit).toThrow(/plugin:lens.target:open/);
        expect(open).not.toHaveBeenCalled();
      }
    } finally {
      window.removeEventListener("lens:plugin-nav-open-surface", open);
    }
  });
  it("records same-surface param navigation so Back restores the previous lane", async () => {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    const contributes = raw.contributes as {
      surfaces: Array<Record<string, unknown>>;
    };
    contributes.surfaces = [
      contributes.surfaces[0]!,
      {
        id: "conversation",
        label: "Conversation",
        slot: "main",
        chrome: "main",
        headerInset: "under",
        restorableParams: ["mode", "target"],
      },
      contributes.surfaces[1]!,
    ];
    const navPlugin: LensPlugin = {
      activate(ctx) {
        const openSurface = ctx.nav.openSurface as (
          id: string,
          params?: Record<string, unknown>,
          placement?: { title?: string },
        ) => void;
        ctx.surfaces.bind("home", () => (
          <div>
            <button
              type="button"
              onClick={() =>
                openSurface(
                  "conversation",
                  {
                    mode: "thread",
                    target: "core-leads",
                  },
                  { title: "# core-leads" },
                )
              }
            >
              Open thread
            </button>
            <button
              type="button"
              onClick={() =>
                openSurface(
                  "conversation",
                  {
                    mode: "session",
                    target: "helper",
                  },
                  { title: "helper" },
                )
              }
            >
              Open session
            </button>
          </div>
        ));
        ctx.surfaces.bind("conversation", () => <div>conversation</div>);
        ctx.surfaces.bind("pane", () => <div />);
        ctx.rail.bind("home-section", () => <div />);
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw },
      ]),
      entries: entriesWith(navPlugin),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((s) => s.id === "home")!.Render;
    let probe: NavProbe | null = null;
    const current = () => {
      if (!probe) throw new Error("probe not mounted");
      return probe;
    };
    const activeMainSurface = () => {
      const { layout } = current();
      const id = layout.state.regions.main.activeSurfaceId;
      return id ? layout.state.surfaces[id] : undefined;
    };

    render(
      <PluginNavWrapper onProbe={(next) => { probe = next; }}>
        <Render {...paneProps()} />
      </PluginNavWrapper>,
    );
    await screen.findByText("Open thread");

    current().navigation.to({
      kind: "extension-surface",
      extensionId: "lens.testnexus",
      extensionSurfaceId: "home",
      params: {},
    });
    await waitFor(() =>
      expect(activeMainSurface()?.extensionSurfaceId).toBe("home"),
    );

    fireEvent.click(screen.getByText("Open thread"));
    await waitFor(() =>
      expect(activeMainSurface()?.params).toEqual({
        mode: "thread",
        target: "core-leads",
      }),
    );
    expect(activeMainSurface()?.title).toBe("# core-leads");

    fireEvent.click(screen.getByText("Open session"));
    await waitFor(() =>
      expect(activeMainSurface()?.params).toEqual({
        mode: "session",
        target: "helper",
      }),
    );
    expect(activeMainSurface()?.title).toBe("helper");

    expect(current().navigation.canGoBack).toBe(true);
    current().navigation.back();
    await waitFor(() =>
      expect(activeMainSurface()?.params).toEqual({
        mode: "thread",
        target: "core-leads",
      }),
    );
    expect(activeMainSurface()?.title).toBe("# core-leads");
  });

  it("routes plugin nav through the mounted renderer host boundary", async () => {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    const contributes = raw.contributes as {
      surfaces: Array<Record<string, unknown>>;
    };
    contributes.surfaces = [
      contributes.surfaces[0]!,
      {
        id: "conversation",
        label: "Conversation",
        slot: "main",
        chrome: "main",
        headerInset: "under",
        restorableParams: ["mode", "target"],
      },
      contributes.surfaces[1]!,
    ];
    const plugin: LensPlugin = {
      activate(ctx) {
        ctx.surfaces.bind("home", () => <div>home</div>);
        ctx.surfaces.bind("conversation", () => <div>conversation</div>);
        ctx.surfaces.bind("pane", () => <div />);
        ctx.rail.bind("home-section", () => <div />);
      },
    };
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw },
      ]),
      entries: entriesWith(plugin),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Render = registered.surfaces.find((s) => s.id === "home")!.Render;
    let probe: NavProbe | null = null;
    const current = () => {
      if (!probe) throw new Error("probe not mounted");
      return probe;
    };
    const activeMainSurface = () => {
      const { layout } = current();
      const id = layout.state.regions.main.activeSurfaceId;
      return id ? layout.state.surfaces[id] : undefined;
    };

    render(
      <PluginNavWrapper onProbe={(next) => { probe = next; }}>
        <Render {...paneProps()} />
      </PluginNavWrapper>,
    );
    await screen.findByText("home");

    window.dispatchEvent(
      new CustomEvent("lens:plugin-nav-open-surface", {
        detail: {
          extensionId: "lens.testnexus",
          surfaceId: "conversation",
          params: { mode: "thread", target: "core-leads" },
          placement: { title: "# core-leads" },
        },
      }),
    );

    await waitFor(() =>
      expect(activeMainSurface()?.extensionSurfaceId).toBe("conversation"),
    );
    expect(activeMainSurface()?.params).toEqual({
      mode: "thread",
      target: "core-leads",
    });
    expect(activeMainSurface()?.title).toBe("# core-leads");
  });

  it("passes chatBinding through plugin nav into lazy surface props", async () => {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    const contributes = raw.contributes as {
      surfaces: Array<Record<string, unknown>>;
    };
    contributes.surfaces = [
      contributes.surfaces[0]!,
      {
        id: "conversation",
        label: "Conversation",
        slot: "right",
        chrome: "inspector",
        restorableParams: ["mode", "target"],
      },
      contributes.surfaces[1]!,
    ];
    raw.capabilities = ["storage", "kernel:chat-plane"];

    const plugin: LensPlugin = {
      activate(ctx) {
        ctx.surfaces.bind("home", () => (
          <button
            type="button"
            onClick={() =>
              ctx.nav.openSurface(
                "conversation",
                { mode: "thread", target: "ops" },
                {
                  title: "#ops",
                  chatBinding: {
                    resolverId: "lens.testnexus.conversation",
                    target: { mode: "thread", target: "ops" },
                  },
                },
              )
            }
          >
            Open bound chat
          </button>
        ));
        ctx.surfaces.bind("conversation", ({ chatBinding }) => (
          <div data-binding={chatBinding?.resolverId ?? "missing"} />
        ));
        ctx.surfaces.bind("pane", () => <div />);
        ctx.rail.bind("home-section", () => <div />);
      },
    };

    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw },
      ]),
      entries: entriesWith(plugin),
    });
    const registered = listRegisteredExtensions().find(
      (extension) => extension.id === "lens.testnexus",
    )!;
    const Home = registered.surfaces.find((surface) => surface.id === "home")!
      .Render;
    const Conversation = registered.surfaces.find(
      (surface) => surface.id === "conversation",
    )!.Render;
    let probe: NavProbe | null = null;
    const current = () => {
      if (!probe) throw new Error("probe not mounted");
      return probe;
    };
    const activeRightSurface = () => {
      const { layout } = current();
      const id = layout.state.regions.right.activeSurfaceId;
      return id ? layout.state.surfaces[id] : undefined;
    };

    render(
      <PluginNavWrapper onProbe={(next) => { probe = next; }}>
        <Home {...paneProps()} />
      </PluginNavWrapper>,
    );

    fireEvent.click(await screen.findByText("Open bound chat"));

    await waitFor(() => {
      expect(activeRightSurface()?.chatBinding?.resolverId).toBe(
        "lens.testnexus.conversation",
      );
    });

    const right = activeRightSurface();
    expect(right?.chatBinding?.target).toEqual({
      mode: "thread",
      target: "ops",
    });

    render(
      <Conversation
        {...paneProps({
          chatBinding: right?.chatBinding,
          params: right?.params ?? {},
        })}
      />,
    );

    await waitFor(() =>
      expect(
        document.querySelector(
          '[data-binding="lens.testnexus.conversation"]',
        ),
      ).not.toBeNull(),
    );
  });
});

describe("activePluginIds (live registry, not history)", () => {
  it("drops on disable and returns on enable", async () => {
    registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testnexus", raw: NEXUS_LIKE },
      ]),
      entries: entriesWith(GOOD_PLUGIN),
    });
    type Seam = {
      disablePlugin(id: string): Promise<boolean>;
      enablePlugin(id: string): boolean;
      activePluginIds: string[];
    };
    const proof = (window as unknown as Record<string, unknown>)
      .__lensPluginProof as Seam;
    expect(proof.activePluginIds).toContain("lens.testnexus");
    await proof.disablePlugin("lens.testnexus");
    expect(proof.activePluginIds).not.toContain("lens.testnexus");
    proof.enablePlugin("lens.testnexus");
    expect(proof.activePluginIds).toContain("lens.testnexus");
  });
});

describe("fail-alone under malformed manifests (beatrice's merge blocker)", () => {
  it("an object where an array belongs fails THAT plugin, not the pass", () => {
    const malformed = {
      ...NEXUS_LIKE,
      id: "lens.testmalformed",
      contributes: { surfaces: { id: "sneaky" } },
    };
    const result = registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testmalformed", raw: malformed },
        { folder: "lens.testnexus", raw: NEXUS_LIKE },
      ]),
      entries: entriesWith(GOOD_PLUGIN),
    });
    expect(result.registered).toEqual(["lens.testnexus"]);
    expect(result.failed[0].pluginId).toBe("lens.testmalformed");
    expect(result.failed[0].error).toContain("must be an array");
  });

  it("capabilities as a string and sidecars as an object also fail alone", () => {
    const badCaps = { ...NEXUS_LIKE, id: "lens.testbadcaps", capabilities: "storage" };
    const badSidecars = {
      ...NEXUS_LIKE, id: "lens.testbadside", sidecars: { id: "d" },
    };
    const result = registerManifestPlugins({
      manifests: loadManifests(() => [
        { folder: "lens.testbadcaps", raw: badCaps },
        { folder: "lens.testbadside", raw: badSidecars },
        { folder: "lens.testnexus", raw: NEXUS_LIKE },
      ]),
      entries: entriesWith(GOOD_PLUGIN),
    });
    expect(result.registered).toEqual(["lens.testnexus"]);
    expect(result.failed.map((f) => f.pluginId).sort()).toEqual([
      "lens.testbadcaps", "lens.testbadside",
    ]);
  });
});

  it("manifest panePicker requiresContext/paneContext flow into the core contribution (generic path)", () => {
    const raw = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (raw.contributes as Record<string, unknown>).panePicker = [{
      id: "nexus-context", surfaceId: "home", title: "Nexus (context)",
      requiresContext: { subjectKinds: ["lens.plugins.nexus.thread"] },
      paneContext: { source: "active" },
    }];
    registerManifestPlugins({ manifests: loadManifests(() => [{ folder: "lens.testnexus", raw }]), entries: entriesWith(GOOD_PLUGIN) });
    const c = listPanePickerContributions().find((x) => x.id.endsWith(":nexus-context"))!;
    expect(c.requiresContext).toEqual({ subjectKinds: ["lens.plugins.nexus.thread"] });
    expect(c.open.paneContext).toEqual({ source: "active" });
  });

describe("backend-only agentTools companion manifests", () => {
  it("promotes the real Action Board manifest and coexists with the built-in Action Board extension", async () => {
    const raw = (await import("../../../plugins/lens.action-board/lens-plugin.json")).default;
    const promoted = promoteManifest("lens.action-board", raw);
    expect(promoted.error).toBeNull();
    expect(promoted.manifest?.id).toBe("lens.action-board");
    expect(promoted.manifest?.contributes.agentTools?.map((t) => t.id)).toEqual([
      "list_items",
      "get_item",
      "create_item",
      "update_item",
      // impact labels.
      "label_item",
      "close_item",
      "comment_item",
      "add_update",
      "done_check",
      "review",
      "link_item",
      "delete_item",
      // Cross-project Needs-you (e7c81a7a6).
      "request_attention",
      "resolve_attention",
    ]);

    const reg = registerBundledExtension(
      ACTION_BOARD_EXTENSION_META,
      registerActionBoardExtension,
      { source: "legacy-builtin" },
    );
    try {
      const result = registerManifestPlugins({
        manifests: loadManifests(() => [{ folder: "lens.action-board", raw }]),
        entries: {},
      });
      expect(result.failed).toEqual([]);
      expect(result.registered).toContain("lens.action-board");
      const registered = listRegisteredExtensions().filter(
        (ext) => ext.id === ACTION_BOARD_EXTENSION_META.id,
      );
      expect(registered).toHaveLength(1);
    } finally {
      await reg.dispose();
    }
  });
});

describe("project integration operator forwarding", () => {
  it("sanitizes, normalizes, and bounds operator source while preserving referential stability", async () => {
    let current: { name: string; source?: string | null } | null = {
      name: "Host\u0007 ",
      source: "  http://gateway-b:4100///  ",
    };
    const listeners = new Set<() => void>();
    const plugin: LensPlugin = {
      activate(ctx) {
        GOOD_PLUGIN.activate(ctx);
        ctx.projectIntegrations.bind("nexus", {
          Render: () => <div>ready</div>,
          open: ({ projectId }) => ({ extensionId: "lens.testnexus", surfaceId: "home", params: { projectId } }),
          operator: {
            getSnapshot: () => current,
            subscribe: (listener) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
          },
        });
      },
    };
    const manifest = structuredClone(NEXUS_LIKE) as Record<string, unknown>;
    (manifest.contributes as Record<string, unknown>).projectIntegrations = [
      {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Project threads",
        goToLabel: "Go to thread",
      },
    ];
    registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: "lens.testnexus", raw: manifest }]),
      entries: entriesWith(plugin),
    });
    const contribution = listRegisteredExtensions()
      .find((extension) => extension.id === "lens.testnexus")!
      .projectIntegrations.find((integration) => integration.id === "nexus")!;
    contribution.activation!.activate();
    await waitFor(() => expect(contribution.activation!.getSnapshot().status).toBe("ready"));

    const first = contribution.operator!.getSnapshot();
    expect(first).toEqual({ name: "Host", source: "http://gateway-b:4100" });
    expect(Object.isFrozen(first)).toBe(true);

    // Unchanged normalized values preserve referential stability
    current = { name: "Host", source: "http://gateway-b:4100" };
    expect(contribution.operator!.getSnapshot()).toBe(first);

    // Changing source updates the snapshot
    current = { name: "Host", source: "http://gateway-a:4100/" };
    const second = contribution.operator!.getSnapshot();
    expect(second).toEqual({ name: "Host", source: "http://gateway-a:4100" });
    expect(second).not.toBe(first);

    // Absent/whitespace source becomes null and overlong (>256 char) source is rejected (null), never truncated
    current = { name: "Host", source: "   " };
    expect(contribution.operator!.getSnapshot()).toEqual({ name: "Host", source: null });
    const prefix = "http://127.0.0.1:4100/";
    const url256 = `${prefix}${"x".repeat(256 - prefix.length)}`;
    expect(url256.length).toBe(256);
    current = { name: "Host", source: url256 };
    expect(contribution.operator!.getSnapshot()).toEqual({ name: "Host", source: url256 });
    const url260 = `${url256}yyyy`;
    expect(url260.length).toBe(260);
    current = { name: "Host", source: url260 };
    expect(contribution.operator!.getSnapshot()).toEqual({ name: "Host", source: null });
  });
});
