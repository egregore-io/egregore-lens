// @vitest-environment jsdom
// opening an agent session IN THE RAIL keeps that CHAT in the rail;
// the Session Brief opens only when asked for (Details / the peek's or rail's
// brief action). Opening in main leaves the right rail alone.
//
// Mounted with the REAL lens.nexus manifest and activation, the REAL host
// adapter (PluginNavBridge, layout store, navigation), the tiled layout and
// the app header (its rail tab strip and ⓘ), the Nexus rail and the project
// Fleet bento. Only the native backend transport is faked (same fake as
// projectFleetSideChat.manifest.test.tsx).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentType, ReactNode } from "react";
import type { RegisteredExtension } from "@/ports";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import { createTestRuntime, installLensRuntime, LensRuntimeProvider } from "@/runtime";
import { invokeBackend } from "@/runtime/transports/nativeBackend";
import {
  listRegisteredExtensions,
  registerBundledExtension,
  unregisterExtension,
} from "@/stores/extensions/extensionHost";
import "@/stores/extensions/extensionPaneContributions";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { deserializeLayout, serializeLayout } from "@/stores/workbench/layout/persistence";
import { NavigationProvider, useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { leafTabIds, mainPaneLeaf, surfaceIdsInTree } from "@/ui/workbench/protocol";
import { TiledLayout } from "@/ui/workbench/layout/TiledLayout";
import { buildSurfaceContractFromInstance } from "@/ui/workbench/contracts";
import { renderSurfaceViaPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import { ProjectIntegrationBento } from "@/ui/extensions/projects-dashboard/ProjectIntegrationBento";
import {
  useProjectLinkedFleet,
  type ProjectLinkedFleet,
} from "@/ui/extensions/projects-dashboard/useProjectLinkedFleet";
import { loadManifests } from "@/plugin/loadManifests";
import {
  __resetPluginActivations,
  PluginNavBridge,
  registerManifestPlugins,
} from "@/plugin/registerManifestPlugins";
import type { LensPlugin } from "@/plugin/plugin";
import manifest from "../lens-plugin.json";
import nexus from "./index";
import { AppHeader } from "@/ui/workbench/chrome/AppHeader";
import { ReferenceScope, ReferenceText } from "@/ui/features/references/ReferenceLink";

const A = "http://127.0.0.1:4100";
const fake = vi.hoisted(() => ({
  members: [] as Record<string, unknown>[],
}));

vi.mock("@/runtime/transports/nativeBackend", async (importActual) => ({
  ...(await importActual<typeof import("@/runtime/transports/nativeBackend")>()),
  hasBackendBridge: () => false,
  invokeBackend: vi.fn(async (wire: string) => {
    if (wire === "plugins.interop_bootstrap") {
      return {
        ok: true,
        value: { managementLease: "m", plugins: { "lens.nexus": { callerLease: "c", ownerLease: "o" } } },
      };
    }
    if (wire.startsWith("plugins.interop_")) return { ok: true, value: null };
    if (wire === "nexus.status") {
      return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: A, recordingMode: "gateway" };
    }
    if (wire === "nexus.members") return { members: fake.members };
    if (wire === "nexus.threads") return { threads: [{ name: "ops", members: ["sender"], lastAt: 1 }] };
    return {};
  }),
}));

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const PROJECT = "p1";
const LINK: ProjectRuntimeLink = {
  id: "link-sender",
  project_id: PROJECT,
  kind: "nexus-agent",
  source: A,
  target_id: "a_sender",
  role: "related",
  created_at: 1,
  updated_at: 1,
  metadata: { label: "sender" },
  provider_id: "lens.nexus",
  integration_id: "nexus",
};
// A linked thread rides along: it is not a Fleet kind, so the Fleet ignores
// it, and it opens through the integration's own open seat (the panel row).
const THREAD_LINK: ProjectRuntimeLink = {
  ...LINK,
  id: "link-ops",
  kind: "nexus-thread",
  target_id: "ops",
  metadata: { label: "ops" },
};
const LINKS = [LINK, THREAD_LINK];

const getProject = vi.fn<ReturnType<typeof createTestRuntime>["projects"]["get"]>();
const listProjects = vi.fn<ReturnType<typeof createTestRuntime>["projects"]["list"]>(async () => ({ projects: [] }));
const runtime = createTestRuntime({
  projects: { ...createTestRuntime().projects, get: getProject, list: listProjects },
  plugins: { invokeInterop: (verb, args) => invokeBackend(verb, args) },
});
const dashboards: RegisteredExtension[] = [];
const Icon: ComponentType<{ className?: string }> = ({ className }) => <svg className={className} />;

type Probe = {
  layout: ReturnType<typeof useLayoutPort>;
  navigation: ReturnType<typeof useNavigation>;
  fleet: ProjectLinkedFleet;
};

function Shell({ children, links, onProbe }: { children?: ReactNode; links: ProjectRuntimeLink[]; onProbe: (probe: Probe) => void }) {
  function ProbeReader() {
    onProbe({
      layout: useLayoutPort(),
      navigation: useNavigation(),
      fleet: useProjectLinkedFleet({ projectId: PROJECT, links }),
    });
    return null;
  }
  return (
    <WorkbenchEngineProvider>
      <WindowStoreProvider>
        <SessionStoreProvider>
          <LayoutStoreProvider ephemeral>
            <SettingsProvider>
              <NavigationProvider>
                <PluginNavBridge />
                <ProbeReader />
                {children}
              </NavigationProvider>
            </SettingsProvider>
          </LayoutStoreProvider>
        </SessionStoreProvider>
      </WindowStoreProvider>
    </WorkbenchEngineProvider>
  );
}

function nexusIntegration() {
  return listRegisteredExtensions()
    .find((extension) => extension.id === "lens.nexus")!
    .projectIntegrations.find((candidate) => candidate.id === "nexus")!;
}

async function registerAndActivateNexus() {
  const result = registerManifestPlugins({
    manifests: loadManifests(() => [{ folder: "lens.nexus", raw: structuredClone(manifest) }]),
    entries: { "lens.nexus": async () => ({ default: nexus as unknown as LensPlugin }) },
  });
  expect(result.failed).toEqual([]);
  nexusIntegration().activation!.activate();
  await waitFor(() =>
    expect(nexusIntegration().activation!.getSnapshot()).toEqual({ status: "ready" }),
  );
}

function registerDashboard() {
  dashboards.push(
    registerBundledExtension(
      { id: "lens.projects-test", name: "Projects", description: "d", status: "installed", Icon },
      (host) => {
        host.surfaces.register({ id: "projects-dashboard", label: "Projects", description: "d", preferredChrome: "main", preferredSlot: "main", headerInset: "offset", restorableParams: ["projectId"], Render: () => <div>dashboard</div> });
      },
      { source: "manifest" },
    ),
  );
}

async function mountOnDashboard(children?: ReactNode, links = LINKS) {
  let probe: Probe | null = null;
  const spies = { to: vi.fn(), record: vi.fn() };
  const wrapped = new WeakSet<object>();
  render(
    <Shell links={links}
      onProbe={(next) => {
        probe = next;
        if (wrapped.has(next.navigation)) return;
        wrapped.add(next.navigation);
        const to = next.navigation.to.bind(next.navigation);
        const record = next.navigation.record.bind(next.navigation);
        Object.assign(next.navigation, {
          to: (ref: Parameters<typeof to>[0]) => {
            spies.to(ref);
            to(ref);
          },
          record: (ref: Parameters<typeof record>[0]) => {
            spies.record(ref);
            record(ref);
          },
        });
      }}
    >
      {children}
    </Shell>,
  );
  await waitFor(() => expect(probe).not.toBeNull());
  const current = () => probe!;
  // Another project dashboard first, then this one: history ends [.., p0, p1].
  for (const projectId of ["p0", PROJECT]) {
    act(() => {
      current().navigation.to({
        kind: "extension-surface",
        extensionId: "lens.projects-test",
        extensionSurfaceId: "projects-dashboard",
        params: { projectId },
      });
    });
  }
  const dashboardId = current().layout.state.regions.main.activeSurfaceId!;
  expect(current().layout.state.surfaces[dashboardId]).toMatchObject({
    extensionSurfaceId: "projects-dashboard",
    params: { projectId: PROJECT },
  });
  expect(current().navigation.canGoBack).toBe(true);
  spies.to.mockClear();
  spies.record.mockClear();
  return { current, spies, dashboardId };
}

beforeEach(async () => {
  __resetPluginActivations();
  await unregisterExtension("lens.nexus");
  // Activation and its interop leases precede mounting the workbench probe.
  // Keep both on the same installed runtime visit.
  installLensRuntime(runtime);
  fake.members = [
    { name: "sender", agentId: "a_sender", sessionId: "s_1", identity: "identity-sender", agent: "claude", presence: "online" },
  ];
});
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await unregisterExtension("lens.nexus");
  while (dashboards.length > 0) await dashboards.pop()?.dispose();
});


function MountedLayout() {
  const layout = useLayoutPort();
  return (
    <TiledLayout
      port={layout}
      renderSurface={(surface, ctx) => {
        const active = layout.state.activeSurfaceId === surface.id;
        return renderSurfaceViaPane(
          surface,
          active,
          buildSurfaceContractFromInstance({
            surface,
            active,
            regionId: ctx.regionId,
            frame: ctx.frame,
            layoutActions: layout,
          }),
        );
      }}
    />
  );
}

const AGENT_A_SESSION = { mode: "session", target: "sender", agentId: "a_sender", sessionId: "s_1", gatewayUrl: A };

async function mountWorkbench() {
  await registerAndActivateNexus();
  registerDashboard();
  const integration = nexusIntegration();
  const nexusExt = listRegisteredExtensions().find((ext) => ext.id === "lens.nexus")!;
  const RailSection = nexusExt.rail[0]!.Render as ComponentType;
  const mounted = await mountOnDashboard(
    <LensRuntimeProvider runtime={runtime}>
      <div data-testid="nexus-rail-host">
        <RailSection />
      </div>
      <div data-testid="fleet-host">
        <ProjectIntegrationBento
          state={{ status: "ready", pluginId: "lens.nexus", version: "1", contract: integration }}
          expanded={false}
          projectId={PROJECT}
          runtimeLinks={LINKS}
          selectedId={null}
          selection="runtime-link"
          onSelect={() => undefined}
          onNavigate={() => undefined}
        />
      </div>
      <div data-testid="peek-host">
        <ReferenceScope value={{ gateway: A }}>
          <ReferenceText text="ping @sender" />
        </ReferenceScope>
      </div>
      <MountedLayout />
      <AppHeader />
    </LensRuntimeProvider>,
  );
  await waitFor(() =>
    expect(mounted.current().fleet.members.find((member) => member.label === "sender")).toMatchObject({ openable: true }),
  );
  return mounted;
}

function surfacesOf(current: () => Probe, extensionSurfaceId: string) {
  const state = current().layout.state;
  return Object.values(state.surfaces).filter(
    (surface) => surface.extensionId === "lens.nexus" && surface.extensionSurfaceId === extensionSurfaceId,
  );
}

function rightRegionEl(): HTMLElement {
  const el = document.querySelector<HTMLElement>('[data-region="right"]');
  if (!el) throw new Error("no right region");
  return el;
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
}

/** The rail's active tab is Developer's chat, it renders the chat, and no Brief shows. */
function expectRailShowsAgentAChat(current: () => Probe) {
  const state = current().layout.state;
  const railActive = state.regions.right.activeSurfaceId;
  expect(state.regions.right.mode).toBe("open");
  expect(railActive).toBeTruthy();
  expect(state.surfaces[railActive!]).toMatchObject({
    extensionSurfaceId: "nexus-conversation",
    params: AGENT_A_SESSION,
  });
  const rail = rightRegionEl();
  const activePanel = rail.querySelector<HTMLElement>('[data-warm-panel="active"]') ?? rail;
  expect(within(activePanel).getByTestId("nexus-conversation")).toBeTruthy();
  expect(within(activePanel).queryByTestId("nexus-agent-brief")).toBeNull();
  expect(within(activePanel).queryByTestId("nexus-agent-brief-surface")).toBeNull();
  // keeps recently visited background tabs warm in the leaf, so a paired
  // Brief behind the active chat may remain mounted only inside a hidden, inert panel.
  for (const hiddenBrief of rail.querySelectorAll<HTMLElement>(
    '[data-testid="nexus-agent-brief"], [data-testid="nexus-agent-brief-surface"]',
  )) {
    const panel = hiddenBrief.closest<HTMLElement>("[data-warm-panel]");
    expect(panel?.dataset.warmPanel).toBe("warm");
    expect(panel?.hidden).toBe(true);
    expect(panel?.getAttribute("aria-hidden")).toBe("true");
    expect(panel?.inert).toBe(true);
  }
  // The chat is no longer also in main.
  expect(surfaceIdsInTree(state.regions.main.tree)).not.toContain(railActive);
}

function railRow() {
  return within(screen.getByTestId("nexus-rail-host")).getByRole("button", { name: /^sender/i });
}

function fleetRow() {
  return within(screen.getByTestId("fleet-host")).getByRole("button", { name: /^sender,/i });
}

async function openFromMenu(row: HTMLElement, item: string) {
  fireEvent.contextMenu(row, { clientX: 10, clientY: 10 });
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
  await settle();
}

async function openInMainFromRail(current: () => Probe) {
  fireEvent.click(railRow());
  await waitFor(() => expect(surfacesOf(current, "nexus-conversation")).toHaveLength(1));
  await settle();
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});

describe("agent row Float through the installed manifest", () => {
  it("floats a Fleet session and focuses the same window from the agent rail", async () => {
    const { current } = await mountWorkbench();
    await openFromMenu(fleetRow(), "Float");
    const [first] = current().layout.state.floating;
    expect(first).toBeTruthy();
    expect(current().layout.state.surfaces[first!.ref.surfaceId]).toMatchObject({
      extensionSurfaceId: "nexus-conversation", params: AGENT_A_SESSION,
    });
    await openFromMenu(railRow(), "Float");
    expect(current().layout.state.floating.map(f => f.id)).toEqual([first!.id]);
    expect(surfacesOf(current, "nexus-conversation")).toHaveLength(1);
    expect(surfacesOf(current, "nexus-agent-brief")).toHaveLength(0);
  });
});

describe("opening an agent session in the rail keeps its chat there", () => {
  it("rail row menu, nothing open yet: the rail's active tab is the chat and no Brief opens", async () => {
    const { current } = await mountWorkbench();
    await openFromMenu(railRow(), "Open agent session in rail");
    expectRailShowsAgentAChat(current);
    expect(surfacesOf(current, "nexus-agent-brief")).toHaveLength(0);
  });

  it("rail row menu after opening in main: the chat moves into the rail and the paired Brief stays behind it", async () => {
    const { current } = await mountWorkbench();
    await openInMainFromRail(current);
    await openFromMenu(railRow(), "Details");
    await openFromMenu(railRow(), "Open agent session in rail");
    expectRailShowsAgentAChat(current);
    // No second Brief; the existing one did not come forward.
    expect(surfacesOf(current, "nexus-agent-brief")).toHaveLength(1);
    expect(current().layout.state.regions.right.activeSurfaceId).not.toBe(
      surfacesOf(current, "nexus-agent-brief")[0]!.id,
    );
  });

  it("project Fleet row menu, fresh and after opening in main: the rail's active tab is the chat", async () => {
    const { current } = await mountWorkbench();
    await openFromMenu(fleetRow(), "Open agent session in rail");
    expectRailShowsAgentAChat(current);
    expect(surfacesOf(current, "nexus-agent-brief")).toHaveLength(0);

    // Back to main (no Brief), then rail again from the Fleet row.
    await openFromMenu(fleetRow(), "Open agent session in main");
    expect(surfacesOf(current, "nexus-agent-brief")).toHaveLength(0);
    await openFromMenu(fleetRow(), "Open agent session in rail");
    expectRailShowsAgentAChat(current);
    expect(surfacesOf(current, "nexus-agent-brief")).toHaveLength(0);
    expect(surfacesOf(current, "nexus-conversation")).toHaveLength(1);
  });

  it("the agent peek's 'Open in right rail' moves a chat open in main into the rail instead of leaving the Brief showing", async () => {
    const { current } = await mountWorkbench();
    await openInMainFromRail(current);
    await openFromMenu(railRow(), "Details");
    const briefId = surfacesOf(current, "nexus-agent-brief")[0]!.id;
    expect(current().layout.state.regions.right.activeSurfaceId).toBe(briefId);

    const chip = within(screen.getByTestId("peek-host")).getByRole("button", { name: /@sender/ });
    fireEvent.pointerEnter(chip, { pointerType: "mouse" });
    fireEvent.pointerMove(chip, { pointerType: "mouse" });
    const dialog = await screen.findByRole("dialog", {}, { timeout: 2000 });
    fireEvent.click(await within(dialog).findByRole("button", { name: "Open in right rail" }));
    await settle();

    expectRailShowsAgentAChat(current);
    expect(surfacesOf(current, "nexus-conversation")).toHaveLength(1);
  });

  it("opening in main leaves a closed right rail closed", async () => {
    const { current } = await mountWorkbench();
    await openInMainFromRail(current);
    const state = current().layout.state;
    expect(state.surfaces[state.regions.main.activeSurfaceId!]).toMatchObject({
      extensionSurfaceId: "nexus-conversation",
      params: AGENT_A_SESSION,
    });
    expect(state.regions.right.mode).toBe("closed");
    expect(surfacesOf(current, "nexus-agent-brief")).toHaveLength(0);
  });

  it("the side toggle restores the last regular tab after closing and restarting, even behind a Brief", async () => {
    const { current } = await mountWorkbench();
    await openInMainFromRail(current);
    const layout = () => current().layout;
    let first = "", second = "";
    act(() => {
      first = layout().openSurface({ kind: "logs", title: "Logs", regionAffinity: "right", placement: "tab" });
      second = layout().openSurface({ kind: "events", title: "Events", regionAffinity: "right", placement: "tab" });
      layout().focusSurface(first);
    });
    for (const selected of [first, second]) {
      if (selected === second) {
        act(() => layout().focusSurface(second));
        await openFromMenu(railRow(), "Details");
        expect(surfacesOf(current, "nexus-agent-brief")).toHaveLength(1);
      }
      fireEvent.click(screen.getByTitle("Hide side panel"));
      expect(layout().state.regions.right.mode).toBe("closed");
      const saved = serializeLayout(layout().state);
      act(() => layout().restoreLayout(deserializeLayout(saved)!));
      fireEvent.click(screen.getByTitle("Show side panel"));
      expect(layout().state.regions.right.activeSurfaceId).toBe(selected);
      expect(surfaceIdsInTree(layout().state.regions.right.tree)).toEqual(expect.arrayContaining([first, second]));
      expect(surfacesOf(current, "nexus-agent-brief")).toHaveLength(selected === first ? 0 : 1);
    }
  });

  it("an empty side toggle opens the current Brief, even after changing agents while closed", async () => {
    fake.members.push({ name: "implementer", agentId: "a_implementer", sessionId: "s_2", identity: "identity-implementer", agent: "claude", presence: "online" });
    const { current } = await mountWorkbench();
    await openInMainFromRail(current);
    fireEvent.click(screen.getByTitle("Show side panel"));
    await waitFor(() => expect(surfacesOf(current, "nexus-agent-brief")[0]?.params?.agentId).toBe("a_sender"));
    fireEvent.click(screen.getByTitle("Hide side panel"));
    fireEvent.click(within(screen.getByTestId("nexus-rail-host")).getByRole("button", { name: /^implementer/i }));
    await settle();
    expect(current().layout.state.regions.right.mode).toBe("closed");
    fireEvent.click(screen.getByTitle("Show side panel"));
    await waitFor(() => expect(surfacesOf(current, "nexus-agent-brief")[0]?.params?.agentId).toBe("a_implementer"));
    expect(surfacesOf(current, "nexus-agent-brief")).toHaveLength(1);
  });

  it("a visible Brief follows the main agent while a side chat keeps its place", async () => {
    fake.members.push({ name: "implementer", agentId: "a_implementer", sessionId: "s_2", identity: "identity-implementer", agent: "claude", presence: "online" });
    fake.members.push({ name: "third", agentId: "a_third", sessionId: "s_3", identity: "identity-third", agent: "claude", presence: "online" });
    const { current } = await mountWorkbench();
    await openInMainFromRail(current);
    await openFromMenu(railRow(), "Details");
    const brief = current().layout.state.regions.right.activeSurfaceId!;
    const other = within(screen.getByTestId("nexus-rail-host")).getByRole("button", { name: /^implementer/i });
    fireEvent.click(other);
    await waitFor(() => expect(current().layout.state.surfaces[brief]?.params).toMatchObject({
      target: "implementer", agentId: "a_implementer", sessionId: "s_2", gatewayUrl: A,
    }));
    expect(current().layout.state.regions.right.activeSurfaceId).toBe(brief);
    await openFromMenu(railRow(), "Open agent session in rail");
    const sideChat = current().layout.state.regions.right.activeSurfaceId;
    const third = within(screen.getByTestId("nexus-rail-host")).getByRole("button", { name: /^third/i });
    await openFromMenu(third, "Open agent session in main");
    expect(current().layout.state.regions.right.activeSurfaceId).toBe(sideChat);
    expectRailShowsAgentAChat(current);
    fireEvent.click(screen.getByRole("tab", { name: "Session" }));
    await waitFor(() => expect(current().layout.state.surfaces[brief]?.params?.agentId).toBe("a_third"));
  });

  it("the explicit Details action still opens the Brief over the rail chat", async () => {
    const { current } = await mountWorkbench();
    await openFromMenu(railRow(), "Open agent session in rail");
    expectRailShowsAgentAChat(current);

    await openFromMenu(railRow(), "Details");
    await waitFor(() => expect(surfacesOf(current, "nexus-agent-brief")).toHaveLength(1));
    const briefId = surfacesOf(current, "nexus-agent-brief")[0]!.id;
    expect(current().layout.state.regions.right.activeSurfaceId).toBe(briefId);
    expect(current().layout.state.surfaces[briefId]?.params).toMatchObject({
      target: "sender",
      agentId: "a_sender",
      sessionId: "s_1",
      gatewayUrl: A,
    });
    await waitFor(() => expect(within(rightRegionEl()).getByTestId("nexus-agent-brief")).toBeTruthy());
    // The chat stays open in the rail behind it.
    expect(surfacesOf(current, "nexus-conversation")).toHaveLength(1);
  });
});

// (Operator, item 4): an ordinary open replaces main's one thing; the
// explicit way to tab something in is the right-click "Open as tab in main".
describe("Open as tab in main", () => {
  function mainPaneTabs(current: () => Probe): string[] {
    const leaf = mainPaneLeaf(current().layout.state);
    return leaf ? leafTabIds(leaf) : [];
  }
  function mainStrip(): HTMLElement | null {
    return document.querySelector<HTMLElement>('[data-region="main"] [data-pane-tabs]');
  }

  it("on agent B with agent A in main: main holds A and B and shows its strip", async () => {
    fake.members.push({ name: "implementer", agentId: "a_implementer", sessionId: "s_2", identity: "identity-implementer", agent: "claude", presence: "online" });
    const { current } = await mountWorkbench();
    await openInMainFromRail(current);
    const agentASurface = current().layout.state.regions.main.activeSurfaceId!;
    expect(mainPaneTabs(current)).toEqual([agentASurface]);
    expect(mainStrip()).toBeNull();

    const agentBRow = within(screen.getByTestId("nexus-rail-host")).getByRole("button", { name: /^implementer/i });
    await openFromMenu(agentBRow, "Open as tab in main");

    const state = current().layout.state;
    const agentBSurface = state.regions.main.activeSurfaceId!;
    expect(state.surfaces[agentBSurface]).toMatchObject({ extensionSurfaceId: "nexus-conversation", params: expect.objectContaining({ target: "implementer" }) });
    expect(mainPaneTabs(current)).toEqual([agentASurface, agentBSurface]);
    expect(state.surfaces[agentBSurface]?.tabbedIn).toBe(true);
    expect(mainStrip()).not.toBeNull();
  });

  it("an ordinary open of agent B still replaces A in main, with no strip", async () => {
    fake.members.push({ name: "implementer", agentId: "a_implementer", sessionId: "s_2", identity: "identity-implementer", agent: "claude", presence: "online" });
    const { current } = await mountWorkbench();
    await openInMainFromRail(current);
    const agentBRow = within(screen.getByTestId("nexus-rail-host")).getByRole("button", { name: /^implementer/i });
    await openFromMenu(agentBRow, "Open agent session in main");
    const agentBSurface = current().layout.state.regions.main.activeSurfaceId!;
    expect(mainPaneTabs(current)).toEqual([agentBSurface]);
    expect(mainStrip()).toBeNull();
  });
});

// (Operator): "Move to center" replaces main's one thing like any
// ordinary open; the replaced chat keeps its draft. "Open as tab in main" is
// the way to put it beside.
describe("Move to center replaces; Open as tab in main tabs in", () => {
  function mainPaneTabs(current: () => Probe): string[] {
    const leaf = mainPaneLeaf(current().layout.state);
    return leaf ? leafTabIds(leaf) : [];
  }
  function mainStrip(): HTMLElement | null {
    return document.querySelector<HTMLElement>('[data-region="main"] [data-pane-tabs]');
  }
  function mainComposer(): HTMLTextAreaElement {
    const main = document.querySelector<HTMLElement>('[data-region="main"]')!;
    return within(main).getByRole("textbox") as HTMLTextAreaElement;
  }
  function agentBRow() {
    return within(screen.getByTestId("nexus-rail-host")).getByRole("button", { name: /^implementer/i });
  }
  function addAgentB() {
    fake.members.push({ name: "implementer", agentId: "a_implementer", sessionId: "s_2", identity: "identity-implementer", agent: "claude", presence: "online" });
  }
  async function agentAInMainAgentBInRail(current: () => Probe) {
    await openInMainFromRail(current);
    const agentASurface = current().layout.state.regions.main.activeSurfaceId!;
    await waitFor(() => expect(mainComposer()).toBeTruthy());
    fireEvent.change(mainComposer(), { target: { value: "draft for sender" } });
    await openFromMenu(agentBRow(), "Open agent session in rail");
    const agentBSurface = current().layout.state.regions.right.activeSurfaceId!;
    expect(current().layout.state.surfaces[agentBSurface]?.params).toMatchObject({ target: "implementer" });
    return { agentASurface, agentBSurface };
  }

  it("Move to center on B in the rail, with A in main: main = [B], no strip, and A keeps its draft", async () => {
    addAgentB();
    const { current } = await mountWorkbench();
    const { agentASurface, agentBSurface } = await agentAInMainAgentBInRail(current);

    await act(async () => {
      current().layout.moveSurface(agentBSurface, "main");
    });
    await settle();
    expect(mainPaneTabs(current)).toEqual([agentBSurface]);
    expect(current().layout.state.surfaces[agentASurface]).toBeUndefined();
    expect(mainStrip()).toBeNull();

    // Reopening A replaces again and brings its draft back.
    await openInMainFromRail(current);
    await waitFor(() => expect(mainComposer().value).toBe("draft for sender"));
    expect(mainPaneTabs(current)).toHaveLength(1);
    expect(mainStrip()).toBeNull();
  });

  it("Open as tab in main on B in the rail, with A in main: main = [A, B] and the strip shows", async () => {
    addAgentB();
    const { current } = await mountWorkbench();
    const { agentASurface, agentBSurface } = await agentAInMainAgentBInRail(current);

    await openFromMenu(agentBRow(), "Open as tab in main");
    expect(mainPaneTabs(current)).toEqual([agentASurface, agentBSurface]);
    expect(current().layout.state.surfaces[agentBSurface]?.tabbedIn).toBe(true);
    expect(mainStrip()).not.toBeNull();
  });
});
