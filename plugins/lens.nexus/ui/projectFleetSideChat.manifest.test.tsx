// @vitest-environment jsdom
// A Fleet pick with the REAL lens.nexus provider through the REAL host
// adapter: the real manifest and entry registered by the manifest plane, the
// real plugin activation (its project integration binding and its
// conversation resolver), the host's Fleet hook (`useProjectLinkedFleet`),
// the kernel adapter's side-open admission and the `PluginNavBridge` opener,
// over the real layout store and navigation. Only the native backend
// transport is faked (same fake as conversationHeader.manifest.test.tsx).
//
// Picking a linked agent opens that exact agent session (Gateway + agent +
// session) as its own RIGHT-panel tab the first time and refocuses that same
// tab the second time. The project dashboard stays in the main area, and the
// pick never reaches navigation, so history does not grow. A linked thread
// opened through the same seat (the panel row) behaves the same way.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentType, ReactNode } from "react";
import type { RegisteredExtension } from "@/ports";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import {
  listRegisteredExtensions,
  registerBundledExtension,
  unregisterExtension,
} from "@/stores/extensions/extensionHost";
import "@/stores/extensions/extensionPaneContributions";
import { LayoutMaxProvider, LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { NavigationProvider, useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { surfaceIdsInTree } from "@/ui/workbench/protocol";
import { ProjectIntegrationBento } from "@/ui/extensions/projects-dashboard/ProjectIntegrationBento";
import { openScopedReference, referenceFor, resolveScopedReference } from "@/ui/features/references/references";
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

const A = "http://127.0.0.1:7777";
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
    if (wire === "nexus.threads") return { threads: [{ name: "ops", members: ["ada"], lastAt: 1 }] };
    return {};
  }),
}));

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const PROJECT = "p1";
const LINK: ProjectRuntimeLink = {
  id: "link-ada",
  project_id: PROJECT,
  kind: "nexus-agent",
  source: A,
  target_id: "a_ada",
  role: "related",
  created_at: 1,
  updated_at: 1,
  metadata: { label: "ada" },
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

const runtime = createTestRuntime();
const dashboards: RegisteredExtension[] = [];
const Icon: ComponentType<{ className?: string }> = ({ className }) => <svg className={className} />;

type Probe = {
  layout: ReturnType<typeof useLayoutPort>;
  navigation: ReturnType<typeof useNavigation>;
  fleet: ProjectLinkedFleet;
};

function Shell({ children, onProbe }: { children?: ReactNode; onProbe: (probe: Probe) => void }) {
  function ProbeReader() {
    onProbe({
      layout: useLayoutPort(),
      navigation: useNavigation(),
      fleet: useProjectLinkedFleet({ projectId: PROJECT, links: LINKS }),
    });
    return null;
  }
  return (
    <LensRuntimeProvider runtime={runtime}>
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <SessionStoreProvider>
            <LayoutStoreProvider ephemeral>
              <LayoutMaxProvider>
                <SettingsProvider>
                  <NavigationProvider>
                    <PluginNavBridge />
                    <ProbeReader />
                    {children}
                  </NavigationProvider>
                </SettingsProvider>
              </LayoutMaxProvider>
            </LayoutStoreProvider>
          </SessionStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>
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

async function mountOnDashboard(children?: ReactNode) {
  let probe: Probe | null = null;
  const spies = { to: vi.fn(), record: vi.fn() };
  const wrapped = new WeakSet<object>();
  render(
    <Shell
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

function pickAda(current: () => Probe) {
  const member = current().fleet.members.find((candidate) => candidate.label === "ada");
  if (!member) throw new Error("no Fleet member ada");
  act(() => current().fleet.open(member));
}

function rightSideChats(current: () => Probe) {
  const state = current().layout.state;
  return surfaceIdsInTree(state.regions.right.tree).filter(
    (id) => state.surfaces[id]?.extensionSurfaceId === "nexus-side-chat",
  );
}

beforeEach(async () => {
  __resetPluginActivations();
  await unregisterExtension("lens.nexus");
  fake.members = [
    { name: "ada", agentId: "a_ada", sessionId: "s_1", identity: "identity-ada", agent: "claude", presence: "online" },
  ];
});
afterEach(async () => {
  cleanup();
  await unregisterExtension("lens.nexus");
  while (dashboards.length > 0) await dashboards.pop()?.dispose();
});

describe("Fleet pick with the real Nexus provider and the real host adapter", () => {
  it("an agent chip opens the Fleet's exact chat tab and refocuses it from either entry point", async () => {
    await registerAndActivateNexus();
    registerDashboard();
    const { current, spies, dashboardId } = await mountOnDashboard();
    const scope = { gateway: A, projectId: PROJECT };
    const ref = referenceFor("@ada")!;
    await waitFor(() => expect(resolveScopedReference(ref, scope)).not.toBeNull());
    const entry = resolveScopedReference(ref, scope)!;
    const clickChip = () => act(() => { expect(openScopedReference(ref, entry, scope)).toBe(true); });
    clickChip();
    expect(rightSideChats(current)).toHaveLength(1);
    const [tab] = rightSideChats(current);
    expect(current().layout.state.surfaces[tab!]?.chatBinding?.target).toEqual({
      mode: "session", gatewayUrl: A, agentId: "a_ada", sessionId: "s_1",
    });
    for (const open of [() => pickAda(current), clickChip]) {
      act(() => current().layout.focusSurface(dashboardId));
      open();
      expect(rightSideChats(current)).toEqual([tab]);
      expect(current().layout.state.activeSurfaceId).toBe(tab);
      expect(current().layout.state.regions.main.activeSurfaceId).toBe(dashboardId);
    }
    expect(spies.record).not.toHaveBeenCalled();
    expect(spies.to).not.toHaveBeenCalled();
  });

  it("opens the exact agent session as a right-panel tab, then refocuses it; the dashboard stays and history does not grow", async () => {
    await registerAndActivateNexus();
    registerDashboard();
    const { current, spies, dashboardId } = await mountOnDashboard();
    // The provider's roster (its store, refreshed by the Fleet) resolves the link.
    await waitFor(() =>
      expect(current().fleet.members.find((member) => member.label === "ada")).toMatchObject({ openable: true }),
    );

    // First pick: opened as its own right-panel tab.
    pickAda(current);
    await waitFor(() => expect(rightSideChats(current)).toHaveLength(1));
    const [sideId] = rightSideChats(current);
    let state = current().layout.state;
    expect(state.surfaces[sideId!]).toMatchObject({
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-side-chat",
      params: { mode: "session", target: "ada", agentId: "a_ada", sessionId: "s_1", gatewayUrl: A, projectId: PROJECT },
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: { mode: "session", gatewayUrl: A, agentId: "a_ada", sessionId: "s_1" },
      },
    });
    expect(state.regions.right.mode).toBe("open");
    expect(state.regions.right.activeSurfaceId).toBe(sideId);
    expect(state.regions.main.activeSurfaceId).toBe(dashboardId);

    // The user goes back to the dashboard; a second pick refocuses the same tab.
    act(() => current().layout.focusSurface(dashboardId));
    expect(current().layout.state.activeSurfaceId).toBe(dashboardId);
    pickAda(current);
    await waitFor(() => expect(current().layout.state.activeSurfaceId).toBe(sideId));
    state = current().layout.state;
    expect(rightSideChats(current)).toEqual([sideId]);
    expect(state.regions.right.activeSurfaceId).toBe(sideId);
    expect(state.regions.main.activeSurfaceId).toBe(dashboardId);
    expect(state.surfaces[dashboardId]?.params).toEqual({ projectId: PROJECT });

    // Neither pick reached navigation, so the history head is still this
    // dashboard: one Back returns to the previous view (the p0 dashboard).
    expect(spies.to).not.toHaveBeenCalled();
    expect(spies.record).not.toHaveBeenCalled();
    expect(current().navigation.canGoForward).toBe(false);
    act(() => current().navigation.back());
    const afterBack = current().layout.state;
    expect(afterBack.surfaces[afterBack.regions.main.activeSurfaceId!]).toMatchObject({
      extensionSurfaceId: "projects-dashboard",
      params: { projectId: "p0" },
    });
  });

  it("opens a linked thread from its row as its own right-panel tab, then refocuses it", async () => {
    await registerAndActivateNexus();
    registerDashboard();
    const integration = nexusIntegration();
    const open = vi.fn(integration.open);
    const { current, spies, dashboardId } = await mountOnDashboard(
      <ProjectIntegrationBento
        state={{ status: "ready", pluginId: "lens.nexus", version: "1", contract: { ...integration, open } }}
        expanded={false}
        projectId={PROJECT}
        runtimeLinks={LINKS}
        selectedId={null}
        selection="runtime-link"
        onSelect={() => undefined}
        onNavigate={() => { throw new Error("Thread row navigated away"); }}
      />,
    );
    // The Fleet's refresh of the provider store also reads the thread list.
    await waitFor(() =>
      expect(current().fleet.members.find((member) => member.label === "ada")).toMatchObject({ openable: true }),
    );
    expect(current().fleet.members.map((member) => member.label)).toEqual(["ada"]);

    const row = screen.getByRole("button", { name: "#ops, 1 member" });
    expect(row).toBeInstanceOf(HTMLButtonElement);
    expect(row.tabIndex).toBe(0);
    // Activating even the trailing member count opens the row.
    fireEvent.click(within(row).getByText("1"));
    expect(open).toHaveBeenCalledWith({ projectId: PROJECT, selectedId: THREAD_LINK.id, runtimeLinks: LINKS });
    expect(open.mock.results[0]?.value).toMatchObject({ status: "opened" });
    await waitFor(() => expect(rightSideChats(current)).toHaveLength(1));
    const [sideId] = rightSideChats(current);
    let state = current().layout.state;
    expect(state.surfaces[sideId!]).toMatchObject({
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-side-chat",
      params: { mode: "thread", target: "ops", gatewayUrl: A, projectId: PROJECT },
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: { mode: "thread", gatewayUrl: A, target: "ops" },
      },
    });
    expect(state.regions.right.activeSurfaceId).toBe(sideId);
    expect(state.regions.main.activeSurfaceId).toBe(dashboardId);

    act(() => current().layout.focusSurface(dashboardId));
    fireEvent.click(row);
    expect(open.mock.results[1]?.value).toMatchObject({ status: "refocused" });
    await waitFor(() => expect(current().layout.state.activeSurfaceId).toBe(sideId));
    state = current().layout.state;
    expect(rightSideChats(current)).toEqual([sideId]);
    expect(state.regions.main.activeSurfaceId).toBe(dashboardId);
    expect(spies.to).not.toHaveBeenCalled();
    expect(spies.record).not.toHaveBeenCalled();
  });
});
