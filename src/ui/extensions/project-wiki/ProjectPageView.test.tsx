// @vitest-environment jsdom
// Nerve Center pages (iteration 6, lane A3): rows C-042 to C-050 and C-055.
import React, { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectDoc } from "@/ui/extensions/host";

const {
  addProjectPlanCommentMock,
  getProjectPlanCommentsMock,
  listProjectDocsMock,
  readProjectDocMock,
  writeProjectDocMock,
} = vi.hoisted(() => ({
  addProjectPlanCommentMock: vi.fn(),
  getProjectPlanCommentsMock: vi.fn(),
  listProjectDocsMock: vi.fn(),
  readProjectDocMock: vi.fn(),
  writeProjectDocMock: vi.fn(),
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/ui/extensions/host")>();
  return {
    ...original,
    AssistantMarkdown: ({ content }: { content: string }) =>
      React.createElement("div", { "data-testid": "markdown" }, content),
    CodeMirrorViewer: ({ contents, onChange }: { contents: string; onChange?: (text: string) => void }) =>
      React.createElement("textarea", {
        "aria-label": "Page source", value: contents,
        onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => onChange?.(event.target.value),
      }),
    MarkdownPathLink: ({ children }: { children: React.ReactNode }) => React.createElement("a", null, children),
    addProjectPlanComment: addProjectPlanCommentMock,
    getProjectPlanComments: getProjectPlanCommentsMock,
    listProjectDocs: listProjectDocsMock,
    readProjectDoc: readProjectDocMock,
    writeProjectDoc: writeProjectDocMock,
  };
});

import { ProjectDocumentView, type WikiCommentState } from "./ProjectDocumentView";
import {
  PAGE_CORE_PROVIDER as PAGE_CORE,
  PageComponentRegistryProvider,
  createPageComponentRegistry,
  type PageComponentRegistry,
  type PageComponentRenderProps,
} from "./pageComponents/registry";
import { registerBriefBodyComponents } from "./pageComponents/briefBody";
import { APP_PAGE_DRAFTS, PageDraftsProvider, createPageDraftStore, pageDraftKey, type PageDraftStore } from "./pageDrafts";
import { NerveHomeApiProvider, createNerveHomeApi, useNerveReadPages, type HostProjectPageRead } from "./nerveHomeApi";
import {
  registerPageCommentsSlot,
  registerPageHistoryDoor,
  type PageBlockActionSlotProps,
  type PageCommentsScopeSlotProps,
  type PageMarginSlotProps,
  type PageOwnerSlotProps,
} from "./pageSlots";
import {
  PageChangedError,
  checkThenWritePage,
  sha256Hex,
  type PageSourceEditorProps,
  type ProjectPageWriter,
} from "./ProjectPageSource";

const NO_COMMENTS: WikiCommentState = { result: null, loading: false, error: "", submitting: "" };

const BRIEF = `---
template: brief
author: triage
section: specs
plugins: [action-board, nexus]
stages: [Draft, Review, Build, Ship]
stage: Build
---

# Close brief

Opening words.

<BottomLine>
  Five cards are ready to close.
</BottomLine>

<StageTrack />

<TicketClose id="T-603" allowNote>
  <MessagePM />
</TicketClose>

<UsageMeter range="24h" />

<Mystery />

<WhatChanged>
  The board moved.
</WhatChanged>

Closing words.`;

function briefDoc(patch: Partial<ProjectDoc> = {}, content = BRIEF): ProjectDoc {
  const body = content.slice(content.indexOf("\n---\n") + 5);
  return {
    project_id: "project-1",
    kind: "docs",
    slug: "close-brief",
    title: "Close brief",
    status: "draft",
    importance: "",
    updated_at: Date.now() - 12 * 60_000,
    path: "/home/operator/project/.internal/docs/close-brief.md",
    wikilinks: [],
    metadata: {},
    content,
    body,
    ...patch,
  };
}

function TicketClose({ node, context }: PageComponentRenderProps) {
  return (
    <div data-testid="ticket-close">
      Close {node.props.id} {node.props.allowNote === "true" ? "with note" : ""}
      {context.renderChildren(node)}
    </div>
  );
}

function MessagePM({ context }: PageComponentRenderProps) {
  return <span data-testid="message-pm">Message the PM ({context.mode})</span>;
}

function makeRegistry(): PageComponentRegistry {
  const registry = createPageComponentRegistry();
  registerBriefBodyComponents(registry);
  registry.register({ tag: "TicketClose", provider: "action-board", group: "Action Board", label: "Close a ticket", props: [], render: TicketClose, insertTemplate: '<TicketClose id="" allowNote />' });
  registry.register({ tag: "MessagePM", provider: "action-board", group: "Action Board", label: "Message the PM", props: [], render: MessagePM });
  registry.register({ tag: "UsageMeter", provider: "cli-proxy", group: "CLI Manager", label: "Usage", props: [], render: () => <div>usage</div> });
  registry.register({ tag: "AgentActivity", provider: "nexus", group: "Nexus", label: "Agent activity", props: [], render: () => <div>activity</div> });
  return registry;
}

/** A plain stand-in for the app's code editor: a textarea plus a cursor-line field. */
function FakeEditor({ contents, onChange, onCursorChange }: PageSourceEditorProps) {
  return (
    <div>
      <textarea aria-label="Page source" value={contents} onChange={(event) => onChange?.(event.target.value)} />
      <input aria-label="Cursor line" onChange={(event) => onCursorChange?.({ line: Number(event.target.value), column: 1 })} />
    </div>
  );
}

function renderPage({
  doc = briefDoc(),
  commentState = NO_COMMENTS,
  registry = makeRegistry(),
  writer,
  onOpenNerveHome,
  onOpenSection,
  drafts,
  initialReaderLocation,
  onReaderLocationChange,
}: {
  doc?: ProjectDoc;
  commentState?: WikiCommentState;
  registry?: PageComponentRegistry;
  writer?: ProjectPageWriter;
  onOpenNerveHome?: () => void;
  onOpenSection?: (id: string) => void;
  /** A draft store that outlives this render (the page's host). */
  drafts?: PageDraftStore;
  initialReaderLocation?: { sectioned?: boolean; chapterId?: string | null } | null;
  onReaderLocationChange?: (location: { sectioned: boolean; chapterId: string | null }) => void;
} = {}) {
  const saved = vi.fn();
  const createComment = vi.fn();
  // Each render keeps its own drafts unless a test shares a store: never the app's.
  const store = drafts ?? createPageDraftStore();
  function Harness() {
    const [shown, setShown] = useState(doc);
    return (
      <PageDraftsProvider store={store}>
      <PageComponentRegistryProvider registry={registry}>
        <ProjectDocumentView
          commentState={commentState}
          doc={shown}
          error=""
          lookup={new Map()}
          onCreateComment={createComment}
          onFollowWikiLink={vi.fn()}
          onOpenTicket={vi.fn()}
          onReplyComment={vi.fn()}
          onResolveComment={vi.fn()}
          projectId="project-1"
          projectName="Lens"
          onOpenNerveHome={onOpenNerveHome}
          onOpenSection={onOpenSection}
          pageWriter={writer}
          pageSourceEditor={FakeEditor}
          initialReaderLocation={initialReaderLocation}
          onReaderLocationChange={onReaderLocationChange}
          onDocSaved={(next) => {
            saved(next);
            setShown(next);
          }}
        />
      </PageComponentRegistryProvider>
      </PageDraftsProvider>
    );
  }
  return { ...render(<Harness />), saved, createComment };
}

const sharedDrafts = createPageDraftStore();
/** renderPage under one draft store that outlives the page, as the Nerve Center tab's does. */
function renderPageWithDrafts(options: Parameters<typeof renderPage>[0]) {
  return renderPage({ ...options, drafts: sharedDrafts });
}

describe("Nerve Center page", () => {
  const cleanups: Array<() => void> = [];
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    cleanup();
    while (cleanups.length) cleanups.pop()!();
  });

  it.each(["open", "legacy", "resolved", "drifted"])("keeps section 7 isolated with review state %s", (state) => {
    const text = ["# Pilot", ...Array.from({ length: 5 }, (_, i) => "## Part " + (i + 1)),
      "## Risks and mitigations", "Risk assessment. ".repeat(300), "Check the timeline",
      "## Open questions for Host", "Decisions for review"].join("\n");
    const doc = briefDoc({ title: "Pilot", kind: "plans", section: "plans", status: "draft", content: text, body: text });
    const quote = state === "drifted" ? "Removed text" : "Check the timeline";
    const comment = {
      id: "note", quote, quote_offset: state === "legacy" ? null : text.indexOf(quote), anchor: "selection", body: "Check this",
      author: { type: "user", id: "reviewer" }, created_at: 1, updated_at: 1, round: 1,
      resolved: state === "resolved", drifted: state === "drifted", replies: [],
    };
    renderPage({ doc, commentState: { ...NO_COMMENTS, result: {
      project_id: "project", kind: doc.kind, path: doc.path, slug: doc.slug,
      round: 1, comments: [comment], open_count: comment.resolved ? 0 : 1,
    } } });
    const toc = within(screen.getByRole("navigation", { name: "Table of Contents" }));
    fireEvent.click(toc.getByTitle("Open questions for Host"));
    expect(screen.getByText(/Decisions for review/)).toBeTruthy();
    expect(screen.queryByText(/Risk assessment/)).toBeNull();
    if (state === "open" || state === "legacy") {
      fireEvent.click(screen.getByRole("button", { name: /^Review/ }));
      fireEvent.click(screen.getByRole("button", { name: "Pin" }));
      expect(screen.getByText(/Risk assessment/)).toBeTruthy();
      expect(screen.queryByText(/Decisions for review/)).toBeNull();
      fireEvent.click(toc.getByTitle("Open questions for Host"));
      expect(screen.queryByText(/Risk assessment/)).toBeNull();
    }
  });

  it("keeps the selected section when changing reading mode in either direction", () => {
    const text = ["# Pilot", "## Start", "Pilot goals. ".repeat(350), "## Risks", "Risk register",
      "## Decisions", "Decisions for review"].join("\n\n");
    renderPage({ doc: briefDoc({ title: "Pilot", kind: "plans", section: "plans", content: text, body: text }) });
    const modes = within(screen.getByRole("group", { name: "Reading mode" }));
    const toc = within(screen.getByRole("navigation", { name: "Table of Contents" }));
    expect(modes.getByRole("button", { name: "Sectioned", pressed: true })).toBeTruthy();
    fireEvent.click(toc.getByTitle("Decisions"));
    expect(screen.queryByText(/Risk register/)).toBeNull();
    fireEvent.click(modes.getByText("Continuous"));
    expect(toc.getByTitle("Decisions").getAttribute("aria-current")).toBe("location");
    expect(screen.getByText(/Risk register/)).toBeTruthy();
    expect(screen.getByText(/Pilot goals/)).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Chapter navigation" })).toBeNull();
    fireEvent.click(toc.getByTitle("Risks"));
    fireEvent.click(modes.getByText("Sectioned"));
    expect(toc.getByTitle("Risks").getAttribute("aria-current")).toBe("location");
    expect(screen.getByText(/Risk register/)).toBeTruthy();
    expect(screen.queryByText(/Decisions for review/)).toBeNull();
    expect(screen.queryByText(/Pilot goals/)).toBeNull();
  });

  it("keeps short pages continuous by default and allows distinct sections", () => {
    const text = "# Pilot\n\n## One\n\nFirst section\n\n## Two\n\nSecond section";
    renderPage({ doc: briefDoc({ title: "Pilot", content: text, body: text }) });
    expect(screen.getByRole("button", { name: "Continuous", pressed: true })).toBeTruthy();
    expect(screen.getByText(/Second section/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Sectioned" }));
    expect(screen.queryByText(/Second section/)).toBeNull();
  });

  it("omits the reading mode when there is only one chapter", () => {
    const text = "# Pilot\n\n## One\n\nFirst section\n\n### Detail\n\nBody";
    renderPage({ doc: briefDoc({ title: "Pilot", content: text, body: text }) });
    expect(screen.queryByRole("group", { name: "Reading mode" })).toBeNull();
  });

  it("gives standalone subsections a parent link outside the authored comment text", () => {
    const text = ["# Close brief", "## Overview", "A paragraph. ".repeat(400),
      "## Collections", "### Home", "One.", "### Plans", "Two."].join("\n");
    const { container } = renderPage({doc: briefDoc({ content: text, body: text })});
    const toc = within(screen.getByRole("navigation", { name: "Table of Contents" }));
    fireEvent.click(toc.getByRole("button", { name: "Collections" }));
    const index = within(screen.getByRole("navigation", { name: "Collections chapters" }));
    fireEvent.click(index.getByRole("button", { name: "Home" }));
    fireEvent.click(index.getByRole("button", { name: "Read section Home" }));
    const path = container.querySelector<HTMLElement>(".nr-section-path")!;
    expect(path.textContent).toContain("2.1");
    expect(container.querySelector(".lens-page-reader-body")?.textContent).not.toContain("Collections");
    fireEvent.click(within(path).getByRole("button", { name: "Collections" }));
    expect(screen.getByRole("navigation", { name: "Collections chapters" })).toBeTruthy();
    expect(container.querySelector(".nr-section-path")).toBeNull();
  });

  it("anchors an explicit review note to the chapter where the draft began", () => {
    const text = "# Pilot\n\n## First chapter\n\nIntro\n\n## Second chapter\n\nBody";
    const { createComment } = renderPage({ doc: briefDoc({ title: "Pilot", kind: "plans", status: "draft",
      section: "plans", content: text, body: text }) });
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    fireEvent.change(screen.getByPlaceholderText("Add a note to this section…"), { target: { value: "Review that" } });
    expect(createComment).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    expect(createComment).toHaveBeenCalledWith(expect.objectContaining({
      quote: "First chapter", quoteOffset: text.indexOf("First chapter"),
    }), "Review that");
  });

  it("C-044/C-045: draws Markdown through the renderer and components from the registry, with their source lines", () => {
    const { container } = renderPage();
    const markdown = screen.getAllByTestId("markdown").map((node) => node.textContent);
    // The title line is not repeated; the rest of the Markdown reads as written.
    expect(markdown).toEqual(["Opening words.", "Five cards are ready to close.", "The board moved.", "Closing words."]);
    expect(screen.getByTestId("ticket-close").textContent).toContain("Close T-603 with note");
    // Children render through the same registry.
    expect(screen.getByTestId("message-pm").textContent).toBe("Message the PM (read)");
    const ticket = container.querySelector('[data-page-block="TicketClose:20-22"]');
    expect(ticket?.getAttribute("data-start-line")).toBe("20");
    expect(ticket?.getAttribute("data-end-line")).toBe("22");
    expect(container.querySelector('[data-page-block="markdown:12-12"]')).toBeTruthy();
  });

  it("C-044/C-046: an unknown tag or an undeclared plugin shows a placeholder and the page still reads", () => {
    renderPage();
    expect(screen.getByRole("note", { name: "Missing plugin: <Mystery>" }).textContent).toContain(
      "No loaded plugin draws this part. The rest of the page still reads.",
    );
    // UsageMeter is registered, but its plugin (CLI Manager) is not on the plugins line.
    expect(screen.getByRole("note", { name: "Plugin not on this page: <UsageMeter>" }).textContent).toContain(
      "This part comes from CLI Manager. Add CLI Manager to the page's plugins to show it.",
    );
    expect(screen.queryByText("usage")).toBeNull();
    expect(screen.getByText("Closing words.")).toBeTruthy();
  });

  it("C-045: a component that fails to draw says so and the rest of the page still reads", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const registry = makeRegistry();
    registry.register({ tag: "Mystery", provider: PAGE_CORE, group: "Lens core", label: "Boom", props: [], render: () => { throw new Error("boom"); } });
    renderPage({ registry });
    expect(screen.getByRole("note", { name: "Could not draw: <Mystery>" })).toBeTruthy();
    expect(screen.getByText("Closing words.")).toBeTruthy();
    warn.mockRestore();
    error.mockRestore();
  });

  it("C-042: breadcrumb, owner, updated and the plugin chips", () => {
    const home = vi.fn();
    const section = vi.fn();
    renderPage({ onOpenNerveHome: home, onOpenSection: section });
    const crumb = screen.getByRole("navigation", { name: "Breadcrumb" });
    fireEvent.click(within(crumb).getByRole("button", { name: "Lens Nerve Center" }));
    expect(home).toHaveBeenCalled();
    // The section id is `specs`; Operator sees "Specs".
    fireEvent.click(within(crumb).getByRole("button", { name: "Specs" }));
    expect(section).toHaveBeenCalledWith("specs");
    expect(screen.getByRole("heading", { level: 1, name: "Close brief" })).toBeTruthy();
    expect(screen.getByText("updated 12m ago")).toBeTruthy();
    // The frontmatter author is only the owner fallback, shown as the owner.
    expect(screen.getByTitle("Owner: triage")).toBeTruthy();
    expect(screen.queryByText(/author/i)).toBeNull();
    // Declared plugins, the one with nothing loaded marked so.
    expect(screen.getByTitle("Action Board").textContent).toBe("Action Board");
    expect(screen.getByTitle("Nexus").getAttribute("data-loaded")).toBe("true");
    // No file path is shown as a label.
    expect(screen.queryByText(/close-brief\.md/)).toBeNull();
  });

  it("uses the same Documents section for a legacy doc's breadcrumb as the project index", () => {
    const openSection = vi.fn();
    renderPage({
      doc: briefDoc({ slug: "legacy-design", title: "Legacy design", category: null, repo: null }, "# Legacy design\n\nNo section header.\n"),
      onOpenSection: openSection,
    });
    const crumb = screen.getByRole("navigation", { name: "Breadcrumb" });
    fireEvent.click(within(crumb).getByRole("button"));
    expect(openSection).toHaveBeenCalledWith("documents");
  });

  it("C-042: the breadcrumb is plain text when nothing can be opened, and a plugin with nothing loaded says so", () => {
    const registry = createPageComponentRegistry();
    registerBriefBodyComponents(registry);
    renderPage({ registry });
    const crumb = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(within(crumb).queryAllByRole("button")).toHaveLength(0);
    expect(within(crumb).getByText("Specs")).toBeTruthy();
    expect(screen.getByTitle("Nexus is not loaded").getAttribute("data-loaded")).toBe("false");
  });

  it("C-047: the components outline names the plugin that draws each component", () => {
    const { container } = renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Page options" }));
    const toggle = screen.getByRole("button", { name: /Inspect components/ });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByText("<TicketClose> · Action Board")).toBeNull();
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "Page options" }));
    expect(screen.getByRole("button", {name: /Inspect components/}).getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('.lens-page-body')?.getAttribute("data-outline")).toBe("true");
    expect(screen.getByText("<TicketClose> · Action Board")).toBeTruthy();
    expect(screen.getByText("<MessagePM> · Action Board")).toBeTruthy();
    expect(screen.getByText("<BottomLine> · Lens core")).toBeTruthy();
    expect(screen.getByText("<Mystery> · no plugin")).toBeTruthy();
    // 7 tags on the page, counting the nested one.
    expect(toggle.textContent).toContain("7");
  });

  it("draws no frame or comment button around a part that draws nothing; the outline still names it", () => {
    const registry = makeRegistry();
    registry.register({
      tag: "Quiet",
      provider: "action-board",
      group: "Action Board",
      label: "Quiet",
      props: [],
      render: () => null,
      drawsNothing: () => true,
    });
    const content = BRIEF.replace("<Mystery />", "<Quiet />");
    const margins: PageMarginSlotProps[] = [];
    const actions: PageBlockActionSlotProps[] = [];
    cleanups.push(
      registerPageCommentsSlot({
        Margin: (props) => {
          margins.push(props);
          return null;
        },
        BlockAction: (props) => {
          actions.push(props);
          return null;
        },
      }),
    );
    const { container } = renderPage({ doc: briefDoc({}, content), registry });
    expect(container.querySelector('[data-page-block^="Quiet:"]')).toBeNull();
    expect(container.querySelector('[data-component="Quiet"]')).toBeNull();
    expect(actions.some((action) => action.block.tag === "Quiet")).toBe(false);
    expect(margins[margins.length - 1].blocks.some((block) => block.tag === "Quiet")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Page options" }));
    fireEvent.click(screen.getByRole("button", { name: /Inspect components/ }));
    const quiet = container.querySelector('[data-component="Quiet"]');
    expect(quiet?.getAttribute("data-state")).toBe("empty");
    expect(quiet?.textContent).toBe("<Quiet> · Action Board");
    expect(quiet?.closest("[data-page-block]")).toBeNull();
  });

  it("C-055: bottom line, stage tracker from the header, What changed", () => {
    renderPage();
    expect(screen.getByText("Bottom line")).toBeTruthy();
    const stages = screen.getByRole("list", { name: "Stage 3 of 4: Build" });
    const steps = within(stages).getAllByRole("listitem");
    expect(steps.map((step) => step.getAttribute("data-state"))).toEqual(["done", "done", "current", "next"]);
    expect(steps[2].getAttribute("aria-current")).toBe("step");
    expect(screen.getByRole("heading", { level: 2, name: "What changed" })).toBeTruthy();
  });

  it("slots: A4's owner chip, margin and part action get the page path and parts; B2's door gets the byline", () => {
    const owner = vi.fn((props: PageOwnerSlotProps) => <span>owner chip for {props.fallbackOwner}</span>);
    const margins: PageMarginSlotProps[] = [];
    const Margin = (props: PageMarginSlotProps) => {
      margins.push(props);
      return <aside aria-label="Page comments">margin</aside>;
    };
    const actions: PageBlockActionSlotProps[] = [];
    const Action = (props: PageBlockActionSlotProps) => {
      actions.push(props);
      return null;
    };
    cleanups.push(registerPageCommentsSlot({ OwnerChip: owner, Margin, BlockAction: Action }));
    cleanups.push(registerPageHistoryDoor(({ label, updatedAt }) => <button type="button">{label} ({updatedAt > 0 ? "door" : ""})</button>));
    renderPage();
    expect(screen.getByText("owner chip for triage")).toBeTruthy();
    expect(owner.mock.calls[0][0]).toMatchObject({ projectId: "project-1", pagePath: "/home/operator/project/.internal/docs/close-brief.md" });
    expect(screen.queryByTitle("Owner: triage")).toBeNull();
    expect(screen.getByRole("button", { name: "updated 12m ago (door)" })).toBeTruthy();
    const margin = margins[margins.length - 1];
    expect(margin.commentsEnabled).toBe(true);
    expect(margin.blocks.map((block) => block.id)).toEqual([
      "markdown:12-12",
      "BottomLine:14-16",
      "StageTrack:18-18",
      "TicketClose:20-22",
      "UsageMeter:24-24",
      "Mystery:26-26",
      "WhatChanged:28-30",
      "markdown:32-32",
    ]);
    expect(margin.blocks[3].anchorText).toBe('<TicketClose id="T-603" allowNote>');
    expect(margin.getBlockElement("TicketClose:20-22")?.getAttribute("data-start-line")).toBe("20");
    expect(new Set(actions.map((action) => action.block.id)).size).toBe(8);
  });

  it("slots: a page with comments off mounts no comments, only the scope (disabled) and the owner chip", () => {
    const margins: PageMarginSlotProps[] = [];
    const scopes: PageCommentsScopeSlotProps[] = [];
    const frames: string[] = [];
    const bodies: number[] = [];
    cleanups.push(
      registerPageCommentsSlot({
        Scope: (props) => {
          scopes.push(props);
          return <>{props.children}</>;
        },
        Body: ({ children }) => {
          bodies.push(1);
          return <>{children}</>;
        },
        BlockFrame: ({ block, children }) => {
          frames.push(block.id);
          return <>{children}</>;
        },
        OwnerChip: () => <span>owner chip</span>,
        Margin: (props) => (margins.push(props), null),
        BlockAction: () => <button type="button">comment</button>,
      }),
    );
    for (const content of [
      BRIEF.replace("stage: Build", "stage: Build\ncomments: off"),
      BRIEF.replace("template: brief", "template: brief\ncomments: false"),
    ]) {
      cleanup();
      renderPage({ doc: briefDoc({}, content) });
      expect(screen.getByText("owner chip")).toBeTruthy();
      expect(scopes[scopes.length - 1].enabled).toBe(false);
      expect(screen.queryByRole("button", { name: "comment" })).toBeNull();
    }
    expect(margins).toEqual([]);
    expect(frames).toEqual([]);
    expect(bodies).toEqual([]);
  });

  it("slots: Scope wraps the page with its drawn blocks, Body the body and BlockFrame each block; Edit turns comments off", () => {
    const scopes: PageCommentsScopeSlotProps[] = [];
    cleanups.push(
      registerPageCommentsSlot({
        Scope: (props) => {
          scopes.push(props);
          return <div data-testid="scope">{props.children}</div>;
        },
        Body: ({ children }) => <div data-testid="comments-body">{children}</div>,
        BlockFrame: ({ block, children }) => <div data-frame={block.id}>{children}</div>,
      }),
    );
    const writer = vi.fn<ProjectPageWriter>();
    const { container } = renderPage({ writer });
    const scope = scopes[scopes.length - 1];
    expect(scope).toMatchObject({ projectId: "project-1", pagePath: "/home/operator/project/.internal/docs/close-brief.md", enabled: true, fallbackOwner: "triage" });
    expect(scope.source.startsWith("---")).toBe(true);
    expect(within(screen.getByTestId("scope")).getByRole("heading", { level: 1, name: "Close brief" })).toBeTruthy();
    expect(within(screen.getByTestId("comments-body")).getByTestId("ticket-close")).toBeTruthy();
    expect(container.querySelector('[data-page-block="TicketClose:20-22"] > [data-frame="TicketClose:20-22"]')).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(scopes[scopes.length - 1].enabled).toBe(false);
    expect(screen.queryByTestId("comments-body")).toBeNull();
  });

  it("C-048: Edit shows the source; Save sends the hash of the source as opened and returns to Read", async () => {
    const writer = vi.fn<ProjectPageWriter>(async (input) => briefDoc({ updated_at: Date.now() }, input.content));
    const { saved } = renderPage({ writer });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editor = screen.getByLabelText("Page source") as HTMLTextAreaElement;
    expect(editor.value).toBe(BRIEF);
    const save = screen.getByRole("button", { name: "Save and return to Read" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(editor, { target: { value: `${BRIEF}\n\nOne more line.` } });
    fireEvent.click(save);
    await waitFor(() => expect(saved).toHaveBeenCalled());
    expect(writer).toHaveBeenCalledWith({
      projectId: "project-1",
      kind: "docs",
      slug: "close-brief",
      content: `${BRIEF}\n\nOne more line.`,
      expectedSha256: await sha256Hex(BRIEF),
    });
    expect(screen.queryByLabelText("Page source")).toBeNull();
    expect(screen.getByText(/One more line\./)).toBeTruthy();
  });

  it("keeps unsaved text when switching to Read without choosing Discard changes", () => {
    const writer = vi.fn<ProjectPageWriter>(async (input) => briefDoc({}, input.content));
    renderPage({ writer });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const draft = `${BRIEF}\n\nKeep this unsaved text.`;
    fireEvent.change(screen.getByLabelText("Page source"), { target: { value: draft } });
    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    if (!screen.queryByLabelText("Page source")) {
      fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    }
    expect((screen.getByLabelText("Page source") as HTMLTextAreaElement).value).toBe(draft);
    expect(writer).not.toHaveBeenCalled();
  });

  it("Read says unsaved text is kept in Edit, and Discard changes there drops it", () => {
    const writer = vi.fn<ProjectPageWriter>(async (input) => briefDoc({}, input.content));
    renderPage({ writer });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Page source"), { target: { value: `${BRIEF}\n\nKept.` } });
    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    expect(screen.queryByLabelText("Page source")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Your unsaved changes to this page are kept in Edit.");
    fireEvent.click(screen.getByRole("button", { name: "Back to Edit" }));
    expect((screen.getByLabelText("Page source") as HTMLTextAreaElement).value).toBe(`${BRIEF}\n\nKept.`);
    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(screen.queryByText(/kept in Edit/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect((screen.getByLabelText("Page source") as HTMLTextAreaElement).value).toBe(BRIEF);
    expect(writer).not.toHaveBeenCalled();
  });

  it("a breadcrumb leaves at once and the unsaved text stays with the page", () => {
    const openSection = vi.fn();
    const writer = vi.fn<ProjectPageWriter>(async (input) => briefDoc({}, input.content));
    const { unmount } = renderPageWithDrafts({ writer, onOpenSection: openSection });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Page source"), { target: { value: "mine" } });
    const crumb = screen.getByRole("navigation", { name: "Breadcrumb" });
    fireEvent.click(within(crumb).getByRole("button", { name: "Specs" }));
    expect(openSection).toHaveBeenCalledWith("specs");
    expect(screen.queryByRole("alert")).toBeNull();
    // The page is closed and opened again under the same host: the text is still there.
    unmount();
    renderPageWithDrafts({ writer });
    expect(screen.getByRole("status").textContent).toContain("kept in Edit");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect((screen.getByLabelText("Page source") as HTMLTextAreaElement).value).toBe("mine");
    expect(writer).not.toHaveBeenCalled();
  });

  it("does not discard a newer draft when a previous save finishes after Read and Edit", async () => {
    let finish!: (doc: ProjectDoc) => void;
    const deferred = new Promise<ProjectDoc>((resolve) => { finish = resolve; });
    const writer = vi.fn<ProjectPageWriter>(() => deferred);
    renderPage({ writer });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const submitted = `${BRIEF}\nFirst save.`;
    const newer = `${submitted}\nNew unsaved text.`;
    fireEvent.change(screen.getByLabelText("Page source"), { target: { value: submitted } });
    fireEvent.click(screen.getByRole("button", { name: "Save and return to Read" }));
    await waitFor(() => expect(writer).toHaveBeenCalledTimes(1));
    const read = screen.getByRole("button", { name: "Read" }) as HTMLButtonElement;
    if (read.disabled) {
      await act(async () => { finish(briefDoc({}, submitted)); });
      return;
    }
    fireEvent.click(read);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Page source"), { target: { value: newer } });
    await act(async () => { finish(briefDoc({}, submitted)); });
    if (!screen.queryByLabelText("Page source")) {
      fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    }
    expect((screen.getByLabelText("Page source") as HTMLTextAreaElement).value).toBe(newer);
  });

  it("does not silently discard unsaved text through the dashboard's outer Nerve Center button", async () => {
    const { ProjectNerveCenterTab } = await import("../projects-dashboard/ProjectNerveCenterTab");
    type Page = React.ComponentProps<typeof ProjectNerveCenterTab>["page"];
    const initialPage = { kind: "docs", slug: "close-brief" } as const;
    listProjectDocsMock.mockImplementation(async (_project, kind) => ({
      docs: kind === "docs" ? [briefDoc()] : [],
    }));
    readProjectDocMock.mockResolvedValue(briefDoc({ sha256: "same" }));
    function Harness() {
      const [page, setPage] = useState<Page>(initialPage);
      return (
        <PageComponentRegistryProvider registry={makeRegistry()}>
          <NerveHomeApiProvider api={createNerveHomeApi()}>
            <ProjectNerveCenterTab
              projectId="project-1" projectName="Lens" nerveRoot="/home/operator/project/.internal"
              page={page} target={{}} onPage={setPage} onTarget={() => {}}
              onOpenDocumentTab={() => {}} onOpenFolder={() => {}} trackers={null}
            />
          </NerveHomeApiProvider>
        </PageComponentRegistryProvider>
      );
    }
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const draft = `${BRIEF}\nMust not disappear from the project tab.`;
    fireEvent.change(await screen.findByLabelText("Page source"), { target: { value: draft } });
    fireEvent.click(within(screen.getByRole("navigation", { name: "Breadcrumb" })).getByRole("button", { name: "Lens Nerve Center" }));
    const keepEditing = screen.queryByRole("button", { name: "Keep editing" });
    if (keepEditing) fireEvent.click(keepEditing);
    if (!screen.queryByLabelText("Page source")) {
      const list = await screen.findByRole("list", { name: "All pages" });
      fireEvent.click(within(list).getByRole("button", { name: /Close brief/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    }
    expect((await screen.findByLabelText("Page source") as HTMLTextAreaElement).value).toBe(draft);
  });

  it("a save that lands after newer typing keeps the newer text on the saved revision and says the save landed", async () => {
    let finish!: (doc: ProjectDoc) => void;
    const writer = vi.fn<ProjectPageWriter>();
    writer.mockReturnValueOnce(new Promise<ProjectDoc>((resolve) => (finish = resolve)));
    writer.mockImplementation(async (input) => briefDoc({ sha256: "third" }, input.content));
    renderPage({ writer, doc: briefDoc({ sha256: "first" }) });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Page source"), { target: { value: "A" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and return to Read" }));
    await waitFor(() => expect(writer).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    // The first save is still out: this editor waits for it.
    expect((screen.getByRole("button", { name: "Save and return to Read" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Page source"), { target: { value: "AB" } });
    await act(async () => finish(briefDoc({ sha256: "second", updated_at: Date.now() + 1000 }, "A")));
    expect((screen.getByLabelText("Page source") as HTMLTextAreaElement).value).toBe("AB");
    expect(screen.getByRole("status").textContent).toContain("Your earlier save landed.");
    fireEvent.click(screen.getByRole("button", { name: "Save and return to Read" }));
    await waitFor(() => expect(writer).toHaveBeenCalledTimes(2));
    // The second save is checked against the revision the first one wrote.
    expect(writer.mock.calls[1][0]).toMatchObject({ content: "AB", expectedSha256: "second" });
  });

  it("the byline replaces the old header chips and the folded outline row", () => {
    const { container } = renderPage({
      doc: briefDoc({ status: "active", importance: "normal", depends_on: ["missing-page"] }, `${BRIEF}\n## One\n\nA.\n\n## Two\n\nB.\n`),
    });
    expect(container.querySelector('[aria-label="Header"]')).toBeNull();
    expect(container.querySelector('[aria-label="Other header keys"]')).toBeNull();
    expect(container.querySelector(".lens-project-doc-outline")).toBeNull();
    expect(screen.queryByText("normal")).toBeNull();
    // Links to other pages stay.
    expect(container.querySelector('[aria-label="Links"]')?.textContent).toContain("missing-page");
  });

  it("one way back: the breadcrumb and Open in its own tab are in the page header, even while it loads", () => {
    const home = vi.fn();
    const ownTab = vi.fn();
    const view = (doc: ProjectDoc | null) => (
      <PageComponentRegistryProvider registry={makeRegistry()}>
        <ProjectDocumentView
          commentState={NO_COMMENTS}
          doc={doc}
          error=""
          lookup={new Map()}
          onCreateComment={vi.fn()}
          onFollowWikiLink={vi.fn()}
          onOpenTicket={vi.fn()}
          onReplyComment={vi.fn()}
          onResolveComment={vi.fn()}
          projectId="project-1"
          projectName="Lens"
          onOpenNerveHome={home}
          onOpenInOwnTab={ownTab}
        />
      </PageComponentRegistryProvider>
    );
    const { rerender } = render(view(null));
    expect(screen.getByText("Loading document...")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("navigation", { name: "Breadcrumb" })).getByRole("button", { name: "Lens Nerve Center" }));
    expect(home).toHaveBeenCalledTimes(1);
    rerender(view(briefDoc()));
    const actions = screen.getByRole("heading", { level: 1, name: "Close brief" }).closest("header")!;
    fireEvent.click(within(actions).getByRole("button", { name: "Page options" }));
    fireEvent.click(within(actions).getByRole("button", { name: "Open in its own tab" }));
    expect(ownTab).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Nerve Center" })).toBeNull();
  });

  it("a sibling tab in the same leaf unmounts the page's host; the draft is there when the tab comes back", () => {
    // Reviewer, hold 3 finding 1: hosts share the app's drafts, which outlive any host's mount.
    const key = pageDraftKey("project-1", "/home/operator/project/.internal/docs/close-brief.md");
    APP_PAGE_DRAFTS.set(key, undefined);
    const writer = vi.fn<ProjectPageWriter>(async (input) => briefDoc({}, input.content));
    const host = () => (
      <PageDraftsProvider>
        <PageComponentRegistryProvider registry={makeRegistry()}>
          <ProjectDocumentView
            commentState={NO_COMMENTS}
            doc={briefDoc()}
            error=""
            lookup={new Map()}
            onCreateComment={vi.fn()}
            onFollowWikiLink={vi.fn()}
            onOpenTicket={vi.fn()}
            onReplyComment={vi.fn()}
            onResolveComment={vi.fn()}
            projectId="project-1"
            pageWriter={writer}
            pageSourceEditor={FakeEditor}
          />
        </PageComponentRegistryProvider>
      </PageDraftsProvider>
    );
    try {
      const first = render(host());
      fireEvent.click(screen.getByRole("button", { name: "Edit" }));
      fireEvent.change(screen.getByLabelText("Page source"), { target: { value: `${BRIEF}\nKept across a sibling tab.` } });
      // The sibling tab is selected: the whole host unmounts.
      first.unmount();
      render(host());
      expect(screen.getByRole("status").textContent).toContain("kept in Edit");
      fireEvent.click(screen.getByRole("button", { name: "Edit" }));
      expect((screen.getByLabelText("Page source") as HTMLTextAreaElement).value).toBe(`${BRIEF}\nKept across a sibling tab.`);
      expect(writer).not.toHaveBeenCalled();
    } finally {
      APP_PAGE_DRAFTS.set(key, undefined);
    }
  });

  it("Discard in Read while a save is out drops the text but not the save's fence; re-edited text waits for it", async () => {
    // Reviewer, hold 3 finding 2.
    let finish!: (doc: ProjectDoc) => void;
    const writer = vi.fn<ProjectPageWriter>();
    writer.mockReturnValueOnce(new Promise<ProjectDoc>((resolve) => (finish = resolve)));
    writer.mockImplementation(async (input) => briefDoc({ sha256: "third" }, input.content));
    renderPage({ writer, doc: briefDoc({ sha256: "first" }) });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Page source"), { target: { value: "A" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and return to Read" }));
    await waitFor(() => expect(writer).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Page source"), { target: { value: "C" } });
    // Save A is still out: no second write goes until it settles.
    const save = screen.getByRole("button", { name: "Save and return to Read" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(writer).toHaveBeenCalledTimes(1);
    await act(async () => finish(briefDoc({ sha256: "second", updated_at: Date.now() + 1000 }, "A")));
    expect((screen.getByLabelText("Page source") as HTMLTextAreaElement).value).toBe("C");
    fireEvent.click(screen.getByRole("button", { name: "Save and return to Read" }));
    await waitFor(() => expect(writer).toHaveBeenCalledTimes(2));
    expect(writer.mock.calls[1][0]).toMatchObject({ content: "C", expectedSha256: "second" });
  });

  it("one editor per page: a second copy says Editing in another tab, and no copy writes over text it did not type", () => {
    // Reviewer, hold 4 finding 1: the page open in the Nerve Center and in its own tab.
    const drafts = createPageDraftStore();
    const writer = vi.fn<ProjectPageWriter>(async (input) => briefDoc({}, input.content));
    const ownTab = vi.fn();
    const copy = (label: string, inNerveCenter: boolean) => (
      <section aria-label={label}>
        <ProjectDocumentView
          commentState={NO_COMMENTS}
          doc={briefDoc()}
          error=""
          lookup={new Map()}
          onCreateComment={vi.fn()}
          onFollowWikiLink={vi.fn()}
          onOpenTicket={vi.fn()}
          onReplyComment={vi.fn()}
          onResolveComment={vi.fn()}
          projectId="project-1"
          pageWriter={writer}
          pageSourceEditor={FakeEditor}
          {...(inNerveCenter ? { onOpenInOwnTab: ownTab } : {})}
        />
      </section>
    );
    const tree = (withOwnTab: boolean) => (
      <PageDraftsProvider store={drafts}>
        <PageComponentRegistryProvider registry={makeRegistry()}>
          {copy("Nerve Center copy", true)}
          {withOwnTab ? copy("Own tab copy", false) : null}
        </PageComponentRegistryProvider>
      </PageDraftsProvider>
    );
    const { rerender } = render(tree(true));
    const nerve = () => within(screen.getByRole("region", { name: "Nerve Center copy" }));
    const own = () => within(screen.getByRole("region", { name: "Own tab copy" }));
    fireEvent.click(nerve().getByRole("button", { name: "Edit" }));
    fireEvent.change(nerve().getByLabelText("Page source"), { target: { value: `${BRIEF}\nA` } });
    // The other copy cannot open a second editor.
    expect(own().getByRole("status").textContent).toContain("Editing in another tab.");
    fireEvent.click(own().getByRole("button", { name: "Edit" }));
    expect(own().queryByLabelText("Page source")).toBeNull();
    // Edit moves; the text moves with it.
    fireEvent.click(own().getByRole("button", { name: "Edit here instead" }));
    expect((own().getByLabelText("Page source") as HTMLTextAreaElement).value).toBe(`${BRIEF}\nA`);
    expect(nerve().queryByLabelText("Page source")).toBeNull();
    fireEvent.change(own().getByLabelText("Page source"), { target: { value: `${BRIEF}\nA\nB` } });
    // The older copy can neither save nor discard the newer text, and can switch to the editor.
    expect(nerve().queryByRole("button", { name: "Save and return to Read" })).toBeNull();
    expect(nerve().queryByRole("button", { name: "Discard changes" })).toBeNull();
    fireEvent.click(nerve().getByRole("button", { name: "Switch there" }));
    expect(ownTab).toHaveBeenCalledTimes(1);
    expect(writer).not.toHaveBeenCalled();
    // The own tab closes and the Nerve Center copy edits again: B is still there.
    rerender(tree(false));
    expect(nerve().getByRole("status").textContent).toContain("kept in Edit");
    fireEvent.click(nerve().getByRole("button", { name: "Edit" }));
    expect((nerve().getByLabelText("Page source") as HTMLTextAreaElement).value).toBe(`${BRIEF}\nA\nB`);
  });

  it("Edit here waits for the other copy's save, then opens on the revision that save confirmed", async () => {
    // Reviewer, formal hold on a01b3949, finding 2: defer Save A in the Nerve Center, try to
    // take Edit over in the page's own tab, let A succeed, type B: B's write uses A's SHA.
    // Hold 6: the old and the saved revision carry the SAME file time; lineage decides.
    const MTIME = 1_764_000_000_000;
    const drafts = createPageDraftStore();
    let finish!: (doc: ProjectDoc) => void;
    const writer = vi.fn<ProjectPageWriter>();
    writer.mockReturnValueOnce(new Promise<ProjectDoc>((resolve) => (finish = resolve)));
    writer.mockImplementation(async (input) => briefDoc({ sha256: "sha-B", updated_at: Date.now() + 2000 }, input.content));
    const copy = (label: string, inNerveCenter: boolean) => (
      <section aria-label={label}>
        <ProjectDocumentView
          commentState={NO_COMMENTS}
          doc={briefDoc({ sha256: "sha-0", updated_at: MTIME })}
          error=""
          lookup={new Map()}
          onCreateComment={vi.fn()}
          onFollowWikiLink={vi.fn()}
          onOpenTicket={vi.fn()}
          onReplyComment={vi.fn()}
          onResolveComment={vi.fn()}
          projectId="project-1"
          pageWriter={writer}
          pageSourceEditor={FakeEditor}
          {...(inNerveCenter ? { onOpenInOwnTab: vi.fn() } : {})}
        />
      </section>
    );
    render(
      <PageDraftsProvider store={drafts}>
        <PageComponentRegistryProvider registry={makeRegistry()}>
          {copy("Nerve Center copy", true)}
          {copy("Own tab copy", false)}
        </PageComponentRegistryProvider>
      </PageDraftsProvider>,
    );
    const nerve = () => within(screen.getByRole("region", { name: "Nerve Center copy" }));
    const own = () => within(screen.getByRole("region", { name: "Own tab copy" }));
    fireEvent.click(nerve().getByRole("button", { name: "Edit" }));
    fireEvent.change(nerve().getByLabelText("Page source"), { target: { value: "A" } });
    fireEvent.click(nerve().getByRole("button", { name: "Save and return to Read" }));
    await waitFor(() => expect(writer).toHaveBeenCalledTimes(1));
    // While A is out, Edit cannot move here.
    const editHere = own().getByRole("button", { name: "Edit here instead" }) as HTMLButtonElement;
    expect(editHere.disabled).toBe(true);
    expect(editHere.title).toBe("Saving… try again in a moment");
    fireEvent.click(editHere);
    expect(own().queryByLabelText("Page source")).toBeNull();
    // A succeeds; nothing was typed after it.
    await act(async () => finish(briefDoc({ sha256: "sha-A", updated_at: MTIME }, "A")));
    expect(own().queryByText("Editing in another tab.")).toBeNull();
    // Edit in the own tab opens on A, the confirmed revision, not this copy's older read.
    fireEvent.click(own().getByRole("button", { name: "Edit" }));
    const editor = own().getByLabelText("Page source") as HTMLTextAreaElement;
    expect(editor.value).toBe("A");
    fireEvent.change(editor, { target: { value: "A\nB" } });
    fireEvent.click(own().getByRole("button", { name: "Save and return to Read" }));
    await waitFor(() => expect(writer).toHaveBeenCalledTimes(2));
    expect(writer.mock.calls[1][0]).toMatchObject({ content: "A\nB", expectedSha256: "sha-A" });
  });

  it("after a real outside change with an older file time, Load the newer version wins over an earlier save's receipt", async () => {
    // Reviewer, hold 6: a genuine replacement (sha-X) whose preserved mtime is older than the
    // receipt's must still become the edit base once it is read again.
    const drafts = createPageDraftStore();
    let finish!: (doc: ProjectDoc) => void;
    const savedA = briefDoc({ sha256: "sha-A", updated_at: 2_000 }, "A");
    const outside = briefDoc({ sha256: "sha-X", updated_at: 1_000 }, "X from outside");
    const writer = vi.fn<ProjectPageWriter>();
    writer.mockReturnValueOnce(new Promise<ProjectDoc>((resolve) => (finish = resolve)));
    // The own tab's first try is refused: the file on disk is X now.
    writer.mockRejectedValueOnce(new PageChangedError());
    writer.mockImplementation(async (input) => briefDoc({ sha256: "sha-Y", updated_at: 500 }, input.content));
    function Copy({ label, inNerveCenter }: { label: string; inNerveCenter: boolean }) {
      const [shown, setShown] = useState(() => briefDoc({ sha256: "sha-0", updated_at: 1_500 }));
      return (
        <section aria-label={label}>
          <ProjectDocumentView
            commentState={NO_COMMENTS}
            doc={shown}
            error=""
            lookup={new Map()}
            onCreateComment={vi.fn()}
            onFollowWikiLink={vi.fn()}
            onOpenTicket={vi.fn()}
            onReplyComment={vi.fn()}
            onResolveComment={vi.fn()}
            projectId="project-1"
            pageWriter={writer}
            pageSourceEditor={FakeEditor}
            onReload={() => setShown(outside)}
            {...(inNerveCenter ? { onOpenInOwnTab: vi.fn() } : {})}
          />
        </section>
      );
    }
    render(
      <PageDraftsProvider store={drafts}>
        <PageComponentRegistryProvider registry={makeRegistry()}>
          <Copy label="Nerve Center copy" inNerveCenter />
          <Copy label="Own tab copy" inNerveCenter={false} />
        </PageComponentRegistryProvider>
      </PageDraftsProvider>,
    );
    const nerve = () => within(screen.getByRole("region", { name: "Nerve Center copy" }));
    const own = () => within(screen.getByRole("region", { name: "Own tab copy" }));
    // Save A (sha-0 -> sha-A) from the Nerve Center copy.
    fireEvent.click(nerve().getByRole("button", { name: "Edit" }));
    fireEvent.change(nerve().getByLabelText("Page source"), { target: { value: "A" } });
    fireEvent.click(nerve().getByRole("button", { name: "Save and return to Read" }));
    await waitFor(() => expect(writer).toHaveBeenCalledTimes(1));
    await act(async () => finish(savedA));
    // The own tab still shows sha-0, so it edits from A.
    fireEvent.click(own().getByRole("button", { name: "Edit" }));
    expect((own().getByLabelText("Page source") as HTMLTextAreaElement).value).toBe("A");
    fireEvent.change(own().getByLabelText("Page source"), { target: { value: "A then mine" } });
    fireEvent.click(own().getByRole("button", { name: "Save and return to Read" }));
    // Refused: X replaced the page from outside. Load it.
    fireEvent.click(await own().findByRole("button", { name: "Load the newer version" }));
    // The fresh read (sha-X, older file time) is the base, not the receipt's A.
    fireEvent.click(own().getByRole("button", { name: "Edit" }));
    expect((own().getByLabelText("Page source") as HTMLTextAreaElement).value).toBe("X from outside");
    fireEvent.change(own().getByLabelText("Page source"), { target: { value: "X then mine" } });
    fireEvent.click(own().getByRole("button", { name: "Save and return to Read" }));
    await waitFor(() => expect(writer).toHaveBeenCalledTimes(3));
    expect(writer.mock.calls[2][0]).toMatchObject({ content: "X then mine", expectedSha256: "sha-X" });
  });

  it("C-048: a refused save keeps the edits and offers the newer version", async () => {
    const writer = vi.fn<ProjectPageWriter>(async () => {
      throw new PageChangedError();
    });
    renderPage({ writer });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Page source"), { target: { value: "mine" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and return to Read" }));
    expect((await screen.findByRole("alert")).textContent).toContain("This page changed since you opened it, so nothing was saved.");
    expect((screen.getByLabelText("Page source") as HTMLTextAreaElement).value).toBe("mine");
    expect(screen.getByRole("button", { name: "Load the newer version" })).toBeTruthy();
  });

  it("C-048: the backend's page_changed refusal offers the newer version; its page_missing says the page is gone", async () => {
    const refusal = (code: string) => Object.assign(new Error("refused"), { code, currentSha256: "abc" });
    const writer = vi.fn<ProjectPageWriter>();
    writer.mockRejectedValueOnce(refusal("page_changed")).mockRejectedValueOnce(refusal("page_missing"));
    renderPage({ writer, doc: Object.assign(briefDoc(), { sha256: "read-hash" }) });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Page source"), { target: { value: "mine" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and return to Read" }));
    expect(await screen.findByRole("button", { name: "Load the newer version" })).toBeTruthy();
    // The hash the backend sent with the read is the one sent back.
    expect(writer.mock.calls[0][0].expectedSha256).toBe("read-hash");
    expect(screen.getByRole("button", { name: "Save and return to Read" }).hasAttribute("disabled")).toBe(true);
    readProjectDocMock.mockResolvedValueOnce(briefDoc({ sha256: "c".repeat(64) }, "another version"));
    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    fireEvent.click(await screen.findByRole("button", { name: "Replace saved page with my draft" }));
    expect((await screen.findByRole("alert")).textContent).toContain("This page is no longer there");
  });

  it("requires another comparison after a second editor saves during review and records the true predecessor", async () => {
    const base = briefDoc({ sha256: "a".repeat(64) });
    const drafts = createPageDraftStore();
    const key = pageDraftKey(base.project_id, base.path);
    let disk = briefDoc({ sha256: "b".repeat(64) }, "Other editor's first change");
    const writer = vi.fn<ProjectPageWriter>(async input => {
      if (input.expectedSha256 !== disk.sha256) throw new PageChangedError();
      disk = briefDoc({ sha256: "d".repeat(64) }, input.content);
      return disk;
    });
    readProjectDocMock.mockImplementation(async () => disk);
    const { saved } = renderPage({ writer, doc: base, drafts });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editor = screen.getByLabelText("Page source") as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "My original draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and return to Read" }));
    fireEvent.click(await screen.findByRole("button", { name: "Compare" }));
    const replace = { name: "Replace saved page with my draft" };
    const first = await screen.findByRole("button", replace);
    expect(screen.getByRole("region", { name: "On disk" }).textContent).toContain("Other editor's first change");
    expect(screen.getByRole("region", { name: "Your draft" }).textContent).toContain("My original draft");
    disk = briefDoc({ sha256: "c".repeat(64) }, "Other editor's second change");
    fireEvent.click(first);
    await screen.findByRole("button", { name: "Compare" });
    expect(writer.mock.calls[1][0].expectedSha256).toBe("b".repeat(64));
    expect(screen.queryByRole("button", replace)).toBeNull();
    expect(editor.value).toBe("My original draft");
    expect(saved).not.toHaveBeenCalled();
    expect(disk.content).toBe("Other editor's second change");
    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    await screen.findByRole("button", replace);
    fireEvent.change(editor, { target: { value: "My merged draft" } });
    expect(screen.queryByRole("button", replace)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    fireEvent.click(await screen.findByRole("button", replace));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(disk.content).toBe("My merged draft");
    expect(drafts.receipts(key)).toEqual([{ replaced: "c".repeat(64), doc: disk }]);
    expect(drafts.get(key)).toBeUndefined();
  });

  it("C-048: with no writer the page is read-only (no Edit)", () => {
    renderPage();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });

  it("C-049/C-050/C-051: the palette lists core and declared plugins, inserts at the cursor, adds a plugin; Make a component requires review", () => {
    renderPage({ writer: vi.fn() });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const palette = screen.getByRole("complementary", { name: "Insert component" });
    const groups = within(palette).getAllByRole("group").map((group) => group.getAttribute("aria-label"));
    // Core first, then the declared plugins in order; CLI Manager is not declared.
    expect(groups).toEqual(["Lens core", "Action Board", "Nexus", "More"]);
    expect(within(palette).queryByRole("button", { name: "<UsageMeter>" })).toBeNull();

    // Insert at the cursor: line 9 is blank, so the tag goes there.
    fireEvent.change(screen.getByLabelText("Cursor line"), { target: { value: "9" } });
    fireEvent.click(within(palette).getByRole("button", { name: "<TicketClose>" }));
    const source = () => (screen.getByLabelText("Page source") as HTMLTextAreaElement).value;
    expect(source().split("\n")[8]).toBe('<TicketClose id="" allowNote />');

    // Add a plugin edits the plugins line and its components join the palette.
    fireEvent.click(within(palette).getByRole("button", { name: "Add a plugin" }));
    const choices = within(palette).getByRole("group", { name: "Plugins to add" });
    expect(within(choices).getAllByRole("button").map((button) => button.textContent)).toEqual(["CLI Manager"]);
    fireEvent.click(within(choices).getByRole("button", { name: "CLI Manager" }));
    expect(source()).toContain("plugins: [action-board, nexus, cli-proxy]");
    expect(within(palette).getByRole("button", { name: "<UsageMeter>" })).toBeTruthy();

    const make = within(palette).getByRole("button", { name: "Make a component" }) as HTMLButtonElement;
    fireEvent.click(make);
    expect(screen.getByText(/reviewer must approve/)).toBeTruthy();
    expect((screen.getByRole("button", {name:"Save for review"}) as HTMLButtonElement).disabled).toBe(true);
  });

  it("C-048: Edit lists problems in the source as they are typed", () => {
    renderPage({ writer: vi.fn() });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Page source"), { target: { value: "# T\n\n<Decision id=\"D-1\">\nopen" } });
    const problems = screen.getByRole("list", { name: "Problems in this page" });
    expect(problems.textContent).toContain("Line 3");
    expect(problems.textContent).toContain("<Decision> is never closed");
  });
});

describe("checkThenWritePage (guarded compatibility writer)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("refuses when the file changed since it was opened, and writes when it did not", async () => {
    const identity = { project_id: "p", kind: "docs", slug: "s" };
    readProjectDocMock.mockResolvedValue({ ...identity, content: "newer", sha256: await sha256Hex("newer") });
    await expect(
      checkThenWritePage({ projectId: "p", kind: "docs", slug: "s", content: "mine", expectedSha256: await sha256Hex("older") }),
    ).rejects.toBeInstanceOf(PageChangedError);
    expect(writeProjectDocMock).not.toHaveBeenCalled();

    readProjectDocMock.mockResolvedValue({ ...identity, content: "older" });
    await expect(checkThenWritePage({
      projectId: "p", kind: "docs", slug: "s", content: "mine", expectedSha256: await sha256Hex("older"),
    })).rejects.toBeInstanceOf(PageChangedError);
    expect(writeProjectDocMock).not.toHaveBeenCalled();
    readProjectDocMock.mockResolvedValue({ ...identity, content: "older", sha256: await sha256Hex("older") });
    writeProjectDocMock.mockResolvedValue({ content: "mine" });
    await act(async () => {
      await checkThenWritePage({ projectId: "p", kind: "docs", slug: "s", content: "mine", expectedSha256: await sha256Hex("older") });
    });
    expect(writeProjectDocMock).toHaveBeenCalledWith("p", "docs", "s", "mine", { expected_sha256: await sha256Hex("older") });
  });
});

describe("a same page read again (the page comments' file watcher)", () => {
  const cleanups: Array<() => void> = [];
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    cleanup();
    while (cleanups.length) cleanups.pop()!();
  });

  it("keeps the page and an unsent comment draft mounted while it reads, then hands the comments the new source", async () => {
    const scopes: PageCommentsScopeSlotProps[] = [];
    let scopeMounts = 0;
    function DraftScope(props: PageCommentsScopeSlotProps) {
      React.useEffect(() => {
        scopeMounts += 1;
      }, []);
      scopes.push(props);
      return (
        <div>
          <textarea aria-label="Unsent reply" defaultValue="" />
          {props.children}
        </div>
      );
    }
    cleanups.push(registerPageCommentsSlot({ Scope: DraftScope }));
    listProjectDocsMock.mockResolvedValue({ docs: [] });
    let finishRead: (doc: ProjectDoc) => void = () => {};
    readProjectDocMock
      .mockResolvedValueOnce(briefDoc({ sha256: "first" }))
      .mockReturnValueOnce(new Promise<ProjectDoc>((resolve) => (finishRead = resolve)));
    const { ProjectDocumentPane } = await import("./ProjectDocumentSurface");
    render(
      <ProjectDocumentPane
        documentRef={{ projectId: "project-1", kind: "docs", slug: "close-brief" }}
        onOpenDocument={vi.fn()}
      />,
    );
    await screen.findByRole("heading", { level: 1, name: "Close brief" });
    fireEvent.change(screen.getByLabelText("Unsent reply"), { target: { value: "half a reply" } });
    act(() => scopes[scopes.length - 1].onPageChanged?.());
    expect(readProjectDocMock).toHaveBeenCalledTimes(2);
    // While the newer version is read, the page and its comment draft stay.
    expect(screen.queryByText("Loading document...")).toBeNull();
    expect((screen.getByLabelText("Unsent reply") as HTMLTextAreaElement).value).toBe("half a reply");
    await act(async () => {
      finishRead(briefDoc({ sha256: "second", updated_at: Date.now() }, BRIEF.replace("Opening words.", "Changed words.")));
    });
    await waitFor(() => expect(scopes[scopes.length - 1].source).toContain("Changed words."));
    expect((screen.getByLabelText("Unsent reply") as HTMLTextAreaElement).value).toBe("half a reply");
    expect(scopeMounts).toBe(1);
  });

  it("keeps Edit text over the newer version, and its Save is checked against the version it was typed on", async () => {
    const writer = vi.fn<ProjectPageWriter>(async () => {
      throw new PageChangedError();
    });
    const view = (doc: ProjectDoc) => (
      <PageComponentRegistryProvider registry={makeRegistry()}>
        <ProjectDocumentView
          commentState={NO_COMMENTS}
          doc={doc}
          error=""
          lookup={new Map()}
          onCreateComment={vi.fn()}
          onFollowWikiLink={vi.fn()}
          onOpenTicket={vi.fn()}
          onReplyComment={vi.fn()}
          onResolveComment={vi.fn()}
          projectId="project-1"
          pageWriter={writer}
          pageSourceEditor={FakeEditor}
        />
      </PageComponentRegistryProvider>
    );
    const { rerender } = render(view(briefDoc({ sha256: "first" })));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Page source"), { target: { value: "mine" } });
    rerender(view(briefDoc({ sha256: "second", updated_at: Date.now() + 1000 }, `${BRIEF}\nTheirs.`)));
    expect((screen.getByLabelText("Page source") as HTMLTextAreaElement).value).toBe("mine");
    fireEvent.click(screen.getByRole("button", { name: "Save and return to Read" }));
    expect(await screen.findByRole("button", { name: "Load the newer version" })).toBeTruthy();
    expect(writer.mock.calls[0][0].expectedSha256).toBe("first");
  });
});

describe("C-043: Mark read on a page", () => {
  afterEach(cleanup);
  const PATH = "/home/operator/project/.internal/docs/close-brief.md";

  /** A section row's read chip elsewhere in the app, reading the same receipts. */
  function SectionChip() {
    const reads = useNerveReadPages("project-1");
    return <span data-testid="section-chip">{reads ? reads.get(PATH) ?? "new" : ""}</span>;
  }

  function renderWithReads(
    backend: Parameters<typeof createNerveHomeApi>[0],
    writer: ProjectPageWriter = vi.fn<ProjectPageWriter>(),
  ) {
    function PageWithSave() {
      const [doc, setDoc] = useState(() => briefDoc({ sha256: "x" }));
      return (
        <ProjectDocumentView
          commentState={NO_COMMENTS}
          doc={doc}
          error=""
          lookup={new Map()}
          onCreateComment={vi.fn()}
          onFollowWikiLink={vi.fn()}
          onOpenTicket={vi.fn()}
          onReplyComment={vi.fn()}
          onResolveComment={vi.fn()}
          projectId="project-1"
          pageWriter={writer}
          pageSourceEditor={FakeEditor}
          onDocSaved={setDoc}
        />
      );
    }
    return render(
      <NerveHomeApiProvider api={createNerveHomeApi(backend)}>
        <SectionChip />
        <PageComponentRegistryProvider registry={makeRegistry()}>
          <PageWithSave />
        </PageComponentRegistryProvider>
      </NerveHomeApiProvider>,
    );
  }

  it("marks the page read and unread through the receipt, and the toggle follows the receipts", async () => {
    let reads: HostProjectPageRead[] = [];
    const markProjectPageRead = vi.fn(async (_projectId: string, path: string, read: boolean) => {
      const receipt = { path, read_at: 1, read_sha256: "x", changed_since_read: false };
      reads = read ? [receipt] : [];
      return { read: read ? receipt : null };
    });
    renderWithReads({
      listProjectPageReads: async () => ({ project_id: "project-1", reads }),
      markProjectPageRead,
    });
    const toggle = await screen.findByRole("button", { name: "Mark as read" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.textContent).toBe("Mark as read");
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.getByRole("button", { name: "Mark as read" }).getAttribute("aria-pressed")).toBe("true"));
    expect(markProjectPageRead).toHaveBeenLastCalledWith("project-1", PATH, true);
    // The section's chip reads the receipts again too.
    await waitFor(() => expect(screen.getByTestId("section-chip").textContent).toBe("read"));
    expect(screen.getByRole("button", { name: "Mark as read" }).textContent).toBe("Read");
    // A quiet "✓ Read" mark, not the pressed look of the Read / Edit switch.
    const mark = screen.getByRole("button", { name: "Mark as read" });
    expect(mark.className).toBe("lens-page-read-mark");
    expect(mark.querySelector("svg")).not.toBeNull();
    // While reading, Edit is the only mode switch.
    expect(screen.queryByRole("button", { name: "Read" })).toBeNull();
    expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Mark as read" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Mark as read" }).getAttribute("aria-pressed")).toBe("false"));
    expect(markProjectPageRead).toHaveBeenLastCalledWith("project-1", PATH, false);
  });

  it("shows the new revision as changed after saving a previously read page", async () => {
    let changed = false;
    const markProjectPageRead = vi.fn(async () => ({ read: null }));
    renderWithReads({
      listProjectPageReads: async () => ({
        project_id: "project-1",
        reads: [{ path: PATH, read_at: 1, read_sha256: "x", changed_since_read: changed }],
      }),
      markProjectPageRead,
    }, async (input) => {
      changed = true;
      return briefDoc({ sha256: "new", updated_at: Date.now() }, input.content);
    });
    const toggle = await screen.findByRole("button", { name: "Mark as read" });
    await waitFor(() => expect(toggle.getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Page source"), { target: { value: `${BRIEF}\nNew revision.` } });
    fireEvent.click(screen.getByRole("button", { name: "Save and return to Read" }));
    await waitFor(() => expect(screen.queryByLabelText("Page source")).toBeNull());
    await waitFor(() => expect(screen.getByRole("button", { name: "Mark as read" }).getAttribute("aria-pressed")).toBe("false"));
    expect(screen.getByRole("button", { name: "Mark as read" }).getAttribute("data-read-state")).toBe("changed");
    expect(markProjectPageRead).not.toHaveBeenCalled();
  });

  it("a page changed since it was read offers Mark read again; no read state shows no toggle", async () => {
    renderWithReads({
      listProjectPageReads: async () => ({
        project_id: "project-1",
        reads: [{ path: PATH, read_at: 1, read_sha256: "old", changed_since_read: true }],
      }),
      markProjectPageRead: vi.fn(async () => ({ read: null })),
    });
    const toggle = await screen.findByRole("button", { name: "Mark as read" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.getAttribute("data-read-state")).toBe("changed");
    cleanup();
    renderWithReads({ listProjectPageReads: async () => ({ project_id: "project-1", reads: [] }) });
    await screen.findByRole("heading", { level: 1, name: "Close brief" });
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Mark as read" })).toBeNull();
  });
});

describe("guardedWritePage (the pane's default Save)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("sends the opened hash to the backend, which refuses a changed page itself", async () => {
    const { guardedWritePage } = await import("./ProjectDocumentSurface");
    writeProjectDocMock.mockResolvedValue({ content: "mine" });
    await guardedWritePage({ projectId: "p", kind: "docs", slug: "s", content: "mine", expectedSha256: "abc123" });
    expect(writeProjectDocMock).toHaveBeenCalledWith("p", "docs", "s", "mine", { expected_sha256: "abc123" });
    expect(readProjectDocMock).not.toHaveBeenCalled();
  });
});

it("opens a long plan at its first chapter and navigates to a specific nested heading", () => {
  const text = ["# Close brief", "## Approach", "Same agent. ".repeat(400), "## Migration", "### Phase 4", "Transfer without a rename"].join("\n");
  renderPage({doc: briefDoc({ content: text, body: text })});
  expect(screen.queryByText(/Transfer without/)).toBeNull();
  const toc = screen.getByRole("navigation", { name: "Table of Contents" });
  fireEvent.click(within(toc).getAllByText("Phase 4")[0]);
  expect(screen.getByText(/Transfer without/)).toBeTruthy();
  const nav = screen.getByRole("navigation", { name: "Chapter navigation" });
  fireEvent.click(within(nav).getByText("Approach"));
  expect(screen.queryByText(/Transfer without/)).toBeNull();
});


it("leaves the full page to the reader until a plan review is requested", () => {
  const doc = { ...briefDoc(), kind: "plans", status: "draft", content: "# Pilot", body: "# Pilot", section: "plans" };
  renderPage({ doc, onOpenNerveHome: vi.fn() });
  const review = screen.getByRole("button", { name: "Review" });
  expect(screen.queryByText(/Plan review · Round/)).toBeNull();
  fireEvent.click(review);
  expect(screen.getByText(/Plan review · Round/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close review" }));
  expect(screen.queryByText(/Plan review · Round/)).toBeNull();
});

describe("ProjectDocumentView reader location restore", () => {
  afterEach(() => cleanup());

  it("restores Sectioned mode and selected section when both exist, emits reader updates, and falls back when a section is missing", () => {
    const sections = [
      "# T-605 Video editing plugin plan",
      "## 1. Context", "Background narrative. ".repeat(220),
      "## 2. Scope", "Scope body.",
      "## 3. Architecture", "Architecture body.",
      "## 4. Timeline", "Timeline body.",
      "## 5. Risks", "Risks body.",
      "## 6. Verification", "Verification body.",
      "## 7. Open questions for Host", "Decision points waiting on Host.",
    ].join("\n\n");
    const doc = briefDoc({
      title: "T-605 Video editing plugin plan",
      kind: "plans",
      slug: "t-605-video-editing-plugin-plan",
      section: "plans",
      content: sections,
      body: sections,
    });

    const onReaderLocationChange = vi.fn();
    const first = renderPage({ doc, onReaderLocationChange });
    const toc = within(within(first.container).getByRole("navigation", { name: "Table of Contents" }));
    fireEvent.click(toc.getByTitle("7. Open questions for Host"));
    expect(within(first.container).getByText(/Decision points waiting on Host/)).toBeTruthy();
    expect(within(first.container).queryByText(/Background narrative/)).toBeNull();
    expect(onReaderLocationChange).toHaveBeenCalled();
    const savedLocation = onReaderLocationChange.mock.calls.at(-1)?.[0] as {
      sectioned: boolean;
      chapterId: string | null;
    };
    expect(savedLocation.sectioned).toBe(true);
    expect(savedLocation.chapterId).toBeTruthy();
    first.unmount();

    // Relaunch with restored reader location: opens directly in Sectioned mode at Section 7.
    const restored = renderPage({ doc, initialReaderLocation: savedLocation });
    const restoredModes = within(within(restored.container).getByRole("group", { name: "Reading mode" }));
    expect(restoredModes.getByRole("button", { name: "Sectioned", pressed: true })).toBeTruthy();
    expect(within(restored.container).getByText(/Decision points waiting on Host/)).toBeTruthy();
    expect(within(restored.container).queryByText(/Background narrative/)).toBeNull();
    const restoredToc = within(within(restored.container).getByRole("navigation", { name: "Table of Contents" }));
    expect(restoredToc.getByTitle("7. Open questions for Host").getAttribute("aria-current")).toBe("location");
    restored.unmount();

    // Relaunch when the saved section was removed: falls back cleanly to Section 1 in Sectioned mode.
    const fallback = renderPage({
      doc,
      initialReaderLocation: { sectioned: true, chapterId: "removed-section-99" },
    });
    expect(within(fallback.container).getByText(/Background narrative/)).toBeTruthy();
    expect(within(fallback.container).queryByText(/Decision points waiting on Host/)).toBeNull();
  });
});

describe("preserve unsent Plan review drafts until save succeeds", () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  function draftPlanDoc(slug: string, title: string, sectionHeading: string, bodyText: string): ProjectDoc {
    const content = `# ${title}\n\n## ${sectionHeading}\n\n${bodyText}`;
    return briefDoc({
      kind: "plans",
      section: "plans",
      slug,
      title,
      status: "draft",
      path: `/nerve/plans/${slug}.md`,
      content,
      body: content,
    });
  }

  it("preserves note text and anchor when save fails, then clears once retry succeeds", async () => {
    const { ProjectDocumentPane } = await import("./ProjectDocumentSurface");
    const doc = draftPlanDoc("plan-a", "Plan A", "Rollout", "Rollout details.");
    readProjectDocMock.mockResolvedValue(doc);
    getProjectPlanCommentsMock.mockResolvedValue({
      project_id: "project-1",
      slug: "plan-a",
      round: 1,
      open_count: 0,
      comments: [],
    });
    addProjectPlanCommentMock
      .mockRejectedValueOnce(new Error("Backend unavailable"))
      .mockResolvedValueOnce({
        project_id: "project-1",
        slug: "plan-a",
        round: 1,
        open_count: 1,
        comments: [
          {
            id: "c1",
            quote: "Rollout",
            quote_offset: 10,
            anchor: "selection:10",
            body: "Keep rollback steps explicit",
            round: 1,
            resolved: false,
            drifted: false,
            replies: [],
          },
        ],
      });

    render(
      <PageDraftsProvider store={createPageDraftStore()}>
        <ProjectDocumentPane
          documentRef={{ projectId: "project-1", kind: "plans", slug: "plan-a" }}
          onOpenDocument={vi.fn()}
        />
      </PageDraftsProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Review" }));
    const textarea = screen.getByPlaceholderText("Add a note to this section…") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Keep rollback steps explicit" } });

    // First submit fails: draft text AND anchor quote MUST stay preserved!
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    expect(await screen.findByText(/Backend unavailable/)).toBeTruthy();
    expect(textarea.value).toBe("Keep rollback steps explicit");
    const composerQuote = document.querySelector(".lens-project-wiki-comment-composer .lens-project-wiki-comment-quote");
    expect(composerQuote?.textContent).toBe("Plan A");
    const firstPayload = addProjectPlanCommentMock.mock.calls[0]?.[3];

    // Second submit succeeds with the exact same preserved anchor + text, then clears the draft.
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    await waitFor(() => {
      expect(textarea.value).toBe("");
    });
    expect(addProjectPlanCommentMock.mock.calls[1]?.[3]).toEqual(firstPayload);
    expect(document.querySelector(".lens-project-wiki-comment-composer .lens-project-wiki-comment-quote")).toBeNull();
    expect(screen.getByText("Keep rollback steps explicit")).toBeTruthy();
  });

  it("clears only the matching draft when the user edits the note during a delayed save", async () => {
    const doc = draftPlanDoc("plan-a", "Plan A", "Rollout", "Rollout details.");
    let resolveSave!: (ok: boolean) => void;
    const onCreateComment = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSave = resolve;
        }),
    );

    render(
      <PageDraftsProvider store={createPageDraftStore()}>
        <PageComponentRegistryProvider registry={makeRegistry()}>
          <ProjectDocumentView
            commentState={NO_COMMENTS}
            doc={doc}
            error=""
            lookup={new Map()}
            onCreateComment={onCreateComment}
            onFollowWikiLink={vi.fn()}
            onOpenTicket={vi.fn()}
            onReplyComment={vi.fn(async () => true)}
            onResolveComment={vi.fn()}
            projectId="project-1"
            projectName="Lens"
          />
        </PageComponentRegistryProvider>
      </PageDraftsProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    const textarea = screen.getByPlaceholderText("Add a note to this section…") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Initial note" } });
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));

    // Save is still in flight; draft stays intact and user edits it further.
    expect(textarea.value).toBe("Initial note");
    fireEvent.change(textarea, { target: { value: "Initial note + follow-up edit" } });

    await act(async () => {
      resolveSave(true);
      await Promise.resolve();
    });

    // Because the user modified the draft while the older save was in flight, do NOT wipe their newer text.
    expect(textarea.value).toBe("Initial note + follow-up edit");
  });

  it("does not clear Plan B's draft or bleed Plan A's error when navigating during a delayed save", async () => {
    const { ProjectDocumentPane } = await import("./ProjectDocumentSurface");
    const docA = draftPlanDoc("plan-a", "Plan A", "Alpha Section", "Alpha body.");
    const docB = draftPlanDoc("plan-b", "Plan B", "Beta Section", "Beta body.");
    readProjectDocMock.mockImplementation(async (_pid: string, _kind: string, slug: string) =>
      slug === "plan-a" ? docA : docB,
    );
    getProjectPlanCommentsMock.mockImplementation(async (_pid: string, _kind: string, slug: string) => ({
      project_id: "project-1",
      slug,
      round: 1,
      open_count: 0,
      comments: [],
    }));

    let resolvePlanASave!: (result: unknown) => void;
    addProjectPlanCommentMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePlanASave = resolve;
        }),
    );

    const store = createPageDraftStore();
    const view = render(
      <PageDraftsProvider store={store}>
        <ProjectDocumentPane
          documentRef={{ projectId: "project-1", kind: "plans", slug: "plan-a" }}
          onOpenDocument={vi.fn()}
        />
      </PageDraftsProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Review" }));
    const textareaA = screen.getByPlaceholderText("Add a note to this section…") as HTMLTextAreaElement;
    fireEvent.change(textareaA, { target: { value: "Delayed note for Plan A" } });
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    expect(addProjectPlanCommentMock).toHaveBeenCalledTimes(1);

    // Navigate the same pane to Plan B while Plan A's save is still pending.
    view.rerender(
      <PageDraftsProvider store={store}>
        <ProjectDocumentPane
          documentRef={{ projectId: "project-1", kind: "plans", slug: "plan-b" }}
          onOpenDocument={vi.fn()}
        />
      </PageDraftsProvider>,
    );

    await screen.findByText(/Beta body\./);
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    const textareaB = screen.getByPlaceholderText("Add a note to this section…") as HTMLTextAreaElement;
    fireEvent.change(textareaB, { target: { value: "Fresh draft on Plan B" } });

    // Plan A's delayed save resolves now — Plan B's draft MUST stay intact and submit button enabled.
    await act(async () => {
      resolvePlanASave({
        project_id: "project-1",
        slug: "plan-a",
        round: 1,
        open_count: 1,
        comments: [],
      });
      await Promise.resolve();
    });

    expect(textareaB.value).toBe("Fresh draft on Plan B");
    expect((screen.getByRole("button", { name: "Add note" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
