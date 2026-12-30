// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import type { ProjectDoc } from "@/ui/extensions/host";
import { parsePage } from "./pageFormat/parse";
import { syncTitleHeading } from "./projectDocumentModel";
import { ProjectPageSource, type PageSourceEditorProps, type ProjectPageWriter } from "./ProjectPageSource";
import { ProjectDocumentPane } from "./ProjectDocumentSurface";
import { createPageComponentRegistry, PageComponentRegistryProvider } from "./pageComponents/registry";
import { resolveProjectPageFromFilePath } from "@/ui/features/projects/projectPageLink";

const {
  readProjectDocMock,
  listProjectDocsMock,
  getProjectPlanCommentsMock,
  writeProjectDocMock,
} = vi.hoisted(() => ({
  readProjectDocMock: vi.fn(),
  listProjectDocsMock: vi.fn(),
  getProjectPlanCommentsMock: vi.fn(),
  writeProjectDocMock: vi.fn(),
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ui/extensions/host")>();
  return {
    ...actual,
    readProjectDoc: readProjectDocMock,
    listProjectDocs: listProjectDocsMock,
    getProjectPlanComments: getProjectPlanCommentsMock,
    writeProjectDoc: writeProjectDocMock,
    readProjectPageReview: () => new Promise(() => {}),
    CodeMirrorViewer: ({ contents, onChange, onSave }: PageSourceEditorProps) => (
      <textarea
        aria-label="Page source"
        value={contents}
        onChange={(event) => onChange?.(event.target.value)}
        onKeyDown={(event) => {
          if (event.ctrlKey && event.key === "s") void onSave?.(contents);
        }}
      />
    ),
  };
});

vi.mock("./ProjectPageComponentPalette", () => ({ ProjectPageComponentPalette: () => null }));

function FakeEditor({ contents, onChange, onSave }: PageSourceEditorProps) {
  return (
    <textarea
      aria-label="Page source"
      value={contents}
      onChange={(event) => onChange?.(event.target.value)}
      onKeyDown={(event) => {
        if (event.ctrlKey && event.key === "s") void onSave?.(contents);
      }}
    />
  );
}

function makeDoc(overrides: Partial<ProjectDoc> = {}): ProjectDoc {
  const content =
    overrides.content ??
    [
      "---",
      'title: "Delivery confirmation design"',
      "section: plans",
      "---",
      "",
      "# Delivery confirmation design",
      "",
      "## Summary",
      "",
      "Initial body.",
    ].join("\n");
  const body = overrides.body ?? content.replace(/^---[\s\S]*?---\n\n?/, "");
  return {
    project_id: "proj-1",
    kind: "plans",
    slug: "delivery-design",
    title: "Delivery confirmation design",
    section: "plans",
    status: "draft",
    importance: "",
    updated_at: 1_000,
    path: "/tmp/lens-home/projects/proj-1/plans/delivery-design.md",
    wikilinks: [],
    metadata: {},
    header: { title: "Delivery confirmation design", section: "plans" },
    sha256: "1".repeat(64),
    content,
    body,
    ...overrides,
  };
}

beforeEach(() => {
  readProjectDocMock.mockReset();
  listProjectDocsMock.mockReset().mockResolvedValue({ docs: [] });
  getProjectPlanCommentsMock.mockReset().mockResolvedValue({
    project_id: "proj-1",
    kind: "plans",
    slug: "delivery-design",
    round: 1,
    open_count: 0,
    comments: [],
  });
  writeProjectDocMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("single source of truth for page title", () => {
  it("reads front matter title as authoritative and flags front matter vs # heading mismatches", () => {
    const mismatched = [
      "---",
      'title: "Delivery confirmation design"',
      "section: plans",
      "---",
      "",
      "# T-1422 — Delivery confirmation design",
      "",
      "Body.",
    ].join("\n");
    const parsed = parsePage(mismatched);
    expect(parsed.page.frontmatter.title).toBe("Delivery confirmation design");
    expect(parsed.page.title).toBe("Delivery confirmation design");
    expect(parsed.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "title-mismatch",
          range: { startLine: 6, endLine: 6 },
        }),
      ]),
    );
  });

  it("syncTitleHeading keeps front matter title and # heading aligned in either edit direction", () => {
    const base = "---\ntitle: Original title\n---\n\n# Original title\n\nBody.\n";
    const editedFm = "---\ntitle: Updated from header\n---\n\n# Original title\n\nBody.\n";
    expect(syncTitleHeading(editedFm, base)).toBe(
      "---\ntitle: Updated from header\n---\n\n# Updated from header\n\nBody.\n",
    );

    const editedH1 = "---\ntitle: Original title\n---\n\n# Updated from heading\n\nBody.\n";
    expect(syncTitleHeading(editedH1, base)).toBe(
      "---\ntitle: Updated from heading\n---\n\n# Updated from heading\n\nBody.\n",
    );
  });

  it("updates Live Preview immediately from front matter title without duplicating H1 and syncs on save", async () => {
    const doc = makeDoc();
    const writer = vi.fn<ProjectPageWriter>(async (input) => ({
      ...doc,
      title: "New clean title",
      content: input.content,
      body: input.content.replace(/^---[\s\S]*?---\n\n?/, ""),
      sha256: "2".repeat(64),
    }));
    const onSaved = vi.fn();
    render(
      <PageComponentRegistryProvider registry={createPageComponentRegistry()}>
        <ProjectPageSource
          doc={doc}
          source={doc.content}
          projectId={doc.project_id}
          writer={writer}
          onSaved={onSaved}
          onCancel={vi.fn()}
          onReload={vi.fn()}
          Editor={FakeEditor}
        />
      </PageComponentRegistryProvider>,
    );

    const editor = screen.getByLabelText("Page source");
    const preview = within(screen.getByRole("region", { name: "Live preview" }));
    const edited = doc.content.replace(
      'title: "Delivery confirmation design"',
      'title: "New clean title"',
    );
    fireEvent.change(editor, { target: { value: edited } });

    expect(await preview.findByRole("heading", { level: 1, name: "New clean title" })).toBeTruthy();
    expect(preview.queryAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByLabelText("Problems in this page").textContent).toContain("do not match");

    fireEvent.click(screen.getByRole("button", { name: "Save and return to Read" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(writer).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("# New clean title"),
      }),
    );
  });
});

describe("concurrent edits flagged live without silent reset", () => {
  it("flags an external save while in Edit with no local edits yet, naming the author instead of silently remounting", async () => {
    const firstRevision = makeDoc({ sha256: "a".repeat(64), updated_at: 1_000 });
    const secondRevision = makeDoc({
      sha256: "b".repeat(64),
      updated_at: 2_000,
      last_author: "scout",
      content: firstRevision.content.replace("Initial body.", "Updated by scout."),
    });
    readProjectDocMock.mockResolvedValueOnce(firstRevision).mockResolvedValueOnce(secondRevision);

    render(
      <ProjectDocumentPane
        documentRef={{ projectId: "proj-1", kind: "plans", slug: "delivery-design" }}
        onOpenDocument={vi.fn()}
      />,
    );

    await screen.findByRole("heading", { level: 1, name: "Delivery confirmation design" });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editor = (await screen.findByLabelText("Page source")) as HTMLTextAreaElement;
    expect(editor.value).toContain("Initial body.");
    expect(screen.getByText("No changes yet")).toBeTruthy();

    // Another agent (reviewer) saves the page while Operator has it open in Edit.
    act(() => {
      window.dispatchEvent(
        new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, {
          detail: {
            id: "proj-1",
            doc_kind: "plans",
            slug: "delivery-design",
            sha256: "b".repeat(64),
            page_saved: true,
            author: "scout",
          },
        }),
      );
    });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("scout");
    expect(alert.textContent).toContain("changed since you opened it");
    expect(screen.getByText("Newer version on disk")).toBeTruthy();
    // Editor must NOT silently swap or remount over what the user opened.
    expect((screen.getByLabelText("Page source") as HTMLTextAreaElement).value).toContain("Initial body.");
    expect(screen.getByRole("button", { name: "Compare" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Load the newer version" })).toBeTruthy();
  });

  it("keeps user draft intact when reviewer saves concurrently and lets user compare and replace cleanly", async () => {
    const firstRevision = makeDoc({ sha256: "a".repeat(64), updated_at: 1_000 });
    const secondRevision = makeDoc({
      sha256: "b".repeat(64),
      updated_at: 2_000,
      last_author: "scout",
      content: firstRevision.content.replace("Initial body.", "Scout edit."),
    });
    const writer = vi.fn<ProjectPageWriter>(async (input) => ({
      ...secondRevision,
      sha256: "c".repeat(64),
      content: input.content,
      body: input.content.replace(/^---[\s\S]*?---\n\n?/, ""),
    }));
    readProjectDocMock
      .mockResolvedValueOnce(firstRevision)
      .mockResolvedValueOnce(secondRevision)
      .mockResolvedValueOnce(secondRevision);

    render(
      <ProjectDocumentPane
        documentRef={{ projectId: "proj-1", kind: "plans", slug: "delivery-design" }}
        onOpenDocument={vi.fn()}
        pageWriter={writer}
      />,
    );

    await screen.findByRole("heading", { level: 1, name: "Delivery confirmation design" });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editor = await screen.findByLabelText("Page source");
    const myDraft = firstRevision.content.replace("Initial body.", "Host draft.");
    fireEvent.change(editor, { target: { value: myDraft } });

    act(() => {
      window.dispatchEvent(
        new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, {
          detail: {
            id: "proj-1",
            doc_kind: "plans",
            slug: "delivery-design",
            sha256: "b".repeat(64),
            page_saved: true,
            author: "scout",
          },
        }),
      );
    });

    expect((await screen.findByRole("alert")).textContent).toContain("scout");
    expect((screen.getByLabelText("Page source") as HTMLTextAreaElement).value).toBe(myDraft);

    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    expect((await screen.findByRole("region", { name: "On disk" })).textContent).toContain("Scout edit.");
    expect(screen.getByRole("region", { name: "Your draft" }).textContent).toContain("Host draft.");

    fireEvent.click(screen.getByRole("button", { name: "Replace saved page with my draft" }));
    await waitFor(() => expect(writer).toHaveBeenCalledTimes(1));
    expect(writer.mock.calls[0][0]).toMatchObject({
      expectedSha256: "b".repeat(64),
      content: myDraft,
    });
  });

  it("ignores self-echo refresh events carrying the same sha256", async () => {
    const firstRevision = makeDoc({ sha256: "a".repeat(64), updated_at: 1_000 });
    readProjectDocMock.mockResolvedValueOnce(firstRevision);

    render(
      <ProjectDocumentPane
        documentRef={{ projectId: "proj-1", kind: "plans", slug: "delivery-design" }}
        onOpenDocument={vi.fn()}
      />,
    );
    await screen.findByRole("heading", { level: 1, name: "Delivery confirmation design" });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByLabelText("Page source");

    act(() => {
      window.dispatchEvent(
        new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, {
          detail: {
            id: "proj-1",
            doc_kind: "plans",
            slug: "delivery-design",
            sha256: "a".repeat(64),
            page_saved: true,
          },
        }),
      );
    });

    expect(screen.queryByRole("alert")).toBeNull();
    expect(readProjectDocMock).toHaveBeenCalledTimes(1);
  });
});

describe("renamed pages keep redirects from old links", () => {
  it("follows redirected_from in ProjectDocumentPane and updates to the canonical slug", async () => {
    const renamed = makeDoc({
      kind: "docs",
      slug: "new-slug",
      title: "Renamed page",
      path: "/tmp/lens-home/projects/proj-1/docs/new-slug.md",
      redirected_from: "old-slug",
      content: "---\ntitle: Renamed page\n---\n\n# Renamed page\n\nBody.\n",
      header: { title: "Renamed page" },
    });
    readProjectDocMock.mockResolvedValueOnce(renamed);
    const onRedirected = vi.fn();

    render(
      <ProjectDocumentPane
        documentRef={{ projectId: "proj-1", kind: "docs", slug: "old-slug" }}
        onOpenDocument={vi.fn()}
        onRedirected={onRedirected}
      />,
    );

    expect(await screen.findByRole("heading", { level: 1, name: "Renamed page" })).toBeTruthy();
    expect(onRedirected).toHaveBeenCalledWith({
      projectId: "proj-1",
      kind: "docs",
      slug: "new-slug",
      title: "Renamed page",
    });
  });

  it("resolveProjectPageFromFilePath follows verified same-project redirects and rejects cross-project ones", async () => {
    const oldPath = "/home/user/.local/state/lens/projects/proj-1/docs/old-slug.md";
    const canonicalPath = "/home/user/.local/state/lens/projects/proj-1/docs/new-slug.md";

    const ok = await resolveProjectPageFromFilePath(oldPath, {
      readDoc: vi.fn(async () =>
        makeDoc({
          project_id: "proj-1",
          kind: "docs",
          slug: "new-slug",
          title: "Renamed page",
          section: "documents",
          path: canonicalPath,
          redirected_from: "old-slug",
        }),
      ),
    });
    expect(ok).toEqual({
      projectId: "proj-1",
      kind: "docs",
      slug: "new-slug",
      section: "documents",
      title: "Renamed page",
    });

    // Cross-project spoofed redirect must fail closed.
    const blocked = await resolveProjectPageFromFilePath(oldPath, {
      readDoc: vi.fn(async () =>
        makeDoc({
          project_id: "proj-1",
          kind: "docs",
          slug: "new-slug",
          path: "/home/user/.local/state/lens/projects/other-proj/docs/new-slug.md",
          redirected_from: "old-slug",
        }),
      ),
    });
    expect(blocked).toBeNull();
  });
});
