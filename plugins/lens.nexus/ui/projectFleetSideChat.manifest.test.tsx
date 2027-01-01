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
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentType, ReactNode } from "react";
import type { RegisteredExtension } from "@/ports";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import { createTestRuntime, installLensRuntime } from "@/runtime";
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
import { dismissToast, useToasts } from "@/stores/toasts";
import { chatPaneBindingSurfaceId, surfaceIdsInTree } from "@/ui/workbench/protocol";
import { TiledLayout } from "@/ui/workbench/layout/TiledLayout";
import { buildSurfaceContractFromInstance } from "@/ui/workbench/contracts";
import { renderSurfaceViaPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import { CliProxySurface } from "@/ui/extensions/projects-dashboard/usage/CliProxyPage";
import { ActionBoardSurface } from "@/ui/extensions/action-board/ActionBoardSurface";
import { ActionBoardRail } from "@/ui/extensions/action-board/ActionBoardRail";
import { railFocusedSurface } from "@/ui/features/projects/rail/useProjectsRailModel";
import { Owner } from "@/ui/extensions/action-board/ActionBoardList";
import { normalizeActionItem } from "@/ui/extensions/action-board/actionBoardModel";
import { ProjectActivityPanel } from "@/ui/extensions/projects-dashboard/ProjectActivityPanel";
import { ProjectReferenceScope } from "@/ui/features/references/ReferenceScope";
import { PersonChip } from "@/ui/features/references/chips/kindChips";
import { ProjectIntegrationBento } from "@/ui/extensions/projects-dashboard/ProjectIntegrationBento";
import { useProjectRailAgentsChannels } from "@/ui/extensions/projects-dashboard/ProjectRailAgentsChannels";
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
import type { CommentEntryView, CommentThreadView } from "@/ports/comments/CommentsPort";
import { CommentCardEntry, CommentEntryRow, CommentRecipientSelection, CommentThreadScope } from "@/ui/features/comments/CommentThreadParts";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { captureLastChatTarget } from "@/ui/features/chat/lastChatTarget";
import manifest from "../lens-plugin.json";
import nexus from "./index";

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

/** open this project's dashboard in main by navigation. */
async function showDashboard(current: () => Probe) {
  await act(async () => {
    current().navigation.to({
      kind: "extension-surface",
      extensionId: "lens.projects-test",
      extensionSurfaceId: "projects-dashboard",
      params: { projectId: PROJECT },
    });
  });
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

function pickFirstAgent(current: () => Probe) {
  const member = current().fleet.members.find((candidate) => candidate.label === "sender");
  if (!member) throw new Error("no Fleet member sender");
  act(() => current().fleet.open(member));
}

function rightSideChats(current: () => Probe) {
  const state = current().layout.state;
  return surfaceIdsInTree(state.regions.right.tree).filter(
    (id) => state.surfaces[id]?.extensionSurfaceId === "nexus-conversation",
  );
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

describe("Fleet pick with the real Nexus provider and the real host adapter", () => {
  // TH-159. The comments adapter projects a legacy lens.thread-script
  // relay (message id = entry id) as a script. Both persisted times arrive in ms.
  const scriptAuthorLink: ProjectRuntimeLink = {
    ...LINK, id: "65e64845d5764b30814d456c66b6d995", target_id: "a_s_2222222200025865b5f9a91c2944b4f4",
    role: "pm", metadata: { label: "coordinator" }, provider_id: null, integration_id: null,
    created_at: 1795253261942, updated_at: 1795615435684,
  };
  const entry: CommentEntryView = {
    id: "reply", threadId: "thread", alias: "TH-159#1", number: 1, body: "A comment",
    author: { kind: "agent", id: "coordinator", label: "coordinator" }, createdAt: 1795604168190,
    provenance: "script", delivery: [],
  };
  const thread: CommentThreadView = {
    id: "thread", alias: "TH-159", state: "open", title: null, subjectAlias: "T-294",
    projectId: PROJECT, entryCount: 1, createdAt: entry.createdAt, closedAt: null,
  };
  async function mountAuthors(comment: CommentEntryView, getLinks: () => ProjectRuntimeLink[]) {
    await registerAndActivateNexus();
    registerDashboard();
    getProject.mockImplementation(async () => ({
      project: { id: PROJECT }, runtime_links: getLinks(),
    } as Awaited<ReturnType<typeof runtime.projects.get>>));
    return mountOnDashboard(<CommentThreadScope thread={thread}>
      <CommentEntryRow entry={comment} /><CommentCardEntry entry={comment} />
    </CommentThreadScope>, getLinks());
  }
  function laneButtons() { return screen.queryAllByRole("button", { name: "Open coordinator’s lane" }); }
  function withScriptAuthor(id: string) {
    fake.members.push({ ...fake.members[0], name: "coordinator", agentId: id, sessionId: "s_coordinator" });
  }
  it("opens a script comment's author through the trusted Fleet link from both the full and card rows", async () => {
    withScriptAuthor(scriptAuthorLink.target_id);
    const { current, dashboardId } = await mountAuthors(entry, () => [scriptAuthorLink]);
    await waitFor(() => expect(laneButtons()).toHaveLength(4));
    // The unowned project link is still unavailable to plugin reference kinds.
    expect(resolveScopedReference(referenceFor("@coordinator")!, {
      projectId: PROJECT, links: [{ kind: scriptAuthorLink.kind, source: A, targetId: scriptAuthorLink.target_id, provider: null }],
    })).toBeNull();
    const member = current().fleet.members.find((candidate) => candidate.linkId === scriptAuthorLink.id)!;
    act(() => current().fleet.open(member));
    const [fleetTab] = rightSideChats(current);
    expect(fleetTab).toBeTruthy();
    // a comment author has no hover peek, only its name as the tooltip.
    fireEvent.pointerEnter(laneButtons()[0]!, { pointerType: "mouse" });
    fireEvent.pointerMove(laneButtons()[0]!, { pointerType: "mouse" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    for (const button of laneButtons()) expect(button.getAttribute("title")).toBe("coordinator");
    for (const button of laneButtons()) {
      act(() => current().layout.focusSurface(dashboardId));
      fireEvent.click(button);
      const [tab] = rightSideChats(current);
      expect(rightSideChats(current)).toEqual([fleetTab]);
      expect(current().layout.state.activeSurfaceId).toBe(tab);
      expect(current().layout.state.surfaces[tab!]?.chatBinding?.target).toEqual({
        mode: "session", gatewayUrl: A, agentId: scriptAuthorLink.target_id, sessionId: "s_coordinator",
      });
    }
  });

  it.each(["relay", "script"] as const)("a %s comment stays display-only after a different agent links under the same name", async (provenance) => {
    const first = { ...scriptAuthorLink, provider_id: "lens.nexus", integration_id: "nexus" };
    let links = [first];
    withScriptAuthor(first.target_id);
    const { current } = await mountAuthors({
      ...entry, provenance, author: { ...entry.author, id: provenance === "script" ? "coordinator" : first.target_id },
    }, () => links);
    await waitFor(() => expect(laneButtons()).toHaveLength(4));
    fake.members.pop();
    withScriptAuthor("a_replacement");
    links = [{ ...first, id: "later", target_id: "a_replacement", created_at: entry.createdAt + 1 }];
    await act(async () => { await nexusIntegration().fleet!.refresh(links); });
    act(() => window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: PROJECT } })));
    await waitFor(() => expect(laneButtons()).toHaveLength(0));
    for (const label of screen.getAllByText("coordinator")) fireEvent.click(label);
    for (const mark of document.querySelectorAll('[data-avatar="identicon"]')) fireEvent.click(mark);
    expect(rightSideChats(current)).toEqual([]);
  });

  it.each(["same identity on another source", "foreign provider stamp"] as const)(
    "keeps a relay author display-only for %s", async (conflict) => {
      withScriptAuthor(scriptAuthorLink.target_id);
      const links = conflict === "foreign provider stamp"
        ? [{ ...scriptAuthorLink, provider_id: "third-party", integration_id: "custom" }]
        : [scriptAuthorLink, { ...scriptAuthorLink, id: "elsewhere", source: "http://other.example" }];
      const { current } = await mountAuthors({
        ...entry, provenance: "relay", author: { ...entry.author, id: scriptAuthorLink.target_id },
      }, () => links);
      await waitFor(() => expect(current().fleet.members.some((row) => row.linkId === scriptAuthorLink.id && row.live)).toBe(true));
      for (const label of screen.getAllByText("coordinator")) fireEvent.click(label);
      for (const mark of document.querySelectorAll('[data-avatar="identicon"]')) fireEvent.click(mark);
      expect(laneButtons()).toEqual([]);
      expect(rightSideChats(current)).toEqual([]);
    },
  );

  it("the Board owner, Activity actor and project person chip open the same trusted Fleet lane", async () => {
    withScriptAuthor(scriptAuthorLink.target_id);
    await registerAndActivateNexus();
    registerDashboard();
    getProject.mockResolvedValue({
      project: { id: PROJECT }, runtime_links: [scriptAuthorLink],
    } as Awaited<ReturnType<typeof runtime.projects.get>>);
    const task = normalizeActionItem({
      id: "ticket", title: "Review the report", ref: "T-294", egregoreProjectId: PROJECT,
      assignee: { type: "profile", id: "coordinator" },
    })!;
    const openTask = vi.fn();
    const { current, dashboardId, spies } = await mountOnDashboard(<>
      <section aria-label="Board owner"><Owner item={task} reviewing={false} /></section>
      <section aria-label="Project Activity"><ProjectActivityPanel projectId={PROJECT} members={[]} actions={[]}
        onOpenSession={vi.fn()} onOpenTask={openTask}
        fetcher={async () => ({ actors: [], kinds: [], has_more: false, next_cursor: null, items: [{
          id: "update", source_kind: "action_item_update", kind: "started", auto: false,
          actor: "coordinator", summary: "Started work on the report", created_at: entry.createdAt,
          target_kind: "ticket", target_id: task.id, target_ref: "T-294", ticket_id: task.id, ticket_ref: "T-294",
        }] })} /></section>
      <section aria-label="Project person chip"><PersonChip name="coordinator" projectId={PROJECT} /></section>
    </>, [scriptAuthorLink]);
    const member = current().fleet.members.find((candidate) => candidate.linkId === scriptAuthorLink.id)!;
    act(() => current().fleet.open(member));
    const [tab] = rightSideChats(current);
    expect(tab).toBeTruthy();
    for (const region of ["Board owner", "Project Activity", "Project person chip"]) {
      const trigger = await within(screen.getByRole("region", { name: region })).findByRole("button", { name: /coordinator/i });
      act(() => current().layout.focusSurface(dashboardId));
      fireEvent.click(trigger);
      expect(current().layout.state.activeSurfaceId).toBe(tab);
      expect(rightSideChats(current)).toEqual([tab]);
      expect(current().layout.state.regions.main.activeSurfaceId).toBe(dashboardId);
      expect(openTask).not.toHaveBeenCalled();
    }
    expect(spies.to).not.toHaveBeenCalled();
    expect(spies.record).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Started work on the report"));
    expect(openTask).toHaveBeenCalledOnce();
  });

  it("the Board owner, the Activity 'Working now' row and actor, and the project person chip show no hover peek, keep their name tooltip and their click", async () => {
    withScriptAuthor(scriptAuthorLink.target_id);
    fake.members[fake.members.length - 1]!.presence = "busy";
    await registerAndActivateNexus();
    registerDashboard();
    getProject.mockResolvedValue({
      project: { id: PROJECT }, runtime_links: [scriptAuthorLink],
    } as Awaited<ReturnType<typeof runtime.projects.get>>);
    const task = normalizeActionItem({
      id: "ticket", title: "Review the report", ref: "T-294", egregoreProjectId: PROJECT,
      assignee: { type: "profile", id: "coordinator" },
    })!;
    function WorkingNow() {
      const fleet = useProjectLinkedFleet({ projectId: PROJECT, links: [scriptAuthorLink] });
      return (
        <ProjectActivityPanel projectId={PROJECT} members={fleet.members} actions={[]}
          onOpenSession={vi.fn()} onOpenLinkMember={fleet.open} onOpenTask={vi.fn()}
          fetcher={async () => ({ actors: [], kinds: [], has_more: false, next_cursor: null, items: [{
            id: "update", source_kind: "action_item_update", kind: "started", auto: false,
            actor: "coordinator", summary: "Started work on the report", created_at: entry.createdAt,
            target_kind: "ticket", target_id: task.id, target_ref: "T-294", ticket_id: task.id, ticket_ref: "T-294",
          }] })} />
      );
    }
    const { current, dashboardId } = await mountOnDashboard(<>
      <section aria-label="Board owner"><Owner item={task} reviewing={false} /></section>
      <section aria-label="Project Activity"><WorkingNow /></section>
      <section aria-label="Project person chip"><PersonChip name="coordinator" projectId={PROJECT} /></section>
    </>, [scriptAuthorLink]);
    const member = current().fleet.members.find((candidate) => candidate.linkId === scriptAuthorLink.id)!;
    act(() => current().fleet.open(member));
    const [tab] = rightSideChats(current);
    expect(tab).toBeTruthy();

    const activity = () => screen.getByRole("region", { name: "Project Activity" });
    const workingNowRow = () => within(activity()).findByRole("button", { name: /^coordinator, / }, { timeout: 2500 });
    expect((await workingNowRow()).closest('[data-activity-section="working-now"]')).toBeTruthy();
    // Each trigger is read fresh: the Activity panel re-renders as the Fleet settles.
    const triggers: Array<[string, () => Promise<HTMLElement>]> = [
      ["Board owner", () => within(screen.getByRole("region", { name: "Board owner" })).findByRole("button", { name: /coordinator/i })],
      ["Working now", workingNowRow],
      ["Activity actor", () => within(activity()).findByRole("button", { name: "Open coordinator’s lane" })],
      ["Project person chip", () => within(screen.getByRole("region", { name: "Project person chip" })).findByRole("button", { name: /coordinator/i })],
    ];
    for (const [label, find] of triggers) {
      let trigger = await find();
      const name = "coordinator";
      fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
      fireEvent.pointerMove(trigger, { pointerType: "mouse" });
      act(() => trigger.focus());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1200));
      });
      expect([label, screen.queryByRole("dialog")]).toEqual([label, null]);
      expect([label, screen.queryByRole("tooltip")]).toEqual([label, null]);
      expect([label, document.querySelector(".lens-peek, .lens-agent-peek")]).toEqual([label, null]);
      // A name tooltip where one is given (the trigger or its own face).
      const titled = trigger.getAttribute("title") ?? trigger.querySelector("[title]")?.getAttribute("title") ?? "";
      expect([label, titled.includes(name)]).toEqual([label, true]);
      fireEvent.pointerLeave(trigger, { pointerType: "mouse" });

      // The click is unchanged: it opens the same trusted Fleet lane.
      act(() => current().layout.focusSurface(dashboardId));
      trigger = await find();
      fireEvent.click(trigger);
      await waitFor(() => expect([label, current().layout.state.activeSurfaceId]).toEqual([label, tab]));
      expect(rightSideChats(current)).toEqual([tab]);
    }
  }, 20_000);

  it("requires a saved recipient’s exact project, source and target even when another Fleet link has its name", async () => {
    withScriptAuthor(scriptAuthorLink.target_id);
    await registerAndActivateNexus();
    registerDashboard();
    getProject.mockImplementation(async (projectId) => ({
      project: { id: projectId }, runtime_links: projectId === PROJECT ? [scriptAuthorLink] : [],
    } as Awaited<ReturnType<typeof runtime.projects.get>>));
    const recipient = { id: "r1", kind: scriptAuthorLink.kind, projectId: PROJECT, source: A, targetId: scriptAuthorLink.target_id,
      label: "coordinator", removed: false };
    const { current } = await mountOnDashboard(<ProjectReferenceScope projectId={PROJECT}>
      <CommentRecipientSelection error={null} recipients={[
        recipient, { ...recipient, id: "r2", targetId: "old" }, { ...recipient, id: "r3", source: "other" },
        { ...recipient, id: "r4", projectId: "other" },
      ]} />
    </ProjectReferenceScope>, [scriptAuthorLink]);
    await waitFor(() => expect(laneButtons()).toHaveLength(1));
    const group = screen.getByRole("group", { name: "Selected recipients" });
    expect(within(group).queryByTitle(scriptAuthorLink.target_id)).toBeNull();
    expect(within(group).queryByTitle("old")).toBeNull();
    const marks = Array.from(group.querySelectorAll<HTMLElement>(".lens-comments-recipient-peek [title='coordinator']"));
    expect(marks).toHaveLength(4);
    for (const mark of marks.slice(1)) {
      fireEvent.click(mark);
      expect(rightSideChats(current)).toEqual([]);
    }
    fireEvent.click(marks[0]!);
    expect(rightSideChats(current)).toHaveLength(1);
  });

  it("keeps the stamped project chip's context menu and Fleet open, with no hover peek", async () => {
    await registerAndActivateNexus();
    registerDashboard();
    getProject.mockResolvedValue({ project: { id: PROJECT }, runtime_links: [LINK] } as Awaited<ReturnType<typeof runtime.projects.get>>);
    const { current } = await mountOnDashboard(<PersonChip name="sender" projectId={PROJECT} />);
    const chip = await screen.findByRole("button", { name: /sender/i });
    fireEvent.pointerEnter(chip, { pointerType: "mouse" });
    fireEvent.pointerMove(chip, { pointerType: "mouse" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(chip.getAttribute("title")).toBe("sender");
    fireEvent.pointerLeave(chip);
    fireEvent.contextMenu(chip);
    expect(await screen.findByRole("menuitem", { name: "Copy link" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Copy id" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in rail" }));
    await waitFor(() => expect(rightSideChats(current)).toHaveLength(1));
  });

  it("an agent chip opens the Fleet's exact chat tab and refocuses it from either entry point", async () => {
    await registerAndActivateNexus();
    registerDashboard();
    const { current, spies, dashboardId } = await mountOnDashboard();
    const scope = { gateway: A, projectId: PROJECT };
    const ref = referenceFor("@sender")!;
    await waitFor(() => expect(resolveScopedReference(ref, scope)).not.toBeNull());
    const entry = resolveScopedReference(ref, scope)!;
    const clickChip = () => act(() => { expect(openScopedReference(ref, entry, scope)).toBe(true); });
    clickChip();
    expect(rightSideChats(current)).toHaveLength(1);
    const [tab] = rightSideChats(current);
    expect(current().layout.state.surfaces[tab!]?.chatBinding?.target).toEqual({
      mode: "session", gatewayUrl: A, agentId: "a_sender", sessionId: "s_1",
    });
    for (const open of [() => pickFirstAgent(current), clickChip]) {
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
      expect(current().fleet.members.find((member) => member.label === "sender")).toMatchObject({ openable: true }),
    );

    // First pick: opened as its own right-panel tab.
    pickFirstAgent(current);
    await waitFor(() => expect(rightSideChats(current)).toHaveLength(1));
    const [sideId] = rightSideChats(current);
    let state = current().layout.state;
    expect(state.surfaces[sideId!]).toMatchObject({
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      params: { mode: "session", target: "sender", agentId: "a_sender", sessionId: "s_1", gatewayUrl: A, projectId: PROJECT },
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: { mode: "session", gatewayUrl: A, agentId: "a_sender", sessionId: "s_1" },
      },
    });
    expect(state.regions.right.mode).toBe("open");
    expect(state.regions.right.activeSurfaceId).toBe(sideId);
    expect(state.regions.main.activeSurfaceId).toBe(dashboardId);

    // The user goes back to the dashboard; a second pick refocuses the same tab.
    act(() => current().layout.focusSurface(dashboardId));
    expect(current().layout.state.activeSurfaceId).toBe(dashboardId);
    pickFirstAgent(current);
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

  it("Forward restores the moved center chat without opening a right copy", async () => {
    await registerAndActivateNexus();
    registerDashboard();
    const { current, dashboardId } = await mountOnDashboard();
    await waitFor(() =>
      expect(current().fleet.members.find((member) => member.label === "sender")).toMatchObject({ openable: true }),
    );
    pickFirstAgent(current);
    await waitFor(() => expect(rightSideChats(current)).toHaveLength(1));
    const [chatId] = rightSideChats(current);
    const binding = current().layout.state.surfaces[chatId!]?.chatBinding;
    expect(binding).toBeDefined();

    await act(async () => {
      current().layout.moveSurface(chatId!, "main");
    });
    await act(async () => {
      await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
    });
    expect(current().layout.state.regions.main.activeSurfaceId).toBe(chatId);
    expect(rightSideChats(current)).toEqual([]);

    act(() => current().navigation.back());
    expect(current().layout.state.regions.main.activeSurfaceId).toBe(dashboardId);
    expect(current().navigation.canGoForward).toBe(true);
    act(() => current().navigation.forward());
    // Back's dashboard replaced the moved chat in main (its draft
    // stays in the registry), so Forward reopens the same chat (exact
    // binding) as main's one thing, still with no right copy.
    const forwardMain = current().layout.state.regions.main.activeSurfaceId!;
    expect({
      right: rightSideChats(current),
      binding: current().layout.state.surfaces[forwardMain]?.chatBinding,
      region: current().layout.state.surfaces[forwardMain]?.regionAffinity,
    }).toEqual({ right: [], binding, region: "main" });
  });

  it("Forward after closing a moved center chat reopens it in center with exact binding", async () => {
    await registerAndActivateNexus();
    registerDashboard();
    const { current, dashboardId } = await mountOnDashboard();
    await waitFor(() =>
      expect(current().fleet.members.find((member) => member.label === "sender")).toMatchObject({ openable: true }),
    );
    pickFirstAgent(current);
    await waitFor(() => expect(rightSideChats(current)).toHaveLength(1));
    const [chatId] = rightSideChats(current);
    const binding = current().layout.state.surfaces[chatId!]?.chatBinding;
    expect(binding).toBeDefined();

    await act(async () => {
      current().layout.moveSurface(chatId!, "main");
    });
    await act(async () => {
      await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
    });
    act(() => current().navigation.back());
    expect(current().layout.state.regions.main.activeSurfaceId).toBe(dashboardId);
    act(() => current().layout.closeSurface(chatId!));
    expect(current().layout.state.surfaces[chatId!]).toBeUndefined();

    act(() => current().navigation.forward());
    const afterForward = current().layout.state;
    const activeMain = afterForward.surfaces[afterForward.regions.main.activeSurfaceId!];
    expect(rightSideChats(current)).toEqual([]);
    expect(activeMain).toMatchObject({
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      regionAffinity: "main",
      chatBinding: binding,
    });
  });

  it("Back after moving a center chat back to the right rail restores the exact instance to center and Forward returns to dashboard", async () => {
    await registerAndActivateNexus();
    registerDashboard();
    const { current, dashboardId } = await mountOnDashboard();
    await waitFor(() =>
      expect(current().fleet.members.find((member) => member.label === "sender")).toMatchObject({ openable: true }),
    );
    pickFirstAgent(current);
    await waitFor(() => expect(rightSideChats(current)).toHaveLength(1));
    const [chatId] = rightSideChats(current);
    const binding = current().layout.state.surfaces[chatId!]?.chatBinding;
    expect(binding).toBeDefined();

    // Move chat to center and let navigation record it as the main head.
    await act(async () => {
      current().layout.moveSurface(chatId!, "main");
    });
    await act(async () => {
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    });
    expect(current().layout.state.regions.main.activeSurfaceId).toBe(chatId);

    // Move chat back to the right rail. Move to center had replaced
    // the dashboard, so main falls back to a new conversation; show the
    // dashboard again by navigation (the main head Back leaves).
    await act(async () => {
      current().layout.moveSurface(chatId!, "right");
    });
    await act(async () => {
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    });
    expect(current().layout.state.regions.main.activeSurfaceId).not.toBe(chatId);
    await showDashboard(current);
    expect(current().layout.state.regions.main.activeSurfaceId).toBe(dashboardId);
    expect(rightSideChats(current)).toEqual([chatId]);

    // Back MUST restore the exact chat instance to center (no rail duplicate).
    await act(async () => {
      current().navigation.back();
    });
    expect(current().layout.state.regions.main.activeSurfaceId).toBe(chatId);
    expect(current().layout.state.surfaces[chatId!]?.regionAffinity).toBe("main");
    expect(current().layout.state.surfaces[chatId!]?.chatBinding).toEqual(binding);
    expect(rightSideChats(current)).toEqual([]);
    // it replaced the dashboard as main's one thing.
    expect(surfaceIdsInTree(current().layout.state.regions.main.tree)).toEqual([chatId]);

    // Forward returns to the dashboard cleanly.
    await act(async () => {
      current().navigation.forward();
    });
    expect(current().layout.state.regions.main.activeSurfaceId).toBe(dashboardId);
  });

  it("Back restores the same unbound CLI Proxy instance from open or closed right rail with history params and no rail duplicate", async () => {
    registerDashboard();
    dashboards.push(
      registerBundledExtension(
        { id: "lens.cli-proxy-test", name: "CLI Proxy", description: "d", status: "installed", Icon },
        (host) => {
          host.surfaces.register({
            id: "cli-proxy",
            label: "CLI Proxy",
            description: "Manage local CLI accounts, usage, quotas and agent alerts.",
            preferredChrome: "main",
            preferredSlot: "main",
            headerInset: "offset",
            restorableParams: ["section"],
            Render: () => <div>cli-proxy</div>,
          });
        },
        { source: "manifest" },
      ),
    );
    const { current, dashboardId } = await mountOnDashboard();

    // Open unbound main-slot CLI Proxy via ordinary navigation.to (no surfaceId / chatBinding).
    await act(async () => {
      current().navigation.to({
        kind: "extension-surface",
        extensionId: "lens.cli-proxy-test",
        extensionSurfaceId: "cli-proxy",
        params: { section: "usage" },
      });
    });
    const cliProxyId = current().layout.state.regions.main.activeSurfaceId;
    expect(cliProxyId).toBeTruthy();
    expect(cliProxyId).not.toBe(dashboardId);
    expect(current().layout.state.surfaces[cliProxyId!]?.chatBinding).toBeUndefined();
    expect(current().layout.state.surfaces[cliProxyId!]?.params).toEqual({ section: "usage" });

    // Move CLI Proxy to right rail; center falls back to Dashboard and navigation reconciles.
    await act(async () => {
      current().layout.moveSurface(cliProxyId!, "right");
    });
    await act(async () => {
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    });
    // cliProxyId had replaced the dashboard as main's one thing
    // (was: a tab beside it), so main falls back to a new conversation
    // (not a history stop). Show the dashboard again by navigation.
    const centreAfterMove = current().layout.state.regions.main.activeSurfaceId;
    expect(centreAfterMove).not.toBe(cliProxyId);
    expect(current().layout.state.surfaces[centreAfterMove!]?.kind).toBe("chat");
    await showDashboard(current);
    expect(current().layout.state.regions.main.activeSurfaceId).toBe(dashboardId);
    expect(surfaceIdsInTree(current().layout.state.regions.right.tree)).toContain(cliProxyId);

    // Mutate params while in the right rail so Back proves history params are preserved.
    await act(async () => {
      current().layout.updateSurfaceParams(cliProxyId!, { section: "quotas" });
    });
    expect(current().layout.state.surfaces[cliProxyId!]?.params).toEqual({ section: "quotas" });

    // Back restores the exact CLI Proxy instance to center with history params and zero rail duplicate.
    await act(async () => {
      current().navigation.back();
    });
    expect(current().layout.state.regions.main.activeSurfaceId).toBe(cliProxyId);
    expect(current().layout.state.surfaces[cliProxyId!]?.regionAffinity).toBe("main");
    expect(current().layout.state.surfaces[cliProxyId!]?.params).toEqual({ section: "usage" });
    expect(surfaceIdsInTree(current().layout.state.regions.right.tree)).not.toContain(cliProxyId);
    // Back into a rail instance replaces main's one thing (the
    // dashboard), as any ordinary open does; no tab strip appears.
    expect(surfaceIdsInTree(current().layout.state.regions.main.tree)).toEqual([cliProxyId]);

    // Forward returns to Dashboard.
    await act(async () => {
      current().navigation.forward();
    });
    expect(current().layout.state.regions.main.activeSurfaceId).toBe(dashboardId);

    // Also verify Back from a CLOSED right rail (preserved in previousTree).
    await act(async () => {
      current().navigation.back();
    });
    expect(current().layout.state.regions.main.activeSurfaceId).toBe(cliProxyId);
    await act(async () => {
      current().layout.moveSurface(cliProxyId!, "right");
      current().layout.closeRegion("right");
    });
    await act(async () => {
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    });
    // Back moved CLI Proxy into main beside the dashboard; moved
    // out again, main shows what is left. Show the dashboard by navigation,
    // as above, so the next Back has a stop to leave.
    expect(current().layout.state.regions.main.activeSurfaceId).not.toBe(cliProxyId);
    await showDashboard(current);
    expect(current().layout.state.regions.main.activeSurfaceId).toBe(dashboardId);
    expect(current().layout.state.regions.right.mode).toBe("closed");

    await act(async () => {
      current().navigation.back();
    });
    expect(current().layout.state.regions.main.activeSurfaceId).toBe(cliProxyId);
    expect(current().layout.state.surfaces[cliProxyId!]?.regionAffinity).toBe("main");
    expect(current().layout.state.surfaces[cliProxyId!]?.params).toEqual({ section: "usage" });
    expect(surfaceIdsInTree(current().layout.state.regions.right.tree)).not.toContain(cliProxyId);
  });

  it("clicking Accounts inside a docked right-rail CLI Proxy pane stays in the rail while Back still restores it to center", async () => {
    registerDashboard();
    dashboards.push(
      registerBundledExtension(
        { id: "lens.projects", name: "Projects", description: "d", status: "installed", Icon },
        (host) => {
          host.surfaces.register({
            id: "cli-proxy",
            label: "CLI Proxy",
            description: "Manage local CLI accounts, usage, quotas and agent alerts.",
            preferredChrome: "main",
            preferredSlot: "main",
            headerInset: "offset",
            restorableParams: ["section"],
            Render: CliProxySurface,
          });
        },
        { source: "manifest" },
      ),
    );
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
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

    try {
      const { current, dashboardId } = await mountOnDashboard(<MountedLayout />);

      await act(async () => {
        current().navigation.to({
          kind: "extension-surface",
          extensionId: "lens.projects",
          extensionSurfaceId: "cli-proxy",
          params: { section: "usage" },
        });
      });
      const cliProxyId = current().layout.state.regions.main.activeSurfaceId;
      expect(cliProxyId).toBeTruthy();
      expect(cliProxyId).not.toBe(dashboardId);

      // Move CLI Proxy to the right rail while Usage and quotas is selected.
      await act(async () => {
        current().layout.moveSurface(cliProxyId!, "right");
      });
      await act(async () => {
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      });
      // cliProxyId had replaced the dashboard as main's one thing
      // (was: a tab beside it), so main falls back to a new conversation
      // (not a history stop). Show the dashboard again by navigation.
      const centreAfterMove = current().layout.state.regions.main.activeSurfaceId;
      expect(centreAfterMove).not.toBe(cliProxyId);
      expect(current().layout.state.surfaces[centreAfterMove!]?.kind).toBe("chat");
      await showDashboard(current);
      expect(current().layout.state.regions.main.activeSurfaceId).toBe(dashboardId);
      expect(current().layout.state.regions.right.activeSurfaceId).toBe(cliProxyId);

      const rightRegion = document.querySelector('[data-region="right"]') as HTMLElement;
      expect(rightRegion).toBeTruthy();
      const accountsBtn = within(rightRegion).getByRole("button", { name: /Accounts/ });
      fireEvent.click(accountsBtn);

      // Section click stays inside the docked right-rail pane; center remains Dashboard.
      expect(current().layout.state.regions.main.activeSurfaceId).toBe(dashboardId);
      expect(current().layout.state.regions.right.activeSurfaceId).toBe(cliProxyId);
      expect(current().layout.state.surfaces[cliProxyId!]?.regionAffinity).toBe("right");
      expect(current().layout.state.surfaces[cliProxyId!]?.params).toEqual({ section: "accounts" });
      expect(within(rightRegion).getByRole("button", { name: /Accounts/ }).getAttribute("aria-current")).toBe("page");

      // Back still restores the exact CLI Proxy instance to center with its recorded history section.
      await act(async () => {
        current().navigation.back();
      });
      expect(current().layout.state.regions.main.activeSurfaceId).toBe(cliProxyId);
      expect(current().layout.state.surfaces[cliProxyId!]?.regionAffinity).toBe("main");
      expect(current().layout.state.surfaces[cliProxyId!]?.params).toEqual({ section: "usage" });
      expect(surfaceIdsInTree(current().layout.state.regions.right.tree)).not.toContain(cliProxyId);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("moving Action Board to the right rail keeps the rail open and project selection clears prior track params", async () => {
    registerDashboard();
    const actionBoardExtension = {
      id: "lens.action-board",
      name: "Action Board",
      description: "d",
      status: "installed" as const,
      Icon,
    };
    dashboards.push(
      registerBundledExtension(
        actionBoardExtension,
        (host) => {
          host.surfaces.register({
            id: "action-board",
            label: "Action Board",
            description: "Action Board",
            preferredChrome: "main",
            preferredSlot: "main",
            headerInset: "offset",
            restorableParams: ["filter", "project", "projectId", "q", "track", "view"],
            Render: ActionBoardSurface,
          });
        },
        { source: "manifest" },
      ),
    );
    const projectsFixture = [
      {
        id: "p-alpha",
        name: "Alpha",
        description: "Alpha project",
        color: "#4f8ef7",
        status: "active",
        created_at: 1,
        updated_at: 1,
        session_count: 0,
      },
      {
        id: "p-beta",
        name: "Beta",
        description: "Beta project",
        color: "#22c55e",
        status: "active",
        created_at: 2,
        updated_at: 2,
        session_count: 0,
      },
    ];
    listProjects.mockResolvedValue({ projects: projectsFixture });
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    function MountedLayout() {
      const layout = useLayoutPort();
      const railContract = {
        capabilities: {
          project: {
            available: true as const,
            projects: projectsFixture.map((project) => ({
              id: project.id,
              name: project.name,
              color: project.color,
              icon: null,
            })),
            addProjectFolder: () => {},
            createProject: () => {},
            newChatInProject: () => {},
          },
        },
      };
      const railFocus = railFocusedSurface(layout.state);
      const showActionBoardRail =
        railFocus?.kind === "extension" &&
        railFocus.extensionId === "lens.action-board";
      return (
        <>
          {showActionBoardRail ? (
            <div data-testid="action-board-rail">
              <ActionBoardRail
                activePane={undefined as never}
                contribution={{ id: "action-board-rail" } as never}
                contract={railContract as never}
                extension={actionBoardExtension as never}
              />
            </div>
          ) : null}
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
        </>
      );
    }

    try {
      const { current, dashboardId } = await mountOnDashboard(<MountedLayout />);

      await act(async () => {
        current().navigation.to({
          kind: "extension-surface",
          extensionId: "lens.action-board",
          extensionSurfaceId: "action-board",
          params: { filter: "all", project: "Beta", projectId: "p-beta", q: "", track: "overview", view: "list" },
        });
      });
      const boardId = current().layout.state.regions.main.activeSurfaceId;
      expect(boardId).toBeTruthy();
      expect(boardId).not.toBe(dashboardId);

      // Move global Action Board to the right rail; its mount policy must NOT close the rail on itself.
      await act(async () => {
        current().layout.moveSurface(boardId!, "right");
      });
      await act(async () => {
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      });
      // boardId had replaced the dashboard as main's one thing
      // (was: a tab beside it), so main falls back to a new conversation
      // (not a history stop). Show the dashboard again by navigation.
      const centreAfterBoardMove = current().layout.state.regions.main.activeSurfaceId;
      expect(centreAfterBoardMove).not.toBe(boardId);
      expect(current().layout.state.surfaces[centreAfterBoardMove!]?.kind).toBe("chat");
      await showDashboard(current);
      expect(current().layout.state.regions.main.activeSurfaceId).toBe(dashboardId);
      expect(current().layout.state.regions.right.mode).toBe("open");
      expect(current().layout.state.regions.right.activeSurfaceId).toBe(boardId);
      expect(surfaceIdsInTree(current().layout.state.regions.right.tree)).toContain(boardId);
      // Real layout check (useProjectsRailModel.railFocusedSurface): a docked right-rail board
      // never takes over the left rail, and C-094 intentionally retired in-pane project switching.
      expect(screen.queryByTestId("action-board-rail")).toBeNull();

      // In-pane updates inside the docked right-rail Action Board stay in the rail without pulling main away.
      const rightRegion = document.querySelector('[data-region="right"]') as HTMLElement;
      expect(rightRegion).toBeTruthy();
      const allTasksTab = await within(rightRegion).findByRole("tab", { name: "All tickets" });
      fireEvent.click(allTasksTab);

      expect(current().layout.state.regions.main.activeSurfaceId).toBe(dashboardId);
      expect(current().layout.state.regions.right.mode).toBe("open");
      expect(current().layout.state.regions.right.activeSurfaceId).toBe(boardId);
      expect(current().layout.state.surfaces[boardId!]?.regionAffinity).toBe("right");
      expect(current().layout.state.surfaces[boardId!]?.params).toMatchObject({
        filter: "all",
        project: "Beta",
        projectId: "p-beta",
        q: "",
        track: "all",
        view: "list",
      });

      // Back restores Action Board to center with its recorded history params and zero rail duplicates.
      await act(async () => {
        current().navigation.back();
      });
      expect(current().layout.state.regions.main.activeSurfaceId).toBe(boardId);
      expect(current().layout.state.surfaces[boardId!]?.regionAffinity).toBe("main");
      expect(current().layout.state.surfaces[boardId!]?.params).toMatchObject({
        project: "Beta",
        projectId: "p-beta",
        track: "overview",
        view: "list",
      });
      expect(surfaceIdsInTree(current().layout.state.regions.right.tree)).not.toContain(boardId);

      // Separately, with Action Board in main (the real layout where railFocusedSurface shows
      // ActionBoardRail), switching projects via ActionBoardRail clears stale track params
      // (params.track === undefined) and Back restores Beta with track="overview".
      const rail = screen.getByTestId("action-board-rail");
      fireEvent.click(within(rail).getByRole("button", { name: "Alpha" }));

      expect(current().layout.state.regions.main.activeSurfaceId).toBe(boardId);
      expect(current().layout.state.surfaces[boardId!]?.regionAffinity).toBe("main");
      expect(surfaceIdsInTree(current().layout.state.regions.right.tree)).not.toContain(boardId);
      expect(current().layout.state.surfaces[boardId!]?.params).toMatchObject({
        filter: "all",
        project: "Alpha",
        projectId: "p-alpha",
        q: "",
        view: "list",
      });
      expect(current().layout.state.surfaces[boardId!]?.params?.track).toBeUndefined();

      await act(async () => {
        current().navigation.back();
      });
      expect(current().layout.state.regions.main.activeSurfaceId).toBe(boardId);
      expect(current().layout.state.surfaces[boardId!]?.regionAffinity).toBe("main");
      expect(current().layout.state.surfaces[boardId!]?.params).toMatchObject({
        project: "Beta",
        projectId: "p-beta",
        track: "overview",
        view: "list",
      });
      expect(surfaceIdsInTree(current().layout.state.regions.right.tree)).not.toContain(boardId);
    } finally {
      listProjects.mockReset().mockResolvedValue({ projects: [] });
      vi.unstubAllGlobals();
    }
  });

  it("restores a pre-upgrade side-chat tab with target in chatBinding, moves it center, and reopens from Fleet or Nexus without duplicating", async () => {
    const legacyBinding = {
      resolverId: "lens.nexus.conversation",
      target: { mode: "session", target: "sender", agentId: "a_sender", sessionId: "s_1", gatewayUrl: A },
      bindingRef: {
        subject: { kind: "lens.plugins.nexus.agent", id: "sender", label: "sender" },
        title: "sender",
      },
      metadata: { mode: "session", source: "nexus" },
    } as const;
    const baseSurfaceId = "extension:lens.nexus:nexus-side-chat:right";
    // Compute pre-upgrade ID before the resolver's normalizeTarget is registered.
    const legacyId = chatPaneBindingSurfaceId(baseSurfaceId, {
      resolverId: legacyBinding.resolverId,
      target: legacyBinding.target,
    });

    await registerAndActivateNexus();
    registerDashboard();
    const { current, dashboardId } = await mountOnDashboard();
    await waitFor(() =>
      expect(current().fleet.members.find((member) => member.label === "sender")).toMatchObject({ openable: true }),
    );

    const currentId = chatPaneBindingSurfaceId(baseSurfaceId, {
      resolverId: "lens.nexus.conversation",
      target: { mode: "session", gatewayUrl: A, agentId: "a_sender", sessionId: "s_1" },
    });
    expect(legacyId).not.toBe(currentId);

    const baseState = current().layout.state;
    const restoredSnapshot = deserializeLayout(
      serializeLayout({
        ...baseState,
        regions: {
          ...baseState.regions,
          right: {
            ...baseState.regions.right,
            mode: "open",
            tree: { id: "legacy-right-leaf", type: "leaf", surfaceId: legacyId },
            previousTree: null,
            activeSurfaceId: legacyId,
          },
        },
        surfaces: {
          ...baseState.surfaces,
          [legacyId]: {
            id: legacyId,
            kind: "extension",
            title: "sender",
            closePolicy: "close-region-if-last",
            regionAffinity: "right",
            extensionId: "lens.nexus",
            extensionSurfaceId: "nexus-side-chat",
            params: { mode: "session", target: "sender", agentId: "a_sender", sessionId: "s_1", gatewayUrl: A },
            chatBinding: legacyBinding,
          },
        },
      }),
    );
    expect(restoredSnapshot).not.toBeNull();

    act(() => current().layout.restoreLayout(restoredSnapshot!));
    act(() => current().layout.restoreRegion("right"));
    expect(rightSideChats(current)).toEqual([legacyId]);
    expect(current().layout.state.surfaces[legacyId]?.extensionSurfaceId).toBe("nexus-conversation");
    expect(current().layout.state.surfaces[legacyId]?.chatBinding?.target).toEqual({
      mode: "session",
      gatewayUrl: A,
      agentId: "a_sender",
      sessionId: "s_1",
    });

    await act(async () => {
      current().layout.moveSurface(legacyId, "main");
    });
    expect(current().layout.state.regions.main.activeSurfaceId).toBe(legacyId);
    expect(rightSideChats(current)).toEqual([]);

    act(() => current().layout.focusSurface(dashboardId));
    pickFirstAgent(current);
    expect(current().layout.state.regions.main.activeSurfaceId).toBe(legacyId);
    expect(rightSideChats(current)).toEqual([]);

    act(() => current().layout.focusSurface(dashboardId));
    act(() => {
      window.dispatchEvent(
        new CustomEvent("lens:nexus-open-lane", {
          detail: { mode: "session", target: "sender" },
        }),
      );
    });
    expect(current().layout.state.regions.main.activeSurfaceId).toBe(legacyId);
    expect(rightSideChats(current)).toEqual([]);
    expect(current().layout.state.surfaces[currentId]).toBeUndefined();
  });

  it("normalizes and deduplicates a pre-upgrade saved layout on load (including after late plugin activation) without collapsing distinct or name-only chats", async () => {
    const baseSurfaceId = "extension:lens.nexus:nexus-side-chat:right";
    const legacyBinding = {
      resolverId: "lens.nexus.conversation",
      target: { mode: "session", target: "sender", agentId: "a_sender", sessionId: "s_1", gatewayUrl: A },
    };
    const canonicalBinding = {
      resolverId: "lens.nexus.conversation",
      target: { mode: "session", gatewayUrl: A, agentId: "a_sender", sessionId: "s_1" },
    };
    const nameOnlyBinding = {
      resolverId: "lens.nexus.conversation",
      target: { mode: "session", target: "sender" },
    };
    const otherGateway = "http://127.0.0.1:4200";
    const otherGatewayBinding = {
      resolverId: "lens.nexus.conversation",
      target: { mode: "session", target: "sender", agentId: "a_sender", sessionId: "s_1", gatewayUrl: otherGateway },
    };
    const legacyId = chatPaneBindingSurfaceId(baseSurfaceId, legacyBinding);
    const canonicalId = chatPaneBindingSurfaceId(baseSurfaceId, canonicalBinding);
    const nameOnlyId = chatPaneBindingSurfaceId(baseSurfaceId, nameOnlyBinding);
    const otherGatewayId = chatPaneBindingSurfaceId(baseSurfaceId, otherGatewayBinding);
    expect(legacyId).not.toBe(canonicalId);

    // Mount BEFORE Nexus activates (simulating real boot where localStorage
    // layout hydrates before plugins finish activating).
    registerDashboard();
    const { current, dashboardId } = await mountOnDashboard();
    const baseState = current().layout.state;
    const preBootRestored = deserializeLayout(
      serializeLayout({
        ...baseState,
        regions: {
          ...baseState.regions,
          main: {
            ...baseState.regions.main,
            tree: {
              id: "main-leaf-preboot",
              type: "leaf",
              surfaceId: legacyId,
              tabSurfaceIds: [dashboardId, legacyId],
            },
            activeSurfaceId: legacyId,
          },
          right: {
            ...baseState.regions.right,
            mode: "open",
            tree: {
              id: "right-leaf-preboot",
              type: "leaf",
              surfaceId: canonicalId,
              tabSurfaceIds: [canonicalId, nameOnlyId, otherGatewayId],
            },
            previousTree: null,
            activeSurfaceId: canonicalId,
          },
        },
        surfaces: {
          ...baseState.surfaces,
          [legacyId]: {
            id: legacyId,
            kind: "extension",
            title: "sender",
            closePolicy: "close-region-if-last",
            regionAffinity: "main",
            extensionId: "lens.nexus",
            extensionSurfaceId: "nexus-side-chat",
            params: { mode: "session", target: "sender", agentId: "a_sender", sessionId: "s_1", gatewayUrl: A },
            chatBinding: legacyBinding,
          },
          [canonicalId]: {
            id: canonicalId,
            kind: "extension",
            title: "sender",
            closePolicy: "close-region-if-last",
            regionAffinity: "right",
            extensionId: "lens.nexus",
            extensionSurfaceId: "nexus-side-chat",
            params: { mode: "session", target: "sender", agentId: "a_sender", sessionId: "s_1", gatewayUrl: A },
            chatBinding: canonicalBinding,
          },
          [nameOnlyId]: {
            id: nameOnlyId,
            kind: "extension",
            title: "sender (legacy name-only)",
            closePolicy: "close-region-if-last",
            regionAffinity: "right",
            extensionId: "lens.nexus",
            extensionSurfaceId: "nexus-side-chat",
            params: { mode: "session", target: "sender" },
            chatBinding: nameOnlyBinding,
          },
          [otherGatewayId]: {
            id: otherGatewayId,
            kind: "extension",
            title: "sender (gateway B)",
            closePolicy: "close-region-if-last",
            regionAffinity: "right",
            extensionId: "lens.nexus",
            extensionSurfaceId: "nexus-side-chat",
            params: { mode: "session", target: "sender", agentId: "a_sender", sessionId: "s_1", gatewayUrl: otherGateway },
            chatBinding: otherGatewayBinding,
          },
        },
      }),
    );
    expect(preBootRestored).not.toBeNull();
    act(() => current().layout.restoreLayout(preBootRestored!));

    // Before Nexus activates, the legacy binding is not yet normalized.
    expect(current().layout.state.surfaces[legacyId]?.chatBinding?.target).toEqual(legacyBinding.target);
    expect(current().layout.state.surfaces[canonicalId]).toBeDefined();

    // Once Nexus activates and marks its resolver ready, the layout automatically
    // normalizes legacy bindings and collapses the duplicate in right.previousTree,
    // while keeping the name-only and gateway-B surfaces intact.
    await registerAndActivateNexus();
    await waitFor(() =>
      expect(current().layout.state.surfaces[legacyId]?.chatBinding?.target).toEqual(canonicalBinding.target),
    );
    expect(current().layout.state.surfaces[canonicalId]).toBeUndefined();
    expect(surfaceIdsInTree(current().layout.state.regions.main.tree)).toContain(legacyId);
    act(() => current().layout.restoreRegion("right"));
    expect(rightSideChats(current).sort()).toEqual([nameOnlyId, otherGatewayId].sort());
    expect(current().layout.state.surfaces[otherGatewayId]?.chatBinding?.target).toEqual({
      mode: "session",
      gatewayUrl: otherGateway,
      agentId: "a_sender",
      sessionId: "s_1",
    });
    expect(current().layout.state.surfaces[nameOnlyId]?.chatBinding?.target).toEqual({
      mode: "session",
      target: "sender",
    });
  });

  it("reveals and briefly highlights a moved main chat from Fleet and the Projects bar", async () => {
    await registerAndActivateNexus();
    registerDashboard();
    function ProjectRail() {
      const layout = useLayoutPort();
      const rail = useProjectRailAgentsChannels({
        projectId: PROJECT,
        links: LINKS,
        refreshLinks: () => undefined,
        isCurrent: () => true,
        home: { visibleLinkIds: [LINK.id], managerLinkId: null },
      });
      return <>
        {rail.header}{rail.body}
        <TiledLayout port={layout} renderSurface={(surface) => <div>{surface.title}</div>} />
      </>;
    }
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const { current, spies, dashboardId } = await mountOnDashboard(<ProjectRail />);
    const toasts = renderHook(useToasts);
    try {
      await waitFor(() =>
        expect(current().fleet.members.find((member) => member.label === "sender")).toMatchObject({ openable: true }),
      );
      pickFirstAgent(current);
      await waitFor(() => expect(rightSideChats(current)).toHaveLength(1));
      const [chatId] = rightSideChats(current);
      act(() => current().layout.moveSurface(chatId!, "main"));
      act(() => current().layout.focusSurface(dashboardId));
      expect(rightSideChats(current)).toEqual([]);
      const before = current().layout.state;
      expect(surfaceIdsInTree(before.regions.main.tree)).toContain(chatId);
      spies.to.mockClear();
      spies.record.mockClear();

      for (const reopen of [() => pickFirstAgent(current), () => fireEvent.click(screen.getByRole("button", { name: /^sender,/ }))]) {
        act(() => current().layout.focusSurface(dashboardId));
        reopen();
        expect(current().layout.state.activeSurfaceId).toBe(chatId);
        expect(current().layout.state.regions.main.activeSurfaceId).toBe(chatId);
        const frame = document.querySelector<HTMLElement>(`[data-surface-frame][data-surface-id="${chatId}"]`)!;
        expect(document.activeElement).toBe(frame);
        expect(frame.hasAttribute("data-surface-revealed")).toBe(true);
      }

      expect(toasts.result.current.filter((toast) =>
        toast.message.includes("could not open Agents and channels"),
      )).toEqual([]);
      expect(rightSideChats(current)).toEqual([]);
      expect(Object.keys(current().layout.state.surfaces)).toEqual(Object.keys(before.surfaces));
      expect(current().layout.state.surfaces[chatId!]).toEqual(before.surfaces[chatId!]);
      expect(spies.to).not.toHaveBeenCalled();
      await waitFor(() => expect(document.querySelector("[data-surface-revealed]")).toBeNull(), { timeout: 1200 });
    } finally {
      act(() => {
        for (const entry of toasts.result.current) {
          if (entry.message.includes("could not open Agents and channels")) dismissToast(entry.id);
        }
      });
      toasts.unmount();
      vi.unstubAllGlobals();
    }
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
      expect(current().fleet.members.find((member) => member.label === "sender")).toMatchObject({ openable: true }),
    );
    expect(current().fleet.members.map((member) => member.label)).toEqual(["sender"]);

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
      extensionSurfaceId: "nexus-conversation",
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

  it("opening the same agent or channel from Nexus rail, Project Fleet, corner button, pop-out, and dock-right is always ONE surface", async () => {
    await registerAndActivateNexus();
    registerDashboard();
    const integration = nexusIntegration();
    const nexusExt = listRegisteredExtensions().find((ext) => ext.id === "lens.nexus")!;
    const RailSection = nexusExt.rail[0]!.Render as ComponentType;

    const { current, dashboardId } = await mountOnDashboard(
      <div data-testid="test-workbench-harness">
        <div data-testid="nexus-rail-host">
          <RailSection />
        </div>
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
      </div>,
    );

    await waitFor(() =>
      expect(current().fleet.members.find((member) => member.label === "sender")).toMatchObject({ openable: true }),
    );
    const railHost = screen.getByTestId("nexus-rail-host");
    const railAgentButton = await within(railHost).findByRole("button", { name: /^sender/i });
    const railOpsButton = await within(railHost).findByRole("button", { name: /^#?\s*ops/i });

    const nexusChatSurfaces = () =>
      Object.values(current().layout.state.surfaces).filter(
        (s) => s.extensionId === "lens.nexus" && s.extensionSurfaceId === "nexus-conversation",
      );

    // 1. Open Developer from Nexus rail -> opens in main with canonical chatBinding.
    fireEvent.click(railAgentButton);
    await waitFor(() => expect(nexusChatSurfaces()).toHaveLength(1));
    const agentSurface = nexusChatSurfaces()[0]!;
    const agentSurfaceId = agentSurface.id;
    expect(agentSurface.chatBinding?.target).toEqual({
      mode: "session",
      gatewayUrl: A,
      agentId: "a_sender",
      sessionId: "s_1",
    });

    // 2. Focus dashboard, open Developer from Project Fleet -> reuses THE SAME surface, never duplicates.
    act(() => current().layout.focusSurface(dashboardId));
    pickFirstAgent(current);
    expect(nexusChatSurfaces()).toHaveLength(1);
    expect(current().layout.state.activeSurfaceId).toBe(agentSurfaceId);

    // 3. Navigate back to dashboard, capture corner button target, reopen via corner target -> STILL one surface.
    const cornerTarget = captureLastChatTarget({
      activeSurface: current().layout.state.surfaces[agentSurfaceId] ?? null,
      activeContribution: null,
      activeChatSessionId: null,
      activeSessionTitle: null,
      activeProfileName: "Default",
    });
    expect(cornerTarget?.kind).toBe("surface");
    act(() => {
      current().navigation.to({
        kind: "extension-surface",
        extensionId: "lens.projects-test",
        extensionSurfaceId: "projects-dashboard",
        params: { projectId: PROJECT },
      });
    });
    expect(current().layout.state.activeSurfaceId).toBe(dashboardId);
    if (cornerTarget?.kind === "surface") {
      act(() => {
        current().navigation.to({
          kind: "extension-surface",
          extensionId: cornerTarget.surfaceTarget.surface.extensionId!,
          extensionSurfaceId: cornerTarget.surfaceTarget.surface.extensionSurfaceId!,
          params: (cornerTarget.surfaceTarget.surface.params ?? {}) as Record<
            string,
            string | number | boolean
          >,
          ...(cornerTarget.surfaceTarget.surface.chatBinding
            ? { chatBinding: cornerTarget.surfaceTarget.surface.chatBinding }
            : {}),
        });
      });
    }
    expect(nexusChatSurfaces()).toHaveLength(1);
    expect(current().layout.state.activeSurfaceId).toBe(agentSurfaceId);

    // 4. Float (pop-out) Developer, then trigger Nexus rail open again -> zero duplicates.
    // (was: docks into main): the open chat is focused where it lives, in its float.
    act(() => current().layout.floatSurface(agentSurfaceId));
    expect(current().layout.state.floating.map((f) => f.ref.surfaceId)).toContain(agentSurfaceId);
    fireEvent.click(railAgentButton);
    expect(nexusChatSurfaces()).toHaveLength(1);
    expect(current().layout.state.floating.map((f) => f.ref.surfaceId)).toEqual([agentSurfaceId]);
    // Dock it back into main by hand for the next step.
    const floatOverlay = current().layout.state.floating.find((f) => f.ref.surfaceId === agentSurfaceId)!;
    act(() => current().layout.dockFloatingSurface(floatOverlay.id, "main"));
    expect(surfaceIdsInTree(current().layout.state.regions.main.tree)).toContain(agentSurfaceId);

    // 5. Float again and dock-right from floating, then trigger Project Fleet + Nexus rail -> STILL one surface.
    act(() => current().layout.floatSurface(agentSurfaceId));
    const agentOverlay = current().layout.state.floating.find((f) => f.ref.surfaceId === agentSurfaceId)!;
    act(() => current().layout.dockFloatingSurface(agentOverlay.id, "right"));
    expect(rightSideChats(current)).toEqual([agentSurfaceId]);
    act(() => current().layout.focusSurface(dashboardId));
    pickFirstAgent(current);
    expect(nexusChatSurfaces()).toHaveLength(1);
    expect(current().layout.state.activeSurfaceId).toBe(agentSurfaceId);
    act(() => current().layout.focusSurface(dashboardId));
    fireEvent.click(railAgentButton);
    // (was: moved back into main): focused where it lives, in the right rail.
    expect(nexusChatSurfaces().map((s) => s.id)).toEqual([agentSurfaceId]);
    expect(rightSideChats(current)).toEqual([agentSurfaceId]);
    expect(surfaceIdsInTree(current().layout.state.regions.main.tree)).not.toContain(agentSurfaceId);

    // 6. Repeat across Nexus rail -> Project Fleet -> pop-out -> dock-right for channel #ops.
    act(() => current().layout.focusSurface(dashboardId));
    fireEvent.click(railOpsButton);
    await waitFor(() => expect(nexusChatSurfaces()).toHaveLength(2));
    const opsSurface = nexusChatSurfaces().find((s) => s.id !== agentSurfaceId)!;
    const opsId = opsSurface.id;
    expect(opsSurface.chatBinding?.target).toEqual({
      mode: "thread",
      gatewayUrl: A,
      target: "ops",
    });

    act(() => current().layout.focusSurface(dashboardId));
    fireEvent.click(screen.getByRole("button", { name: "#ops, 1 member" }));
    expect(nexusChatSurfaces()).toHaveLength(2);
    expect(current().layout.state.activeSurfaceId).toBe(opsId);

    act(() => current().layout.floatSurface(opsId));
    fireEvent.click(railOpsButton);
    expect(nexusChatSurfaces()).toHaveLength(2);
    expect(current().layout.state.floating.map((f) => f.ref.surfaceId)).toContain(opsId);

    const opsOverlay = current().layout.state.floating.find((f) => f.ref.surfaceId === opsId)!;
    act(() => current().layout.dockFloatingSurface(opsOverlay.id, "right"));
    // (was: only #ops in the rail): Developer stayed in the rail where step 5 focused it.
    expect(rightSideChats(current).sort()).toEqual([agentSurfaceId, opsId].sort());
    expect(nexusChatSurfaces().map((s) => s.id).sort()).toEqual([agentSurfaceId, opsId].sort());
  });

  it("loads a legacy saved nexus-side-chat without chatBinding as nexus-conversation and deduplicates against newly opened entries", async () => {
    await registerAndActivateNexus();
    registerDashboard();
    const { current, dashboardId } = await mountOnDashboard();
    await waitFor(() =>
      expect(current().fleet.members.find((member) => member.label === "sender")).toMatchObject({ openable: true }),
    );

    const legacyId = "extension:lens.nexus:nexus-side-chat:right|no-binding";
    const baseState = current().layout.state;
    const restoredSnapshot = deserializeLayout(
      serializeLayout({
        ...baseState,
        regions: {
          ...baseState.regions,
          right: {
            ...baseState.regions.right,
            mode: "open",
            tree: { id: "legacy-right-nobinding", type: "leaf", surfaceId: legacyId },
            previousTree: null,
            activeSurfaceId: legacyId,
          },
        },
        surfaces: {
          ...baseState.surfaces,
          [legacyId]: {
            id: legacyId,
            kind: "extension",
            title: "sender",
            closePolicy: "close-region-if-last",
            regionAffinity: "right",
            extensionId: "lens.nexus",
            extensionSurfaceId: "nexus-side-chat",
            params: { mode: "session", target: "sender", agentId: "a_sender", sessionId: "s_1", gatewayUrl: A },
          },
        },
      }),
    );
    expect(restoredSnapshot).not.toBeNull();

    act(() => current().layout.restoreLayout(restoredSnapshot!));
    expect(current().layout.state.surfaces[legacyId]?.extensionSurfaceId).toBe("nexus-conversation");
    expect(current().layout.state.surfaces[legacyId]?.chatBinding?.target).toEqual({
      mode: "session",
      gatewayUrl: A,
      agentId: "a_sender",
      sessionId: "s_1",
    });

    // Opening Developer from Project Fleet reuses the migrated surface rather than creating a second one.
    act(() => current().layout.focusSurface(dashboardId));
    pickFirstAgent(current);
    expect(rightSideChats(current)).toEqual([legacyId]);
    expect(current().layout.state.activeSurfaceId).toBe(legacyId);
  });
});
