// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectDoc,
  ProjectDocIndexResult,
  ProjectDocSummary,
  ProjectPlanComment,
  ProjectPlanCommentsResult,
} from "@/ui/extensions/host";

const {
  addProjectPlanCommentMock,
  createActionItemMock,
  getProjectPlanCommentsMock,
  indexProjectDocsMock,
  listActionItemsMock,
  listProjectDocsMock,
  logInteractionMock,
  promoteProjectDocMock,
  readProjectDocMock,
  replyProjectPlanCommentMock,
  resolveProjectPlanCommentMock,
  storageMock,
  toastMock,
  toMock,
  updateActionItemMock,
} = vi.hoisted(() => ({
  addProjectPlanCommentMock: vi.fn(),
  createActionItemMock: vi.fn(),
  getProjectPlanCommentsMock: vi.fn(),
  indexProjectDocsMock: vi.fn(),
  listActionItemsMock: vi.fn(),
  listProjectDocsMock: vi.fn(),
  logInteractionMock: vi.fn(),
  promoteProjectDocMock: vi.fn(),
  readProjectDocMock: vi.fn(),
  replyProjectPlanCommentMock: vi.fn(),
  resolveProjectPlanCommentMock: vi.fn(),
  storageMock: {
    readJson: vi.fn((_key: string, fallback: unknown) => fallback),
    subscribe: vi.fn(() => vi.fn()),
    writeJson: vi.fn(),
  },
  toastMock: vi.fn(),
  toMock: vi.fn(),
  updateActionItemMock: vi.fn(),
}));

const openTaskTabMock = vi.fn();

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  // The board's columns are real: the plan-comment sync goes by column kind (board successor 2).
  ...await (async () => {
    const original = await importOriginal<typeof import("@/ui/extensions/host")>();
    const {
      actionColumnsFor,
      actionColumnsState,
      actionItemKind,
      boardIntentCurrent,
      captureBoardIntent,
      doneColumnOf,
      useActionColumnScopes,
      useActionColumnsRevision,
      useNeedsYouQueue,
      __actionColumnsTest,
      builtInActionColumns,
      referenceFor,
      referenceFromHref,
      referenceMark,
      ReferenceAnchor,
      ReferenceScope,
      useProjectReferenceScope,
      registeredExtensionsRevision, subscribeRegisteredExtensions, listRegisteredProjectIntegrations, registeredExtensionIsDisabled,
    } = original;
    return {
      actionColumnsFor,
      actionColumnsState,
      actionItemKind,
      boardIntentCurrent,
      captureBoardIntent,
      doneColumnOf,
      useActionColumnScopes,
      useActionColumnsRevision,
      useNeedsYouQueue,
      __actionColumnsTest,
      builtInActionColumns,
      referenceFor,
      referenceFromHref,
      referenceMark,
      ReferenceAnchor,
      ReferenceScope,
      useProjectReferenceScope,
      registeredExtensionsRevision, subscribeRegisteredExtensions, listRegisteredProjectIntegrations, registeredExtensionIsDisabled,
    };
  })(),
  MarkdownPathLink: ({ children, href }: { children: React.ReactNode; href?: string }) =>
    React.createElement("a", { href, "data-testid": "path-link" }, children),
  useOpenTaskTab: () => openTaskTabMock,
  useOpenTaskTabOptional: () => openTaskTabMock,
  // No reference overlay is mounted here: a ticket link falls back to its rail tab.
  openReferenceOverlay: () => false,
  AssistantMarkdown: ({ content, referencePathsInCode, documentPath }: { content: string; documentPath?: string; referencePathsInCode?: boolean }) =>
    React.createElement("div", { "data-testid": "markdown", "data-doc-path": documentPath, "data-paths-in-code": String(Boolean(referencePathsInCode)) }, content),
  addProjectPlanComment: addProjectPlanCommentMock,
  useDocumentNoteMentions: () => ({ control: null, capture: () => async () => "" }),
  DocumentNoteField: (await importOriginal<typeof import("@/ui/extensions/host")>()).DocumentNoteField,
  createActionItem: createActionItemMock,
  createExtensionStorage: vi.fn(() => storageMock),
  getProjectPlanComments: getProjectPlanCommentsMock,
  indexProjectDocs: indexProjectDocsMock,
  listActionItems: listActionItemsMock,
  listProjectDocs: listProjectDocsMock,
  promoteProjectDoc: promoteProjectDocMock,
  readProjectDoc: readProjectDocMock,
  replyProjectPlanComment: replyProjectPlanCommentMock,
  resolveProjectPlanComment: resolveProjectPlanCommentMock,
  surfaceUserActionError: (
    error: unknown,
    options: {
      action: string;
      area: string;
      details?: Record<string, unknown>;
      message: string | ((error: unknown) => string);
      setError?: (message: string) => void;
      toast?: boolean;
    },
  ) => {
    const base =
      typeof options.message === "function"
        ? options.message(error)
        : options.message;
    const reason = error instanceof Error ? error.message : String(error ?? "");
    const message = reason ? `${base} ${reason}` : base;
    logInteractionMock(options.area, `${options.action}:error`, {
      ...options.details,
      error: String(error),
    });
    options.setError?.(message);
    if (options.toast !== false) {
      toastMock({ kind: "error", message });
    }
    return message;
  },
  updateActionItem: updateActionItemMock,
  useNavigation: () => ({
    to: toMock,
    record: vi.fn(),
  }),
  useOpenExtensionSurface: () => vi.fn(),
}));

import { ProjectDocumentPane, ProjectDocumentSurface } from "./ProjectDocumentSurface";
import { ProjectWikiSurface } from "./ProjectWikiSurface";

const openSurfaceMock = vi.fn(() => "surface-doc");
const updateParamsMock = vi.fn();
const updateContractParamsMock = vi.fn();

function contractWith(params: Record<string, unknown> | undefined, surfaceId: string) {
  return {
    bus: { publish: vi.fn() },
    identity: { surfaceId },
    params,
    title: "Document",
    actions: { updateParams: updateContractParamsMock },
    capabilities: { layout: { available: true, openSurface: openSurfaceMock } },
  } as never;
}

const summary: ProjectDocSummary = {
  project_id: "project-1",
  kind: "plans",
  slug: "roadmap",
  title: "Roadmap",
  status: "draft",
  importance: "high",
  category: "planning",
  repo: "egregore-lens",
  owner: "user",
  updated_at: 1,
  path: "internal/plans/roadmap.md",
  wikilinks: [],
  metadata: {},
};

const doc: ProjectDoc = {
  ...summary,
  body: "Roadmap body",
  content: "Roadmap body",
};

const openComment: ProjectPlanComment = {
  id: "comment-1",
  quote: "Roadmap",
  quote_offset: 0,
  anchor: "selection:0",
  body: "Please clarify this.",
  author: { type: "user", id: "host" },
  created_at: 1,
  updated_at: 2,
  round: 1,
  resolved: false,
  drifted: false,
  replies: [],
};

function commentsResult(
  patch: Partial<ProjectPlanCommentsResult> = {},
): ProjectPlanCommentsResult {
  return {
    project_id: "project-1",
    kind: "plans",
    slug: "roadmap",
    path: "internal/plans/roadmap.md",
    round: 1,
    comments: [openComment],
    open_count: 1,
    ...patch,
  };
}

function planIndex(): ProjectDocIndexResult {
  return {
    project_id: "project-1",
    generated_at: 1,
    plans: [summary],
    by_category: { planning: [summary] },
    by_repo: { "egregore-lens": [summary] },
    links: [],
  };
}

function renderWiki({
  contractParams,
  paneParams,
}: {
  contractParams?: Record<string, unknown>;
  paneParams?: Record<string, unknown>;
} = {}) {
  return render(
    <ProjectWikiSurface
      chat={null as never}
      contract={contractWith(contractParams, "project-wiki:test")}
      extension={{ id: "lens.projects" } as never}
      pane={{
        params: paneParams ?? { projectId: "project-1", kind: "plans" },
      } as never}
      surface={{ id: "project-wiki" } as never}
      updateParams={updateParamsMock}
    />,
  );
}

function renderDocument(params: Record<string, unknown> = { projectId: "project-1", kind: "plans", slug: "roadmap" }) {
  return render(
    <ProjectDocumentSurface
      chat={null as never}
      contract={contractWith(params, "project-document:test")}
      extension={{ id: "lens.projects" } as never}
      pane={{ params } as never}
      surface={{ id: "project-document" } as never}
      updateParams={updateParamsMock}
    />,
  );
}

const roadmapTab = {
  kind: "extension",
  extensionId: "lens.projects",
  extensionSurfaceId: "project-document",
  params: { projectId: "project-1", kind: "plans", slug: "roadmap" },
  dedupeParams: ["projectId", "kind", "slug"],
  placement: "tab",
  regionAffinity: "right",
  title: "Roadmap",
};

describe("ProjectWikiSurface silent-failure surfacing", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("CSS", {
      highlights: {
        delete: vi.fn(),
        set: vi.fn(),
      },
    });
    indexProjectDocsMock.mockResolvedValue(planIndex());
    listProjectDocsMock.mockImplementation(async (_projectId: string, kind: string) => ({
      project_id: "project-1",
      kind,
      docs: kind === "plans" ? [summary] : [],
    }));
    readProjectDocMock.mockResolvedValue(doc);
    getProjectPlanCommentsMock.mockResolvedValue(commentsResult());
    listActionItemsMock.mockResolvedValue({ items: [] });
    createActionItemMock.mockResolvedValue(undefined);
    toMock.mockReset();
    updateActionItemMock.mockResolvedValue(undefined);
    replyProjectPlanCommentMock.mockResolvedValue(
      commentsResult({ comments: [{ ...openComment, replies: [] }] }),
    );
  });

  it("passes the report path to Markdown for screenshots saved alongside the page", async () => {
    const body = "![Screen map](assets/map.png)";
    const path = "/project/reports/inventory.md";
    readProjectDocMock.mockResolvedValue({ ...doc, kind: "reports", slug: "inventory", path, body, content: body });
    renderDocument({ projectId: "project-1", kind: "reports", slug: "inventory" });
    expect((await screen.findByText(body)).getAttribute("data-doc-path")).toBe(path);
  });

  it("exposes roving accessible tabs and a labelled tab panel", async () => {
    renderWiki({ paneParams: { projectId: "project-1", kind: "plans" } });
    const plans = await screen.findByRole("tab", { name: /Plans/ });
    const docs = screen.getByRole("tab", { name: /Docs/ });
    expect(plans.getAttribute("aria-selected")).toBe("true");
    expect(plans.getAttribute("tabindex")).toBe("0");
    expect(docs.getAttribute("tabindex")).toBe("-1");

    fireEvent.keyDown(plans, { key: "ArrowRight" });

    expect(docs.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(docs);
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(
      "project-wiki-tab-docs",
    );
  });

  it("keeps the permanent plan grouping tabs open on Ctrl+W", async () => {
    renderWiki();
    const group = await screen.findByRole("button", { name: "repo" });
    group.focus();
    expect(fireEvent.keyDown(group, { key: "w", ctrlKey: true })).toBe(false);
    expect(document.activeElement).toBe(group);
    expect(screen.getByRole("button", { name: /Roadmap/ })).toBeTruthy();
  });

  it("opens a document in a tab of its own and keeps the index", async () => {
    renderWiki();
    fireEvent.click(await screen.findByRole("button", { name: /Roadmap/ }));

    expect(openSurfaceMock).toHaveBeenCalledWith(roadmapTab);
    // The panel is still the index: nothing replaced it.
    expect(screen.getByRole("searchbox", { name: "Search documents" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Roadmap/ })).toBeTruthy();
    expect(readProjectDocMock).not.toHaveBeenCalled();
  });

  it("turns an opener's document request into a tab and stays the index", async () => {
    renderWiki({ paneParams: { projectId: "project-1", kind: "plans", slug: "roadmap" } });

    await waitFor(() => expect(openSurfaceMock).toHaveBeenCalled());
    expect(openSurfaceMock).toHaveBeenCalledWith({ ...roadmapTab, title: "roadmap" });
    expect(updateParamsMock).toHaveBeenCalledWith({ projectId: "project-1", kind: "plans", slug: "" });
    expect(await screen.findByRole("button", { name: /Roadmap/ })).toBeTruthy();
  });

  // Author's shot review (iteration 6): on the page shell the byline replaces the old
  // header chips, the progress chip, the other-keys row and the folded outline.
  it("draws the header's links under the byline, without the old chips or outline row", async () => {
    const nerve = { ...summary, slug: "01-nerve-center", title: "Phase 1 — Nerve Center" };
    listProjectDocsMock.mockImplementation(async (_projectId: string, kind: string) => ({
      project_id: "project-1",
      kind,
      docs: kind === "plans" ? [summary, nerve] : [],
    }));
    readProjectDocMock.mockResolvedValue({
      ...doc,
      date: "2026-11-23",
      depends_on: ["01-nerve-center", "02-missing"],
      related: ["T-119"],
      header: { status: "draft", date: "2026-11-23", supersedes: "wiki-panel" },
      checklist_done: 2,
      checklist_total: 3,
      body: "# Roadmap\n\nIntro\n\n## Context\n\ntext\n\n## Tasks\n\n- [x] a\n- [x] b\n- [ ] c\n",
    });
    renderDocument();

    await screen.findByRole("heading", { name: "Roadmap" });
    expect(screen.queryByRole("img", { name: "2 of 3 tasks ticked" })).toBeNull();
    expect(screen.queryByTitle("date: 2026-11-23")).toBeNull();
    expect(screen.queryByText("supersedes")).toBeNull();
    expect(screen.getByTitle("related: T-119")).toBeTruthy();
    // A document it depends on opens in its own tab; one not written yet stays plain.
    fireEvent.click(await screen.findByRole("button", { name: /Phase 1 — Nerve Center/ }));
    expect(openSurfaceMock).toHaveBeenCalledWith(
      expect.objectContaining({
        extensionSurfaceId: "project-document",
        params: { projectId: "project-1", kind: "plans", slug: "01-nerve-center" },
      }),
    );
    expect(screen.getByTitle("depends on: 02-missing (not written yet)")).toBeTruthy();
    // The outline lives in Contents, separate from the header's related links.
    const header = screen.getByRole("heading", { name: "Roadmap" }).closest("header")!;
    expect(within(header).queryByRole("button", { name: "Context" })).toBeNull();
    const toc = screen.getByRole("navigation", { name: "Table of Contents" });
    expect(within(toc).getAllByText("Context").length).toBeGreaterThan(0);
    const text = screen.getAllByTestId("markdown").map(el => el.textContent).join("\n");
    expect(text).not.toContain("# Roadmap");
    expect(text).toContain("Intro");
  });

  it("makes tickets and paths live: in the related line and in the text", async () => {
    readProjectDocMock.mockResolvedValue({
      ...doc,
      related: ["T-119", "/home/user/notes/recap.md", "roadmap"],
      body: "Follows T-24 and `/home/user/src/app.ts`; see TR-3 later.",
    });
    renderDocument();

    await screen.findByRole("heading", { name: "Roadmap" });
    fireEvent.click(screen.getByRole("button", { name: "T-119" }));
    expect(openTaskTabMock).toHaveBeenCalledWith("T-119");
    expect(screen.getByTestId("path-link").getAttribute("href")).toBe("/home/user/notes/recap.md");
    // A related document opens in its own tab.
    fireEvent.click(within(screen.getByTitle("related: roadmap")).getByRole("button", { name: "Roadmap" }));
    expect(openSurfaceMock).toHaveBeenCalledWith(roadmapTab);
    // The renderer gets the source as written and links references on its
    // parsed tree, a path code span too in a document.
    expect(screen.getByTestId("markdown").textContent).toBe("Follows T-24 and `/home/user/src/app.ts`; see TR-3 later.");
    expect(screen.getByTestId("markdown").getAttribute("data-paths-in-code")).toBe("true");
  });

  it("names the document's tab by its title", async () => {
    renderDocument();

    await screen.findByRole("heading", { name: "Roadmap" });
    await waitFor(() =>
      expect(updateContractParamsMock).toHaveBeenCalledWith({}, { title: "Roadmap" }),
    );
  });

  it("preserves reply drafts and surfaces failed plan-comment replies", async () => {
    replyProjectPlanCommentMock.mockRejectedValueOnce(new Error("reply bridge down"));

    renderDocument();

    fireEvent.click(await screen.findByRole("button", { name: /^Review(?: ·|$)/ }));
    await screen.findByPlaceholderText("Reply");
    await waitFor(() => {
      expect(screen.queryByText("Loading document...")).toBeNull();
    });
    const replyInput = screen.getByPlaceholderText("Reply");
    fireEvent.change(replyInput, { target: { value: "Keep this draft" } });
    fireEvent.click(screen.getByRole("button", { name: /^reply$/i }));

    await waitFor(() => {
      expect(replyProjectPlanCommentMock).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith({
        kind: "error",
        message: "Could not reply to comment. reply bridge down",
      });
    });
    expect((screen.getByPlaceholderText("Reply") as HTMLTextAreaElement).value).toBe(
      "Keep this draft",
    );
    expect(screen.getByText(/Could not reply to comment/)).toBeTruthy();
    expect(logInteractionMock).toHaveBeenCalledWith(
      "project-wiki",
      "comment.reply:error",
      expect.objectContaining({
        comment_id: "comment-1",
        error: "Error: reply bridge down",
      }),
    );
  });

  it("does not apply a late plan reply to the next page in the same Nerve Center seat", async () => {
    let finishReply!: (result: ProjectPlanCommentsResult) => void;
    replyProjectPlanCommentMock.mockImplementationOnce(() => new Promise((resolve) => { finishReply = resolve; }));
    const other = { ...doc, slug: "second", title: "Second plan", path: "internal/plans/second.md" };
    readProjectDocMock.mockImplementation(async (_projectId, _kind, slug) => slug === "second" ? other : doc);
    getProjectPlanCommentsMock.mockImplementation(async (_projectId, _kind, slug) => slug === "second"
      ? commentsResult({ slug, path: other.path, comments: [{ ...openComment, id: "second-comment", body: "Second plan comment" }] })
      : commentsResult());
    const pane = (slug: string) => <ProjectDocumentPane documentRef={{ projectId: "project-1", kind: "plans", slug }} onOpenDocument={vi.fn()} />;
    const view = render(pane("roadmap"));
    fireEvent.click(await screen.findByRole("button", { name: /^Review(?: ·|$)/ }));
    fireEvent.change(await screen.findByPlaceholderText("Reply"), { target: { value: "Reply for roadmap" } });
    fireEvent.click(screen.getByRole("button", { name: /^reply$/i }));
    expect(replyProjectPlanCommentMock).toHaveBeenCalled();
    view.rerender(pane("second"));
    await screen.findByRole("heading", { name: "Second plan" });
    fireEvent.click(await screen.findByRole("button", { name: /^Review(?: ·|$)/ }));
    await screen.findByText("Second plan comment");
    await act(async () => finishReply(commentsResult()));
    expect(screen.queryByText("Please clarify this.")).toBeNull();
    expect(screen.getByText("Second plan comment")).toBeTruthy();
  });

  it("reads its document from the contract's params", async () => {
    renderDocument({ projectId: "project-1", kind: "plans", slug: "roadmap" });

    await screen.findByRole("heading", { name: "Roadmap" });
    fireEvent.click(await screen.findByRole("button", { name: /^Review(?: ·|$)/ }));
    await screen.findByPlaceholderText("Reply");
    expect(readProjectDocMock).toHaveBeenCalledWith("project-1", "plans", "roadmap");
  });

  it("matches the Projects wiki rail with an explicit page search", async () => {
    renderWiki({
      contractParams: { projectId: "project-1", kind: "plans" },
      paneParams: { projectId: "project-1", kind: "plans" },
    });

    expect(await screen.findByText("Roadmap")).toBeTruthy();
    const search = screen.getByRole("searchbox", { name: "Search documents" });
    fireEvent.change(search, { target: { value: "missing page" } });

    expect(screen.queryByText("Roadmap")).toBeNull();
    expect(screen.getByText("No documents match this search.")).toBeTruthy();
  });

  it("surfaces Action Board sync failures instead of logging only to debug", async () => {
    // Adapted (board successor 2): the sync runs once the project's board is read.
    const { __actionColumnsTest, builtInActionColumns } = await import("@/ui/extensions/host");
    __actionColumnsTest.publish(builtInActionColumns("project-1"));
    listActionItemsMock.mockRejectedValueOnce(new Error("action board down"));

    renderDocument();

    await waitFor(() => {
      expect(listActionItemsMock).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith({
        kind: "error",
        message: "Could not sync plan comments to Action Board. action board down",
      });
    });
    expect(logInteractionMock).toHaveBeenCalledWith(
      "project-wiki",
      "plan-comment.action-sync:error",
      expect.objectContaining({
        error: "Error: action board down",
        slug: "roadmap",
      }),
    );
  });
});
