// @vitest-environment jsdom
// Page comments mounted on a Nerve Center page through its comments slot (integration of
// lanes A3 and A4): the owner chip in the top bar, a comment frame and button on each
// drawn block, and when comments are disabled (comments off, C-071) the chip only.
import React from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CommentsPort } from "@/ports/comments/CommentsPort";
import type { ProjectDoc } from "@/ui/extensions/host";

const PATH = "/home/user/project/.internal/docs/brief.md";

const { fakePort } = vi.hoisted(() => {
  // The backend reads the page's header author while no owner was ever set.
  const ownership = {
    path: "/home/user/project/.internal/docs/brief.md",
    storageKind: "record",
    owner: { kind: "agent", id: "Planner", label: "Planner", recipient: null },
    source: "page_author",
    projectId: "project-1",
  };
  const port = {
    subjectKey: () => "file:brief",
    listThreads: async () => ({ threads: [], olderThreads: null }),
    listEntries: async (threadId: string) => ({ threadId, entries: [], olderEntries: null }),
    observeFile: async () => ({ path: ownership.path, tracked: true, exists: true, changed: false, change: null, projectId: "project-1" }),
    getFileOwner: async () => ownership,
    setFileOwner: async () => ownership,
    listFileUnsent: async () => [],
    subscribe: () => () => undefined,
  };
  return { fakePort: port };
});

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useRuntimeCommentsPort: () => fakePort as unknown as CommentsPort,
  useProjectCommentDelivery: () => null,
  AssistantMarkdown: ({ content }: { content: string }) => React.createElement("div", { "data-testid": "markdown" }, content),
  MarkdownPathLink: ({ children }: { children: React.ReactNode }) => React.createElement("a", null, children),
}));

import { ProjectDocumentView, type WikiCommentState } from "../ProjectDocumentView";
import { createPageComponentRegistry, PageComponentRegistryProvider } from "../pageComponents/registry";
import { registerBriefBodyComponents } from "../pageComponents/briefBody";
import { pageCommentBlocksFromAnchors, registerPageComments } from "./mount";

const NO_COMMENTS: WikiCommentState = { result: null, loading: false, error: "", submitting: "" };

function page(template: string): string {
  return [
    "---",
    `template: ${template}`,
    "author: Planner",
    "plugins: [action-board]",
    "---",
    "",
    "# Brief",
    "",
    "Opening words.",
    "",
    "<BottomLine>",
    "  Ready to ship.",
    "</BottomLine>",
    "",
  ].join("\n");
}

function doc(content: string): ProjectDoc {
  return {
    project_id: "project-1",
    kind: "docs",
    slug: "brief",
    title: "Brief",
    status: "",
    importance: "",
    updated_at: Date.now(),
    path: PATH,
    wikilinks: [],
    metadata: {},
    content,
    body: content.slice(content.indexOf("\n---\n") + 5),
  } as ProjectDoc;
}

function renderPage(content: string) {
  const registry = createPageComponentRegistry();
  registerBriefBodyComponents(registry);
  const tree = (source: string) => (
    <PageComponentRegistryProvider registry={registry}>
      <ProjectDocumentView
        commentState={NO_COMMENTS}
        doc={doc(source)}
        error=""
        lookup={new Map()}
        onCreateComment={vi.fn()}
        onFollowWikiLink={vi.fn()}
        onOpenTicket={vi.fn()}
        onReplyComment={vi.fn()}
        onResolveComment={vi.fn()}
        projectId="project-1"
      />
    </PageComponentRegistryProvider>
  );
  const view = render(tree(content));
  return { ...view, replaceContent: (source: string) => view.rerender(tree(source)) };
}

let unmount: () => void = () => undefined;
beforeAll(() => {
  unmount = registerPageComments();
});
afterAll(() => unmount());
afterEach(cleanup);

describe("page comments on a Nerve Center page", () => {
  it("refreshes the author-derived owner when the same open document gets a new author", async () => {
    const original = await fakePort.getFileOwner();
    let owner = original;
    const read = vi.spyOn(fakePort, "getFileOwner").mockImplementation(async () => owner);
    try {
      const { container, replaceContent } = renderPage(page("brief"));
      const currentOwner = () => container.querySelector('.lens-page-owner[data-owner-source="author"]')?.textContent;
      await waitFor(() => expect(currentOwner()).toContain("Planner"));
      owner = { ...original, owner: { ...original.owner, id: "Ari", label: "Ari" } };
      replaceContent(page("brief").replace("author: Planner", "author: Ari"));
      await waitFor(() => expect(currentOwner()).toContain("Ari"));
    } finally {
      read.mockRestore();
    }
  });

  it("does not reserve a comment sidebar when the panel is closed", () => {
    const { container } = renderPage(page("brief"));
    expect(container.querySelector(".lens-page-comments")).not.toBeNull();
    expect(container.querySelector(".lens-page-comments-side")).toBeNull();
  });

  it("frames each drawn part with a comment button and shows the author as owner while the file has none", async () => {
    const { container } = renderPage(page("brief"));
    expect(container.querySelector(".lens-page-comments")).toBeTruthy();
    const frames = [...container.querySelectorAll("[data-page-block-id]")].map((frame) => frame.getAttribute("data-page-block-id"));
    // The bottom line of a brief stands on its cover, once, and is commented there.
    expect(frames).toEqual(["BottomLine:11-13", "markdown:9-9"]);
    expect(screen.getAllByText("Ready to ship.")).toHaveLength(1);
    expect(screen.getByText("Ready to ship.").closest(".nd-cover")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Comment here" })).toHaveLength(2);
    await waitFor(() => expect(container.querySelector('.lens-page-owner[data-owner-source="author"]')).toBeTruthy());
  });

  it("keeps only the owner chip when comments are disabled: no frames, buttons or drafts bar", async () => {
    const { container } = renderPage(page("brief\ncomments: off"));
    expect(container.querySelector(".lens-page-comments")).toBeNull();
    expect(container.querySelector("[data-page-block-id]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Comment here" })).toBeNull();
    await waitFor(() => expect(container.querySelector('.lens-page-owner[data-owner-source="author"]')).toBeTruthy());
  });
});

describe("pageCommentBlocksFromAnchors", () => {
  it("keeps the page's ids and trims each range to its text, skipping blank parts", () => {
    const source = ["# T", "", "Words.", "", "<Tag />", "", ""].join("\n");
    expect(
      pageCommentBlocksFromAnchors(source, [
        { id: "markdown:2-4", kind: "markdown", range: { startLine: 2, endLine: 4 }, anchorText: "" },
        { id: "Tag:5-5", kind: "component", tag: "Tag", range: { startLine: 5, endLine: 5 }, anchorText: "<Tag />" },
        { id: "markdown:6-7", kind: "markdown", range: { startLine: 6, endLine: 7 }, anchorText: "" },
      ]),
    ).toEqual([
      { id: "markdown:2-4", kind: "markdown", range: { startLine: 3, endLine: 3 } },
      { id: "Tag:5-5", kind: "component", tag: "Tag", range: { startLine: 5, endLine: 5 } },
    ]);
  });
});
