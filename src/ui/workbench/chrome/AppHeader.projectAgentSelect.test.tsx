// @vitest-environment jsdom
// Where a Projects-page Fleet selection lands when the provider's `open`
// returns a MAIN target, through the real Fleet hook, the real navigation
// realizer, the real layout store and the real header tab strip.
//
// The provider here is generic main-target coverage, not the production Nexus
// destination: it is registered under the official Nexus integration id only
// because the Fleet lists official integrations, and its `open` is written
// by hand to return the main-slot "conversation" surface declared below. The
// real Nexus provider opens a linked agent as a right-panel side chat instead
// (plugins/lens.nexus/ui/projectFleetSideChat.manifest.test.tsx). For a
// generic main target:
//   - the target opens in the MAIN region;
//   - the side panel (right region) is never touched by the selection, so an
//     inspector (the ⓘ "Session" tab) that was already active stays active and
//     no tab is added there.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentType, ReactNode } from "react";
import type {
  ProjectFleetLinkRow,
  ProjectIntegrationRuntimeLink,
  RegisteredExtension,
} from "@/ports";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";

const { registry } = vi.hoisted(() => ({ registry: { integrations: [] as unknown[] } }));

vi.mock("@/ui/extensions/host", async (importActual) => ({
  ...(await importActual<typeof import("@/ui/extensions/host")>()),
  listRegisteredProjectIntegrations: () => registry.integrations,
}));

import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { registerBundledExtension } from "@/stores/extensions/extensionHost";
import "@/stores/extensions/extensionPaneContributions";
import { buildExtensionSurfaceOpenInputs } from "@/stores/extensions/extensionStore";
import { LayoutMaxProvider, LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { NavigationProvider, useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { AppHeader } from "./AppHeader";
import { surfaceIdsInTree } from "@/ui/workbench/protocol";
import {
  useProjectLinkedFleet,
  type ProjectLinkedFleet,
} from "@/ui/extensions/projects-dashboard/useProjectLinkedFleet";

const PROVIDER = "lens.nexus";
const GATEWAY = "http://127.0.0.1:7777";
const runtime = createTestRuntime();
const registered: RegisteredExtension[] = [];
const Icon: ComponentType<{ className?: string }> = ({ className }) => <svg className={className} />;

type Probe = {
  layout: ReturnType<typeof useLayoutPort>;
  navigation: ReturnType<typeof useNavigation>;
  fleet: ProjectLinkedFleet;
};

function link(name: string): ProjectRuntimeLink {
  return {
    id: `link-${name}`,
    project_id: "p1",
    kind: "nexus-agent",
    source: GATEWAY,
    target_id: `a_${name}`,
    role: "related",
    created_at: 1,
    updated_at: 1,
    metadata: { label: name },
    provider_id: PROVIDER,
    integration_id: "nexus",
  };
}
const LINKS = [link("triage"), link("bravo")];

const notifiers = new Set<() => void>();
function registerProvider() {
  const rows = (links: readonly ProjectIntegrationRuntimeLink[]): ProjectFleetLinkRow[] =>
    links.map((item) => ({ linkId: item.id, label: String(item.metadata?.label), state: "online" }));
  registry.integrations = [
    {
      extension: { id: PROVIDER, name: "Nexus" },
      integration: {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Agents and channels",
        goToLabel: "Open",
        fleetDeclaration: { kinds: ["nexus-agent"], label: "Nexus agent" },
        fleet: {
          getSnapshot: rows,
          subscribe: (listener: () => void) => {
            notifiers.add(listener);
            return () => notifiers.delete(listener);
          },
          refresh: async (links: readonly ProjectIntegrationRuntimeLink[]) => rows(links),
        },
        Render: () => null,
        // A generic main target (C35): the main-slot "conversation" surface
        // declared below. Not what the real Nexus provider returns.
        open: ({ selectedId }: { selectedId: string | null }) => {
          const name = selectedId?.replace("link-", "") ?? "";
          return {
            extensionId: PROVIDER,
            surfaceId: "conversation",
            params: { mode: "session", target: name, agentId: `a_${name}`, sessionId: `s_${name}`, gatewayUrl: GATEWAY, projectId: "p1" },
            title: name,
          };
        },
      },
    },
  ];
  // Test surfaces: the main-slot target of the generic provider, and the
  // right-slot inspector surfaces the side-panel tests open by hand.
  registered.push(
    registerBundledExtension(
      { id: PROVIDER, name: "Nexus", description: "d", status: "installed", Icon },
      (host) => {
        host.surfaces.register({ id: "conversation", label: "Nexus", description: "d", preferredChrome: "main", preferredSlot: "main", headerInset: "under", presentation: "chat", restorableParams: ["mode", "target", "agentId", "sessionId", "gatewayUrl", "projectId"], Render: () => <div>conversation</div> });
        host.surfaces.register({ id: "agent-brief", label: "Agent", description: "d", preferredChrome: "inspector", preferredSlot: "right", presentation: "inspector", Render: () => <div>brief</div> });
        host.surfaces.register({ id: "side-chat", label: "Thread", description: "d", preferredChrome: "inspector", preferredSlot: "right", Render: () => <div>side chat</div> });
      },
      { source: "manifest" },
    ),
    registerBundledExtension(
      { id: "lens.projects-test", name: "Projects", description: "d", status: "installed", Icon },
      (host) => {
        host.surfaces.register({ id: "projects-dashboard", label: "Projects", description: "d", preferredChrome: "main", preferredSlot: "main", headerInset: "offset", restorableParams: ["projectId"], Render: () => <div>dashboard</div> });
      },
      { source: "manifest" },
    ),
  );
}

function Shell({ children, onProbe }: { children: ReactNode; onProbe: (probe: Probe) => void }) {
  function ProbeReader() {
    onProbe({
      layout: useLayoutPort(),
      navigation: useNavigation(),
      fleet: useProjectLinkedFleet({ projectId: "p1", links: LINKS }),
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

async function mountOnProjectsPage() {
  let probe: Probe | null = null;
  const view = render(
    <Shell onProbe={(next) => { probe = next; }}>
      <AppHeader />
    </Shell>,
  );
  const current = () => {
    if (!probe) throw new Error("probe not mounted");
    return probe;
  };
  await act(async () => {});
  act(() => {
    current().navigation.to({
      kind: "extension-surface",
      extensionId: "lens.projects-test",
      extensionSurfaceId: "projects-dashboard",
      params: { projectId: "p1" },
    });
  });
  return { view, current };
}

function select(current: () => Probe, name: string) {
  const member = current().fleet.members.find((candidate) => candidate.label === name);
  if (!member) throw new Error(`no Fleet member ${name}`);
  act(() => current().fleet.open(member));
}

function regionKinds(current: () => Probe, regionId: "main" | "right") {
  const state = current().layout.state;
  return surfaceIdsInTree(state.regions[regionId].tree).map(
    (id) => state.surfaces[id]?.extensionSurfaceId ?? state.surfaces[id]?.kind,
  );
}

function stripTabs(container: HTMLElement) {
  return [...container.querySelectorAll('.lens-header-side-tabs [role="tab"]')].map((tab) => ({
    label: tab.getAttribute("aria-label") ?? tab.textContent ?? "",
    selected: tab.getAttribute("aria-selected") === "true",
  }));
}

function openBrief(current: () => Probe, name: string) {
  const [input] = buildExtensionSurfaceOpenInputs({
    extensionId: PROVIDER,
    surfaceId: "agent-brief",
    params: { target: name },
    title: name,
  });
  act(() => {
    current().layout.openSurface(input!);
  });
}

beforeEach(() => {
  registry.integrations = [];
  notifiers.clear();
});
afterEach(async () => {
  cleanup();
  while (registered.length > 0) await registered.pop()?.dispose();
});

describe("Projects page Fleet selection with a generic provider returning a main target", () => {
  it("opens the generic main target in the main region and leaves a closed side panel closed", async () => {
    registerProvider();
    const { view, current } = await mountOnProjectsPage();

    select(current, "triage");

    const state = current().layout.state;
    const main = state.surfaces[state.regions.main.activeSurfaceId!]!;
    expect(main.extensionSurfaceId).toBe("conversation");
    expect(main.params).toMatchObject({ mode: "session", target: "triage", agentId: "a_triage" });
    expect(state.activeSurfaceId).toBe(main.id);
    // The dashboard is still a (hidden) tab of the main region behind the chat.
    expect(regionKinds(current, "main")).toContain("projects-dashboard");
    expect(state.regions.right.mode).toBe("closed");
    expect(regionKinds(current, "right")).toEqual([]);
    // The ⓘ is offered for the main conversation but nothing is selected.
    expect(stripTabs(view.container)).toEqual([{ label: "Session", selected: false }]);
  });

  it("a generic main target keeps an already active side-panel inspector as the active tab and adds no tab there", async () => {
    registerProvider();
    const { view, current } = await mountOnProjectsPage();
    openBrief(current, "triage");
    expect(stripTabs(view.container)).toEqual([{ label: "Session", selected: true }]);

    select(current, "triage");

    const state = current().layout.state;
    // The main target is the active surface, in MAIN, not the side panel.
    expect(state.surfaces[state.activeSurfaceId]?.extensionSurfaceId).toBe("conversation");
    expect(state.activeRegionId).toBe("main");
    // The side panel is exactly as it was: the inspector stays its active tab.
    expect(regionKinds(current, "right")).toEqual(["agent-brief"]);
    expect(state.surfaces[state.regions.right.activeSurfaceId!]?.extensionSurfaceId).toBe("agent-brief");
    expect(stripTabs(view.container)).toEqual([{ label: "Session", selected: true }]);
  });

  it("re-selecting with a generic main target reuses the one main surface instead of adding a duplicate", async () => {
    registerProvider();
    const { current } = await mountOnProjectsPage();

    select(current, "triage");
    const firstId = current().layout.state.regions.main.activeSurfaceId;
    select(current, "triage");
    expect(current().layout.state.regions.main.activeSurfaceId).toBe(firstId);
    expect(regionKinds(current, "main").filter((kind) => kind === "conversation")).toHaveLength(1);

    // A different member retargets that same main pane (no second tab).
    select(current, "bravo");
    const state = current().layout.state;
    expect(state.regions.main.activeSurfaceId).toBe(firstId);
    expect(state.surfaces[firstId!]?.params).toMatchObject({ target: "bravo", agentId: "a_bravo" });
    expect(regionKinds(current, "main").filter((kind) => kind === "conversation")).toHaveLength(1);
  });

  it("after a generic main target opens, background Fleet updates keep the user's later tab choice", async () => {
    registerProvider();
    const { view, current } = await mountOnProjectsPage();
    openBrief(current, "triage");
    const [sideChat] = buildExtensionSurfaceOpenInputs({
      extensionId: PROVIDER,
      surfaceId: "side-chat",
      params: { mode: "session", target: "triage" },
      title: "triage",
    });
    let sideChatId = "";
    act(() => {
      sideChatId = current().layout.openSurface(sideChat!);
    });
    select(current, "triage");
    // The user picks the side chat tab by hand.
    act(() => current().layout.focusSurface(sideChatId));
    const before = current().layout.state;

    await act(async () => {
      for (const notify of notifiers) notify();
      window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p1" } }));
    });

    const after = current().layout.state;
    expect(after.activeSurfaceId).toBe(sideChatId);
    expect(after.regions.right.activeSurfaceId).toBe(sideChatId);
    expect(after.regions.main.activeSurfaceId).toBe(before.regions.main.activeSurfaceId);
    expect(stripTabs(view.container)).toEqual([
      { label: "Session", selected: false },
      { label: "triage", selected: true },
    ]);
  });
});
