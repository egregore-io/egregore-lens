// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionSurfaceRenderProps, ProjectDoc, ProjectDocSummary } from "@/ui/extensions/host";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";

const {
  listProjectDocsMock,
  indexProjectDocsMock,
  readProjectDocMock,
  promoteProjectDocMock,
  getProjectPlanCommentsMock,
  readProjectSectionsMock,
  listProjectPageTemplatesMock,
  listProjectPageReadsMock,
} = vi.hoisted(() => ({
  listProjectDocsMock: vi.fn(),
  indexProjectDocsMock: vi.fn(),
  readProjectDocMock: vi.fn(),
  promoteProjectDocMock: vi.fn(),
  getProjectPlanCommentsMock: vi.fn(),
  readProjectSectionsMock: vi.fn(),
  listProjectPageTemplatesMock: vi.fn(),
  listProjectPageReadsMock: vi.fn(),
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ui/extensions/host")>();
  return {
    ...actual,
    listProjectDocs: listProjectDocsMock,
    indexProjectDocs: indexProjectDocsMock,
    readProjectDoc: readProjectDocMock,
    promoteProjectDoc: promoteProjectDocMock,
    getProjectPlanComments: getProjectPlanCommentsMock,
    readProjectSections: readProjectSectionsMock,
    listProjectPageTemplates: listProjectPageTemplatesMock,
    listProjectPageReads: listProjectPageReadsMock,
    useOpenTaskTabOptional: () => undefined,
    useDocumentNoteMentions: () => ({ control: null, capture: () => async () => null }),
    openReferenceOverlay: () => false,
    surfaceUserActionError: vi.fn(),
  };
});

import { resetNerveIndexForTests, useProjectNerveIndex } from "./nerveIndex";
import { ProjectWikiSurface } from "./ProjectWikiSurface";
import { InboxArrivals } from "./ProjectSectionPage";
import { ProjectDocumentPane } from "./ProjectDocumentSurface";
import { createNerveHomeApi, NerveHomeApiProvider, useNerveCatalogue, useNerveReadReceipts } from "./nerveHomeApi";
import { PageDraftsProvider } from "./pageDrafts";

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

function emitBackendChange(name: string, value: Record<string, unknown>) {
  const frame = `data: ${JSON.stringify({ type: "CUSTOM", name, value })}\n\n`;
  act(() => {
    for (const handler of channels.get("agui") ?? []) handler(frame);
  });
}

function summary(kind: "plans" | "docs" | "reports" | "inbox", slug: string, title: string, sha256 = "sha1"): ProjectDocSummary {
  return {
    project_id: "p1",
    kind,
    slug,
    title,
    status: "final",
    importance: "normal",
    updated_at: 1_700_000_000_000,
    path: `/home/p1/${kind}/${slug}.md`,
    wikilinks: [],
    metadata: {},
    section: kind === "docs" ? "documents" : kind,
    sha256,
  };
}

function fullDoc(slug: string, title: string, content: string, sha256: string): ProjectDoc {
  return {
    ...summary("reports", slug, title, sha256),
    content,
    body: content,
  };
}

function Bridge() {
  useGlobalAguiBridge();
  return null;
}

describe("Nerve Center live refresh on agent page saves", () => {
  beforeEach(() => {
    channels.clear();
    installElectronBridge();
    resetNerveIndexForTests();
    listProjectDocsMock.mockReset();
    indexProjectDocsMock.mockReset();
    readProjectDocMock.mockReset();
    promoteProjectDocMock.mockReset();
    getProjectPlanCommentsMock.mockReset();
    readProjectSectionsMock.mockReset();
    listProjectPageTemplatesMock.mockReset();
    listProjectPageReadsMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    resetNerveIndexForTests();
    delete window.lensElectron;
  });

  it("refreshes nerveIndex on backend projects_changed (doc_kind, sections, and reconnect resync)", async () => {
    let reports: ProjectDocSummary[] = [];
    listProjectDocsMock.mockImplementation(async (project_id: string, kind: string) => ({
      project_id,
      kind,
      docs: kind === "reports" ? reports : [],
    }));

    render(<Bridge />);
    const { result } = renderHook(() => useProjectNerveIndex("p1"));
    await waitFor(() => expect(result.current.total).toBe(0));
    expect(result.current.kinds.find((k) => k.kind === "reports")?.docs).toEqual([]);

    reports = [
      summary("reports", "rca-one", "RCA one"),
      summary("reports", "rca-two", "RCA two"),
    ];
    emitBackendChange("projects_changed", {
      id: "p1",
      doc_kind: "reports",
      slug: "rca-two",
      page_saved: true,
    });
    await waitFor(() => expect(result.current.kinds.find((k) => k.kind === "reports")?.docs).toHaveLength(2));
    expect(result.current.total).toBe(2);

    reports = [...reports, summary("reports", "rca-three", "RCA three")];
    emitBackendChange("projects_changed", { resync: true, reason: "reset" });
    await waitFor(() => expect(result.current.kinds.find((k) => k.kind === "reports")?.docs).toHaveLength(3));
  });

  it("refreshes an open ProjectWikiSurface without reload when an agent saves a report", async () => {
    let reports: ProjectDocSummary[] = [];
    indexProjectDocsMock.mockResolvedValue({
      project_id: "p1",
      generated_at: 1,
      plans: [],
      by_category: {},
      by_repo: {},
      links: [],
    });
    listProjectDocsMock.mockImplementation(async (project_id: string, kind: string) => ({
      project_id,
      kind,
      docs: kind === "reports" ? reports : [],
    }));

    const contract = {
      identity: { surfaceId: "s1" },
      bus: { publish: vi.fn() },
      params: { projectId: "p1", kind: "reports" },
      actions: { updateParams: vi.fn() },
      capabilities: {
        layout: { available: false, openSurface: vi.fn() },
        project: { available: true, activeProjectId: "p1", projects: [{ id: "p1", name: "Nexus" }] },
      },
    };

    render(
      <>
        <Bridge />
        <ProjectWikiSurface {...({ contract } as unknown as ExtensionSurfaceRenderProps)} />
      </>,
    );

    await waitFor(() => expect(listProjectDocsMock).toHaveBeenCalledWith("p1", "reports"));
    expect(screen.queryByText("Saved by agent")).toBeNull();

    // Unrelated project change is ignored.
    reports = [summary("reports", "saved-by-agent", "Saved by agent")];
    emitBackendChange("projects_changed", { id: "other", doc_kind: "reports", slug: "saved-by-agent" });
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText("Saved by agent")).toBeNull();

    // Matching project save updates the open surface immediately.
    emitBackendChange("projects_changed", {
      id: "p1",
      doc_kind: "reports",
      slug: "saved-by-agent",
      page_saved: true,
    });
    await waitFor(() => expect(screen.getByText("Saved by agent")).toBeTruthy());
  });

  it("refreshes InboxArrivals, useNerveCatalogue, and useNerveReadReceipts on projects_changed", async () => {
    let inbox: ProjectDocSummary[] = [];
    listProjectDocsMock.mockImplementation(async (project_id: string, kind: string) => ({
      project_id,
      kind,
      docs: kind === "inbox" ? inbox : [],
    }));

    let sectionLabels = ["Reports"];
    let readState = false;
    const api = createNerveHomeApi({
      readProjectSections: vi.fn(async () => ({
        project_id: "p1",
        path: "/home/p1/sections.json",
        sections: sectionLabels.map((label) => ({
          id: label.toLowerCase(),
          label,
          kind: "reports",
          template: "report-24h",
          icon: null,
          hidden: false,
          source: "seeded" as const,
          created_by: "Lens",
          created_at: 1,
          page_count: 1,
        })),
      })),
      listProjectPageTemplates: vi.fn(async () => ({ project_id: "p1", templates: [] })),
      listProjectPageReads: vi.fn(async () => ({
        project_id: "p1",
        reads: [{ path: "/home/p1/reports/a.md", read_at: 1, read_sha256: "sha1", changed_since_read: readState }],
      })),
    });

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <NerveHomeApiProvider api={api}>{children}</NerveHomeApiProvider>
    );

    render(
      <>
        <Bridge />
        <InboxArrivals projectId="p1" onOpenDocument={vi.fn()} />
      </>,
    );
    const cat = renderHook(() => useNerveCatalogue("p1"), { wrapper });
    const reads = renderHook(() => useNerveReadReceipts("p1"), { wrapper });

    await waitFor(() => expect(cat.result.current.sections.map((s) => s.label)).toEqual(["Reports"]));
    await waitFor(() => expect(reads.result.current?.get("/home/p1/reports/a.md")?.changedSinceRead).toBe(false));
    expect(screen.queryByText("Incoming arrival")).toBeNull();

    inbox = [summary("inbox", "arrival-1", "Incoming arrival")];
    emitBackendChange("projects_changed", { id: "p1", doc_kind: "inbox", slug: "arrival-1" });
    await waitFor(() => expect(screen.getByText("Incoming arrival")).toBeTruthy());

    sectionLabels = ["Reports", "Audits"];
    emitBackendChange("projects_changed", { id: "p1", sections: true });
    await waitFor(() => expect(cat.result.current.sections.map((s) => s.label)).toEqual(["Reports", "Audits"]));

    readState = true;
    emitBackendChange("projects_changed", { id: "p1", doc_kind: "reports", slug: "a", page_saved: true });
    await waitFor(() => expect(reads.result.current?.get("/home/p1/reports/a.md")?.changedSinceRead).toBe(true));
  });

  it("refreshes an open ProjectDocumentPane when an agent saves a newer sha256 and skips duplicate self-sha", async () => {
    let current = fullDoc("live-report", "Live report", "# Live report\n\nVersion 1.", "sha_v1");
    readProjectDocMock.mockImplementation(async () => current);
    listProjectDocsMock.mockResolvedValue({ project_id: "p1", kind: "reports", docs: [] });

    render(
      <PageDraftsProvider>
        <Bridge />
        <ProjectDocumentPane
          documentRef={{ projectId: "p1", kind: "reports", slug: "live-report" }}
          onOpenDocument={vi.fn()}
        />
      </PageDraftsProvider>,
    );

    await waitFor(() => expect(screen.getByText("Version 1.")).toBeTruthy());
    expect(readProjectDocMock).toHaveBeenCalledTimes(1);

    // Same sha256 as loaded (e.g., echo of own save) does not trigger a redundant read.
    emitBackendChange("projects_changed", {
      id: "p1",
      doc_kind: "reports",
      slug: "live-report",
      sha256: "sha_v1",
      page_saved: true,
    });
    await act(async () => { await Promise.resolve(); });
    expect(readProjectDocMock).toHaveBeenCalledTimes(1);

    // Newer sha256 from an agent save refreshes the open reader live.
    current = fullDoc("live-report", "Live report", "# Live report\n\nVersion 2 from agent.", "sha_v2");
    emitBackendChange("projects_changed", {
      id: "p1",
      doc_kind: "reports",
      slug: "live-report",
      sha256: "sha_v2",
      page_saved: true,
    });
    await waitFor(() => expect(screen.getByText("Version 2 from agent.")).toBeTruthy());
    expect(readProjectDocMock).toHaveBeenCalledTimes(2);
  });

  it("refreshes an open ProjectDocumentPane on a delayed-subscribe catchUp event", async () => {
    let current = fullDoc("catchup-report", "Catchup report", "# Catchup report\n\nInitial body.", "sha_initial");
    readProjectDocMock.mockImplementation(async () => current);
    listProjectDocsMock.mockResolvedValue({ project_id: "p1", kind: "reports", docs: [] });

    render(
      <PageDraftsProvider>
        <Bridge />
        <ProjectDocumentPane
          documentRef={{ projectId: "p1", kind: "reports", slug: "catchup-report" }}
          onOpenDocument={vi.fn()}
        />
      </PageDraftsProvider>,
    );

    await waitFor(() => expect(screen.getByText("Initial body.")).toBeTruthy());
    expect(readProjectDocMock).toHaveBeenCalledTimes(1);

    current = fullDoc("catchup-report", "Catchup report", "# Catchup report\n\nRecovered after catchUp.", "sha_recovered");
    emitBackendChange("projects_changed", {
      catchUp: true,
      reason: "delayed_subscribe",
    });
    await waitFor(() => expect(screen.getByText("Recovered after catchUp.")).toBeTruthy());
    expect(readProjectDocMock).toHaveBeenCalledTimes(2);
  });
});
