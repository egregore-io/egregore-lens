// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSurfaceStateStore,
  type SurfaceStateStore,
} from "@/stores/workbench/engine/surfaceStateSlice";
import {
  createDefaultLayout,
  createIdFactory,
  type SurfaceInstance,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";

vi.mock("@/ports/usage/UsagePort", () => ({
  useUsage: () => ({ accounts: [], warn: 40, alert: 15, loading: false, error: null }),
}));

vi.mock("@/lib/buildFeatures", () => ({ egregoreChatEnabled: true, paneSplittingEnabled: true }));
vi.mock("@/ports/comments/runtimeCommentsPort", () => ({ useRuntimeCommentsPort: () => null }));

const {
  mockGetProject,
  mockListSessions,
  mockListProjects,
  mockReadProjectDoc,
  mockIndexProjectDocs,
  mockListProjectDocs,
  mockUpdateParams,
  mockOpenSurface,
  mockRecord,
  mockTo,
  runtimeStub,
} = vi.hoisted(() => ({
  mockGetProject: vi.fn(),
  mockListSessions: vi.fn(),
  mockListProjects: vi.fn(),
  mockReadProjectDoc: vi.fn(),
  mockIndexProjectDocs: vi.fn(),
  mockListProjectDocs: vi.fn(),
  mockUpdateParams: vi.fn(),
  mockOpenSurface: vi.fn(),
  mockRecord: vi.fn(),
  mockTo: vi.fn(),
  runtimeStub: { current: null as unknown },
}));

vi.mock("@/runtime", () => {
  const getRuntime = () => {
    runtimeStub.current ??= {
      sessions: { list: mockListSessions },
      projects: {
        list: mockListProjects,
        get: mockGetProject,
        addResource: vi.fn(),
        removeResource: vi.fn(),
        linkFolder: vi.fn(),
        addScopedRuntimeLink: vi.fn(),
        removeScopedRuntimeLink: vi.fn(),
        statusDigest: vi.fn(async () => null),
        listActivity: vi.fn(async () => ({
          items: [],
          has_more: false,
          next_cursor: null,
          actors: [],
          kinds: [],
        })),
        gitChanges: vi.fn(async () => ({ files: [] })),
        readDashboardLayout: vi.fn(async () => null),
        writeDashboardLayout: vi.fn(async () => null),
        readAppearance: vi.fn(async () => null),
        writeAppearance: vi.fn(async () => null),
        readTheme: vi.fn(async () => null),
        writeTheme: vi.fn(async () => null),
        listDecisions: vi.fn(async () => ({ decisions: [] })),
        listActionItems: vi.fn(async () => ({ items: [] })),
        listNerveCatalogue: vi.fn(async () => ({ sections: [], templates: [] })),
        listNerveReadPages: vi.fn(async () => ({ receipts: {} })),
        listReadReceipts: vi.fn(async () => ({ receipts: {} })),
        getManager: vi.fn(async (project_id: string) => ({
          project_id,
          status: "unset",
          revision: 0,
          link_set: [],
          link: null,
          vacated_from_row_id: null,
        })),
        setManager: vi.fn(),
        clearManager: vi.fn(),
      },
      windows: { pickFolderPath: vi.fn(async () => undefined) },
    };
    return runtimeStub.current;
  };
  return {
    useLensRuntime: getRuntime,
    getLensRuntime: getRuntime,
    useLensRuntimeOptional: () => null,
    lensRuntimeVisit: () => 0,
  };
});

vi.mock("@/ui/extensions/host", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/ui/extensions/host")>();
  return {
    ...original,
    useWaitingAgentRequests: () => [],
    indexProjectDocs: (...args: unknown[]) => mockIndexProjectDocs(...args),
    listProjectDocs: (...args: unknown[]) => mockListProjectDocs(...args),
    readProjectDoc: (...args: unknown[]) => mockReadProjectDoc(...args),
    getProjectPlanComments: vi.fn(async () => ({
      project_id: "proj-lens",
      slug: "",
      round: 1,
      open_count: 0,
      comments: [],
    })),
    readProjectDecisionBacklinks: vi.fn(async (projectId: string) => ({
      project_id: projectId,
      backlinks: {},
    })),
    useOpenExtensionSurface: () => mockOpenSurface,
    useOpenTaskTabReplacing: () => vi.fn(),
    useNavigation: () => ({
      to: mockTo,
      record: mockRecord,
      back: vi.fn(),
      forward: vi.fn(),
      canBack: false,
      canForward: false,
    }),
  };
});

import { ProjectsDashboardSurface } from "./ProjectsDashboardSurface";
import { ProjectDocumentSurface } from "../project-wiki/ProjectDocumentSurface";
import { resetProjectsDashboardPlaceForTests } from "./projectsDashboardNavigation";

function makePlanMarkdown(title: string, finalHeading: string, finalBody: string): string {
  return [
    `# ${title}`,
    "## 1. Context",
    "Initial section narrative. ".repeat(220),
    "## 2. Scope",
    "Scope details for section two.",
    "## 3. Architecture",
    "Architecture details for section three.",
    "## 4. Rollout",
    "Rollout details for section four.",
    "## 5. Risks",
    "Risks details for section five.",
    "## 6. Verification",
    "Verification details for section six.",
    `## ${finalHeading}`,
    finalBody,
  ].join("\n\n");
}

function makeDoc(
  projectId: string,
  kind: "plans" | "docs" | "reports",
  slug: string,
  title: string,
  content: string,
) {
  return {
    project_id: projectId,
    kind,
    slug,
    title,
    path: `/nerve/${projectId}/${kind}/${slug}.md`,
    section: kind,
    status: "active",
    content,
    body: content,
    frontmatter: {},
    sha256: `sha-${slug}`,
    updated_at: 1000,
    wikilinks: [],
    depends_on: [],
    related: [],
  };
}

function layoutWith(...surfaces: SurfaceInstance[]): WorkbenchLayoutState {
  const layout = createDefaultLayout(createIdFactory());
  return {
    ...layout,
    surfaces: Object.fromEntries(surfaces.map((entry) => [entry.id, entry])),
  };
}

function makeSurfaceInstanceStateContract(store: SurfaceStateStore, surfaceId: string) {
  return {
    get snapshot() {
      return store.getState().records[surfaceId]?.snapshot ?? {};
    },
    patch(patch: Record<string, unknown>) {
      store.getState().patch(surfaceId, patch as never);
    },
    reset() {
      store.getState().reset(surfaceId);
    },
  };
}

function makeDashboardSurface(id: string, projectId: string, regionAffinity: "main" | "right" = "main"): SurfaceInstance {
  return {
    id,
    kind: "extension",
    extensionId: "lens.projects",
    extensionSurfaceId: "projects-dashboard",
    title: "Control Center",
    closePolicy: "close-region-if-last",
    regionAffinity,
    params: { projectId },
  };
}

function makeDocSurface(
  id: string,
  projectId: string,
  kind: "plans" | "docs" | "reports",
  slug: string,
): SurfaceInstance {
  return {
    id,
    kind: "extension",
    extensionId: "lens.projects",
    extensionSurfaceId: "project-document",
    title: slug,
    closePolicy: "close-region-if-last",
    regionAffinity: "right",
    params: { projectId, kind, slug },
  };
}

const SAVED_PLAN_CONTENT = makePlanMarkdown(
  "T-605 Video editing plugin plan",
  "7. Open questions for Host",
  "Decisions awaiting Host on video timeline architecture.",
);
const PLAN_ALPHA_CONTENT = makePlanMarkdown(
  "Alpha sync plan",
  "7. Open questions for Alpha",
  "Alpha specific decision points.",
);
const SAVED_PLAN_DOC = makeDoc(
  "proj-lens",
  "plans",
  "video-editing-plugin-plan",
  "T-605 Video editing plugin plan",
  SAVED_PLAN_CONTENT,
);
const DOC_ALPHA = makeDoc(
  "proj-nexus",
  "plans",
  "alpha-sync-plan",
  "Alpha sync plan",
  PLAN_ALPHA_CONTENT,
);

describe("Restore open Nerve Center document and section after Lens restart", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetProjectsDashboardPlaceForTests();
    mockListSessions.mockResolvedValue({ sessions: [] });
    mockListProjects.mockResolvedValue({
      projects: [
        { id: "proj-lens", name: "Lens" },
        { id: "proj-nexus", name: "Nexus" },
      ],
    });
    mockGetProject.mockImplementation(async (id: string) => ({
      project: {
        id,
        name: id === "proj-lens" ? "Lens" : "Nexus",
        color: "",
        purpose: "",
        description: "",
        trust_policy: { default_resource_trust: "trusted" },
      },
      resources: [],
      runtime_links: [],
      sessions: [],
    }));
    mockIndexProjectDocs.mockImplementation(async (projectId: string) => {
      if (projectId === "proj-lens") {
        return {
          project_id: "proj-lens",
          nerve_root: "/nerve/proj-lens",
          kinds: [
            {
              kind: "plans",
              docs: [
                {
                  kind: "plans",
                  slug: SAVED_PLAN_DOC.slug,
                  title: SAVED_PLAN_DOC.title,
                  path: SAVED_PLAN_DOC.path,
                  section: "plans",
                  status: "active",
                  updated_at: 1000,
                },
              ],
            },
          ],
          total: 1,
        };
      }
      return {
        project_id: projectId,
        nerve_root: `/nerve/${projectId}`,
        kinds: [
          {
            kind: "plans",
            docs: [
              {
                kind: "plans",
                slug: DOC_ALPHA.slug,
                title: DOC_ALPHA.title,
                path: DOC_ALPHA.path,
                section: "plans",
                status: "active",
                updated_at: 1000,
              },
            ],
          },
        ],
        total: 1,
      };
    });
    mockListProjectDocs.mockResolvedValue({ docs: [] });
    mockReadProjectDoc.mockImplementation(async (projectId: string, kind: string, slug: string) => {
      if (projectId === "proj-lens" && kind === "plans" && slug === SAVED_PLAN_DOC.slug) {
        return SAVED_PLAN_DOC;
      }
      if (projectId === "proj-nexus" && kind === "plans" && slug === DOC_ALPHA.slug) {
        return DOC_ALPHA;
      }
      throw new Error(`project document not found: ${kind}/${slug}`);
    });
  });

  afterEach(() => {
    cleanup();
  });

  function renderDashboard(store: SurfaceStateStore, surface: SurfaceInstance) {
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    const projectId = String(surface.params?.projectId ?? "");
    return (
      <section aria-label={surface.id}>
        <Surface
          contract={{
            instanceState: makeSurfaceInstanceStateContract(store, surface.id),
            identity: { surfaceId: surface.id, kind: "extension" },
            actions: { updateParams: mockUpdateParams },
            bus: { subscribe: vi.fn(() => vi.fn()) },
            capabilities: {
              layout: { available: true, openSurface: mockOpenSurface },
              project: { available: true, projectId },
              session: { available: false },
            },
            params: { projectId },
          }}
          extension={{ id: "lens.projects" }}
          pane={{ id: surface.id, params: { projectId } }}
          updateParams={mockUpdateParams}
        />
      </section>
    );
  }

  function renderDocTab(store: SurfaceStateStore, surface: SurfaceInstance) {
    const Surface = ProjectDocumentSurface as React.ComponentType<any>;
    return (
      <section aria-label={surface.id}>
        <Surface
          contract={{
            title: surface.title,
            instanceState: makeSurfaceInstanceStateContract(store, surface.id),
            identity: { surfaceId: surface.id, kind: "extension" },
            actions: { updateParams: mockUpdateParams },
            bus: { subscribe: vi.fn(() => vi.fn()) },
            capabilities: {
              layout: { available: true, openSurface: mockOpenSurface },
              project: { available: false },
              session: { available: false },
            },
            params: surface.params,
          }}
          extension={{ id: "lens.projects" }}
          pane={{ id: surface.id, params: surface.params }}
          updateParams={mockUpdateParams}
        />
      </section>
    );
  }

  it("restores a single pane to the open Nerve Center plan in Sectioned mode at section 7 across restart", async () => {
    const dash = makeDashboardSurface("dash-lens", "proj-lens", "main");
    const storeBefore = createSurfaceStateStore();
    storeBefore.getState().reconcile(layoutWith(dash), () => null);
    // Start directly on the Nerve Center document as if opened by the user.
    storeBefore.getState().patch("dash-lens", {
      dashboardPlace: {
        projectId: "proj-lens",
        tab: "nerve-center",
        section: "plans",
        page: `plans:${SAVED_PLAN_DOC.slug}`,
      },
    });

    const first = render(renderDashboard(storeBefore, dash));
    const toc = await screen.findByRole("navigation", { name: "Table of Contents" });
    fireEvent.click(within(toc).getByTitle("7. Open questions for Host"));
    expect(await screen.findByText(/Decisions awaiting Host on video timeline architecture/)).toBeTruthy();
    expect(screen.queryByText(/Initial section narrative/)).toBeNull();

    // Persist snapshots (simulating Lens shutdown) and boot a brand-new store (relaunch).
    const serialized = storeBefore.getState().serializePersistedSnapshots();
    first.unmount();

    const storeAfter = createSurfaceStateStore();
    storeAfter.getState().loadPersistedSnapshots(serialized);
    storeAfter.getState().reconcile(layoutWith(dash), () => null);

    render(renderDashboard(storeAfter, dash));
    expect(await screen.findByText(/Decisions awaiting Host on video timeline architecture/)).toBeTruthy();
    expect(screen.queryByText(/Initial section narrative/)).toBeNull();
    const modes = within(screen.getByRole("group", { name: "Reading mode" }));
    expect(modes.getByRole("button", { name: "Sectioned", pressed: true })).toBeTruthy();
    const restoredToc = within(screen.getByRole("navigation", { name: "Table of Contents" }));
    expect(restoredToc.getByTitle("7. Open questions for Host").getAttribute("aria-current")).toBe("location");
  });

  it("restores multiple panes independently across restart (two Control Center panes + standalone document tab)", async () => {
    const dashLens = makeDashboardSurface("dash-lens", "proj-lens", "main");
    const dashNexus = makeDashboardSurface("dash-nexus", "proj-nexus", "right");
    const docTab = makeDocSurface("doc-plan-tab", "proj-lens", "plans", SAVED_PLAN_DOC.slug);

    const storeBefore = createSurfaceStateStore();
    storeBefore.getState().reconcile(layoutWith(dashLens, dashNexus, docTab), () => null);
    storeBefore.getState().patch("dash-lens", {
      dashboardPlace: {
        projectId: "proj-lens",
        tab: "nerve-center",
        page: `plans:${SAVED_PLAN_DOC.slug}`,
      },
    });
    storeBefore.getState().patch("dash-nexus", {
      dashboardPlace: {
        projectId: "proj-nexus",
        tab: "nerve-center",
        page: `plans:${DOC_ALPHA.slug}`,
      },
    });

    const first = render(
      <>
        {renderDashboard(storeBefore, dashLens)}
        {renderDashboard(storeBefore, dashNexus)}
        {renderDocTab(storeBefore, docTab)}
      </>,
    );

    // Pane 1 (dash-lens): Sectioned mode at Section 7.
    const pane1 = screen.getByRole("region", { name: "dash-lens" });
    const toc1 = await within(pane1).findByRole("navigation", { name: "Table of Contents" });
    fireEvent.click(within(toc1).getByTitle("7. Open questions for Host"));
    expect(await within(pane1).findByText(/Decisions awaiting Host on video timeline architecture/)).toBeTruthy();

    // Pane 2 (dash-nexus): Continuous mode at Section 2.
    const pane2 = screen.getByRole("region", { name: "dash-nexus" });
    const toc2 = await within(pane2).findByRole("navigation", { name: "Table of Contents" });
    fireEvent.click(within(toc2).getByTitle("2. Scope"));
    fireEvent.click(within(within(pane2).getByRole("group", { name: "Reading mode" })).getByText("Continuous"));
    expect(within(pane2).getByText(/Alpha specific decision points/)).toBeTruthy();

    // Pane 3 (standalone doc-tab): Sectioned mode at Section 3.
    const pane3 = screen.getByRole("region", { name: "doc-plan-tab" });
    const toc3 = await within(pane3).findByRole("navigation", { name: "Table of Contents" });
    fireEvent.click(within(toc3).getByTitle("3. Architecture"));
    expect(await within(pane3).findByText(/Architecture details for section three/)).toBeTruthy();

    // Serialize and relaunch all 3 panes into a fresh store.
    const serialized = storeBefore.getState().serializePersistedSnapshots();
    first.unmount();

    const storeAfter = createSurfaceStateStore();
    storeAfter.getState().loadPersistedSnapshots(serialized);
    storeAfter.getState().reconcile(layoutWith(dashLens, dashNexus, docTab), () => null);

    render(
      <>
        {renderDashboard(storeAfter, dashLens)}
        {renderDashboard(storeAfter, dashNexus)}
        {renderDocTab(storeAfter, docTab)}
      </>,
    );

    const restored1 = screen.getByRole("region", { name: "dash-lens" });
    expect(await within(restored1).findByText(/Decisions awaiting Host on video timeline architecture/)).toBeTruthy();
    expect(within(restored1).queryByText(/Initial section narrative/)).toBeNull();

    const restored2 = screen.getByRole("region", { name: "dash-nexus" });
    await within(restored2).findByText(/Alpha specific decision points/);
    expect(
      within(within(restored2).getByRole("group", { name: "Reading mode" }))
        .getByRole("button", { name: "Continuous", pressed: true }),
    ).toBeTruthy();
    expect(
      within(within(restored2).getByRole("navigation", { name: "Table of Contents" }))
        .getByTitle("2. Scope")
        .getAttribute("aria-current"),
    ).toBe("location");

    const restored3 = screen.getByRole("region", { name: "doc-plan-tab" });
    expect(await within(restored3).findByText(/Architecture details for section three/)).toBeTruthy();
    expect(within(restored3).queryByText(/Decisions awaiting Host on video timeline architecture/)).toBeNull();
  });

  it("falls back cleanly to Nerve Center and evicts stale persisted state when a restored document is missing", async () => {
    const dash = makeDashboardSurface("dash-lens", "proj-lens", "main");
    const storeBefore = createSurfaceStateStore();
    storeBefore.getState().reconcile(layoutWith(dash), () => null);
    storeBefore.getState().patch("dash-lens", {
      dashboardPlace: {
        projectId: "proj-lens",
        tab: "nerve-center",
        section: "plans",
        page: "plans:deleted-plan-slug",
      },
      documentReader: {
        projectId: "proj-lens",
        kind: "plans",
        slug: "deleted-plan-slug",
        sectioned: true,
        chapterId: "7-open-questions-for-host",
      },
    });
    const serialized = storeBefore.getState().serializePersistedSnapshots();

    // Relaunch after the document was deleted.
    const storeAfter = createSurfaceStateStore();
    storeAfter.getState().loadPersistedSnapshots(serialized);
    storeAfter.getState().reconcile(layoutWith(dash), () => null);

    render(renderDashboard(storeAfter, dash));

    // Automatically falls back to Nerve Center (keeping tab + section) and clears missing page/reader.
    await waitFor(() => {
      const snap = storeAfter.getState().records["dash-lens"]?.snapshot as Record<string, unknown>;
      expect(snap.documentReader).toBeNull();
      expect(snap.dashboardPlace).toEqual({
        projectId: "proj-lens",
        tab: "nerve-center",
        section: "plans",
      });
    });
    const nerveTab = await screen.findByRole("tab", { name: "Nerve Center" });
    expect(nerveTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByText(/project document not found/i)).toBeNull();
  });
});
