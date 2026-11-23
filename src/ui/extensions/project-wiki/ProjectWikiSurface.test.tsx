// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

vi.mock("@/ui/extensions/host", () => ({
  AssistantMarkdown: ({ content }: { content: string }) =>
    React.createElement("div", { "data-testid": "markdown" }, content),
  addProjectPlanComment: addProjectPlanCommentMock,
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

import { ProjectWikiSurface } from "./ProjectWikiSurface";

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
  author: { type: "user", id: "earl" },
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
      contract={{
        bus: { publish: vi.fn() },
        identity: { surfaceId: "project-wiki:test" },
        params: contractParams,
      } as never}
      extension={{ id: "lens.projects" } as never}
      pane={{
        params: paneParams ?? { projectId: "project-1", kind: "plans", slug: "roadmap" },
      } as never}
      surface={{ id: "project-wiki" } as never}
      updateParams={vi.fn()}
    />,
  );
}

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

  it("preserves reply drafts and surfaces failed plan-comment replies", async () => {
    replyProjectPlanCommentMock.mockRejectedValueOnce(new Error("reply bridge down"));

    renderWiki();

    await screen.findByPlaceholderText("Reply");
    await waitFor(() => {
      expect(readProjectDocMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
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

  it("uses current contract params so stale pane params do not drop an open doc to the index", async () => {
    renderWiki({
      contractParams: { projectId: "project-1", kind: "plans", slug: "roadmap" },
      paneParams: { projectId: "project-1", kind: "plans" },
    });

    await screen.findByRole("heading", { name: "Roadmap" });
    await screen.findByPlaceholderText("Reply");
    expect(screen.queryByText("No plans written yet.")).toBeNull();
  });

  it("routes Expand through canonical navigation instead of direct open plus record", async () => {
    renderWiki();

    await screen.findByRole("heading", { name: "Roadmap" });
    await waitFor(() => {
      expect(screen.queryByText("Loading document...")).toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: /expand/i }));

    expect(toMock).toHaveBeenCalledWith({
      kind: "extension-surface",
      extensionId: "lens.projects",
      extensionSurfaceId: "project-wiki",
      params: { projectId: "project-1", kind: "plans", slug: "roadmap" },
      title: "Roadmap",
    });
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
    listActionItemsMock.mockRejectedValueOnce(new Error("action board down"));

    renderWiki();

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
