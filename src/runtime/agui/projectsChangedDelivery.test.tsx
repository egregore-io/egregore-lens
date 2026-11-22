// @vitest-environment jsdom
// End-to-end delivery of a project change into the project Fleet, through the
// REAL path: the backend's `emit_change` sends `projects_changed` only as an
// AG-UI CUSTOM event on the global `agui` channel (an SSE-style "data: {...}"
// string, exactly as the Electron preload hands it over). The app's one global
// AG-UI consumer must decode it and the Fleet must re-read the project's links.
// The runtime's `events.subscribe` is the production one, so a listener on a
// dedicated "projects_changed" channel receives nothing here, as in the app.
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectFleetSource, ProjectIntegrationRuntimeLink } from "@/ports";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import { LensRuntimeProvider } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import { subscribe as productionSubscribe } from "../implementations/tauriDomains";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { useProjectLinkedFleetForProject } from "@/ui/extensions/projects-dashboard/useProjectLinkedFleet";

const { registry, navigate } = vi.hoisted(() => ({
  registry: { integrations: [] as unknown[] },
  navigate: vi.fn(),
}));

// Registry and navigation are not part of the delivery path under test.
vi.mock("@/ui/extensions/host", () => ({
  listRegisteredProjectIntegrations: () => registry.integrations,
  registeredExtensionsRevision: () => 0,
  subscribeRegisteredExtensions: () => () => undefined,
  useNavigation: () => ({ to: navigate }),
}));

type Handler = (payload: unknown) => void;
const channels = new Map<string, Set<Handler>>();

function installElectronBridge() {
  window.lensElectron = {
    on: (event: string, handler: Handler) => {
      const set = channels.get(event) ?? new Set<Handler>();
      set.add(handler);
      channels.set(event, set);
      return () => set.delete(handler);
    },
  } as unknown as NonNullable<Window["lensElectron"]>;
}

/** What the backend sends: one AG-UI CUSTOM frame on the global channel. */
function emitBackendChange(name: string, value: Record<string, unknown>) {
  const frame = `data: ${JSON.stringify({ type: "CUSTOM", name, value })}\n\n`;
  act(() => {
    for (const handler of channels.get("agui") ?? []) handler(frame);
  });
}

function link(id: string, overrides: Partial<ProjectRuntimeLink> = {}): ProjectRuntimeLink {
  return {
    id,
    project_id: "p1",
    kind: "nexus-agent",
    source: "http://127.0.0.1:7777",
    target_id: `a_${id}`,
    role: "related",
    created_at: 1,
    updated_at: 1,
    metadata: { label: id },
    provider_id: "lens.nexus",
    integration_id: "nexus",
    ...overrides,
  };
}

const source: ProjectFleetSource = {
  getSnapshot: (links: readonly ProjectIntegrationRuntimeLink[]) =>
    links.map((item) => ({ linkId: item.id, label: `${item.id} live`, state: "online" as const })),
  subscribe: () => () => undefined,
  refresh: async (links) => source.getSnapshot(links),
};

let stored: ProjectRuntimeLink[] = [];
const get = vi.fn(async (projectId: string) => ({
  project: { id: projectId },
  runtime_links: stored.filter((item) => item.project_id === projectId),
  sessions: [],
  resources: [],
}));

function Fleet({ projectId }: { projectId: string }) {
  useGlobalAguiBridge();
  const fleet = useProjectLinkedFleetForProject(projectId);
  return (
    <ul aria-label="fleet">
      {fleet.members.map((member) => (
        <li key={member.id}>{member.label}</li>
      ))}
    </ul>
  );
}

function mount(projectId = "p1") {
  const base = createTestRuntime();
  const runtime = createTestRuntime({
    events: { ...base.events, subscribe: productionSubscribe },
    projects: { get } as unknown as ReturnType<typeof createTestRuntime>["projects"],
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
  );
  return render(<Fleet projectId={projectId} />, { wrapper });
}

beforeEach(() => {
  channels.clear();
  stored = [];
  get.mockClear();
  installElectronBridge();
  registry.integrations = [
    {
      extension: { id: "lens.nexus", name: "Nexus" },
      integration: {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Agents and channels",
        goToLabel: "Open",
        fleetDeclaration: { kinds: ["nexus-agent"], label: "Nexus agent" },
        fleet: source,
        Render: () => null,
        open: () => ({ extensionId: "lens.nexus", surfaceId: "nexus", params: {} }),
      },
    },
  ];
});
afterEach(() => {
  cleanup();
  delete window.lensElectron;
});

function labels() {
  return screen.queryAllByRole("listitem").map((item) => item.textContent);
}

it("shows a link added through the panel once the backend's projects_changed arrives", async () => {
  mount();
  await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
  expect(labels()).toEqual([]);

  stored = [link("l1")];
  emitBackendChange("projects_changed", { id: "p1", runtime_link_added: "l1" });
  await waitFor(() => expect(labels()).toEqual(["l1 live"]));
});

it("drops a link removed through the panel once projects_changed arrives", async () => {
  stored = [link("l1")];
  mount();
  await waitFor(() => expect(labels()).toEqual(["l1 live"]));

  stored = [];
  emitBackendChange("projects_changed", { id: "p1", runtime_link_removed: "l1" });
  await waitFor(() => expect(labels()).toEqual([]));
});

it("shows a trusted-path (unstamped) link added by another surface", async () => {
  mount();
  await waitFor(() => expect(get).toHaveBeenCalledTimes(1));

  stored = [link("l2", { provider_id: null, integration_id: null })];
  emitBackendChange("projects_changed", { id: "p1", runtime_link_added: "l2" });
  await waitFor(() => expect(labels()).toEqual(["l2 live"]));
});

it("does not re-read for another project's change", async () => {
  mount();
  await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
  emitBackendChange("projects_changed", { id: "p2", runtime_link_added: "x" });
  await act(async () => {});
  expect(get).toHaveBeenCalledTimes(1);
});
