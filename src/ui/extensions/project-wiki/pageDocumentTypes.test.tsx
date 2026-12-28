// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NeedsYouItem, ProjectDoc } from "@/ui/extensions/host";
import { ThemeScope } from "@/ui/design/ThemeScope";
import { ProjectDocumentView, type WikiCommentState } from "./ProjectDocumentView";

const mockReadProjectPageReview = vi.fn();
const mockNeedsYouItems: NeedsYouItem[] = [];
const mockCompanionCalls: Array<{ kind: string; count: number }> = [];

vi.mock("@/ui/workbench/RailCompanion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ui/workbench/RailCompanion")>();
  return {
    ...actual,
    CompanionContent: ({ kind, children }: { kind: string; children?: unknown }) => {
      mockCompanionCalls.push({ kind, count: Array.isArray(children) ? children.length : children ? 1 : 0 });
      return null;
    },
  };
});

vi.mock("@/ui/extensions/host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ui/extensions/host")>();
  return {
    ...actual,
    readProjectPageReview: (...args: Parameters<typeof actual.readProjectPageReview>) =>
      mockReadProjectPageReview(...args),
    useNeedsYouQueue: () => ({
      state: "ready" as const,
      items: mockNeedsYouItems,
      counts: { total: mockNeedsYouItems.length, decision: mockNeedsYouItems.length, conversation: 0, action: 0 },
      error: null,
      refetch: vi.fn(),
      resolve: null,
    }),
  };
});

afterEach(() => {
  cleanup();
  mockReadProjectPageReview.mockReset();
  mockReadProjectPageReview.mockResolvedValue({
    project_id: "proj-1",
    kind: "plans",
    slug: "x",
    sha256: "0".repeat(64),
    approved: false,
    approved_at: null,
    approved_by: null,
  });
  mockNeedsYouItems.length = 0;
  mockCompanionCalls.length = 0;
});

const EMPTY_COMMENTS: WikiCommentState = {
  result: null,
  loading: false,
  error: "",
  submitting: "",
};

function makeDoc(partial: Partial<ProjectDoc> & { content: string; kind: ProjectDoc["kind"]; slug: string }): ProjectDoc {
  const { content, kind, slug, ...rest } = partial;
  const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  return {
    project_id: "proj-1",
    kind,
    slug,
    title: rest.title ?? "Untitled",
    status: rest.status ?? "draft",
    importance: rest.importance ?? "",
    updated_at: rest.updated_at ?? Date.UTC(2026, 11, 27, 12, 0),
    path: rest.path ?? `/${kind}/${slug}.md`,
    wikilinks: rest.wikilinks ?? [],
    metadata: rest.metadata ?? {},
    body,
    content,
    ...rest,
  };
}

function renderDoc(doc: ProjectDoc, { deco = true }: { deco?: boolean } = {}) {
  const view = (
    <ProjectDocumentView
      projectId="proj-1"
      projectName="Workspace"
      doc={doc}
      error=""
      lookup={new Map()}
      commentState={EMPTY_COMMENTS}
      onCreateComment={vi.fn()}
      onFollowWikiLink={vi.fn()}
      onOpenTicket={vi.fn()}
      onReplyComment={vi.fn()}
      onResolveComment={vi.fn()}
    />
  );
  return render(deco ? <ThemeScope value={{ "data-pc-design": "deco" }}>{view}</ThemeScope> : view);
}

describe("Obsidian Deco document covers and At a glance views", () => {
  it("renders a Plan with bottom line in cover, 4-step way, What it brings / Not part of it, and segmented Steps ring", () => {
    const content = [
      "---",
      "template: plan",
      "section: plans",
      "status: draft",
      "---",
      "",
      "# Bridge event routing",
      "",
      "<BottomLine>",
      "Every event passes one shared bus so subscribers never drift.",
      "</BottomLine>",
      "",
      "## Goals",
      "",
      "- One delivery queue for every consumer.",
      "- Zero silent drops.",
      "",
      "## Non-goals",
      "",
      "- Rewriting the mobile layout.",
      "",
      "## Tasks",
      "",
      "- [x] Wire the publisher",
      "- [x] Add replay coverage",
      "- [ ] Remove legacy poll loop",
    ].join("\n");

    const { container } = renderDoc(
      makeDoc({
        kind: "plans",
        slug: "bridge-event-routing",
        title: "Bridge event routing",
        status: "draft",
        checklist_done: 2,
        checklist_total: 3,
        content,
      }),
    );

    const cover = container.querySelector(".nd-cover.is-deco")!;
    expect(within(cover as HTMLElement).getByText("Plan")).toBeTruthy();
    expect(cover.querySelector(".nd-cover-bl")?.textContent).toContain("Every event passes one shared bus");
    expect(cover.querySelector(".nd-read-time")?.textContent).toMatch(/^\d+ min$/);

    // Partial checklist progress places the plan at "Being built".
    const way = within(cover as HTMLElement).getByRole("list", { name: "Plan progress" });
    const current = way.querySelector('[aria-current="step"]');
    expect(current?.textContent).toBe("Being built");

    // BottomLine is not duplicated inside the body when lifted into the cover.
    expect(container.querySelector(".lens-page-bottomline")).toBeNull();

    // What it brings / Not part of it side-by-side + Steps ring with 2 of 3.
    expect(screen.getByRole("heading", { name: "What it brings" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Not part of it" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Steps" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "2 of 3 steps done" })).toBeTruthy();
    expect(container.querySelectorAll(".ng-ring path.is-on")).toHaveLength(2);
    expect(container.querySelectorAll(".ng-ring path")).toHaveLength(3);
  });

  it("renders a Report with outcome sentence, numeric metrics, severity rows, collapsible findings, and repair order", () => {
    const content = [
      "---",
      "section: reports",
      "status: draft",
      "---",
      "",
      "# Storage health sweep",
      "",
      "## Summary",
      "",
      "- **Bus lock inversion stalls writes (Critical):** Required hooks wait on SQLite.",
      "- **Queue retries stall reconnects (High):** Capacity errors latch frozen.",
      "",
      "## Findings",
      "",
      "### Bus lock inversion",
      "",
      "Details about the lock order.",
      "",
      "### Queue retry freeze",
      "",
      "Details about retry handling.",
      "",
      "## Fix order",
      "",
      "1. Release lock before calling hooks",
      "2. Treat capacity errors as retryable",
      "",
      "## Evidence",
      "",
      "| Check | Count |",
      "| --- | --- |",
      "| Timeouts | 14 |",
      "| Freezes | 6 |",
    ].join("\n");

    const { container } = renderDoc(
      makeDoc({
        kind: "reports",
        slug: "storage-health-sweep",
        title: "Storage health sweep",
        content,
      }),
    );

    expect(container.querySelector(".nd-cover-outcome")?.textContent).toBe("Bus lock inversion stalls writes.");
    const nums = screen.getByLabelText("Report summary numbers").textContent ?? "";
    expect(nums).toContain("2findings");
    expect(nums).toContain("2fixes, in order");
    expect(nums).toContain("2pieces of evidence");

    expect(screen.getByText("Critical")).toBeTruthy();
    expect(screen.getByText("High")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "What to repair first" })).toBeTruthy();
    const accordions = container.querySelectorAll<HTMLDetailsElement>(".ng-findings details");
    expect(accordions).toHaveLength(2);
    expect(accordions[0].open).toBe(true);
    expect(accordions[1].open).toBe(false);
  });

  it("renders an RCA with 4-step causal chain, cause count, and Repaired / Still open badges", () => {
    const content = [
      "---",
      "section: rcas",
      "template: rca",
      "---",
      "",
      "# Messages arrive out of order",
      "",
      "## Impact",
      "",
      "Live replies appear below newer messages until reload.",
      "",
      "## Root causes",
      "",
      "### A. Missing transcript position (fixed in bridge)",
      "",
      "Live rows omitted sequence numbers.",
      "",
      "### B. Renderer keeps arrival order (open)",
      "",
      "Merge logic kept local index.",
      "",
      "## Fix",
      "",
      "Sort live and saved rows by one shared sequence key.",
    ].join("\n");

    const { container } = renderDoc(
      makeDoc({
        kind: "rcas",
        slug: "messages-out-of-order",
        title: "Messages arrive out of order",
        content,
      }),
    );

    const chain = screen.getByRole("list", { name: "Investigation chain" });
    expect(within(chain).getByRole("button", { name: "What happened" }).hasAttribute("disabled")).toBe(false);
    expect(within(chain).getByRole("button", { name: "Why" }).hasAttribute("disabled")).toBe(false);
    expect(within(chain).getByRole("button", { name: "The repair" }).hasAttribute("disabled")).toBe(false);
    // Verification section is absent, so "How we know" stays disabled rather than invented.
    expect(within(chain).getByRole("button", { name: "How we know" }).hasAttribute("disabled")).toBe(true);

    expect(screen.getByText("2 causes")).toBeTruthy();
    expect(screen.getByText("Repaired")).toBeTruthy();
    expect(screen.getByText("Still open")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "The repair" })).toBeTruthy();
    expect(container.querySelector(".ng-causes")).toBeTruthy();
  });

  it("renders Brief, Spec, and Document type layouts without inventing absent sections", () => {
    const briefDoc = makeDoc({
      kind: "docs",
      slug: "delivery-update",
      title: "Delivery update",
      content: [
        "---",
        "section: briefs",
        "template: brief",
        "---",
        "",
        "# Delivery update",
        "",
        "## What changed",
        "",
        "- Comments send together.",
        "",
        "## What you need to do",
        "",
        "- [ ] Check waiting notes",
      ].join("\n"),
    });
    const { container, unmount } = renderDoc(briefDoc);
    expect(container.querySelector(".ng-todo")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "What changed" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "What you need to do" })).toBeTruthy();
    unmount();

    const specDoc = makeDoc({
      kind: "docs",
      slug: "session-contract",
      title: "Session contract",
      content: [
        "---",
        "section: specs",
        "template: design",
        "---",
        "",
        "# Session contract",
        "",
        "**Bottom line:** Folders hold code, never identity.",
        "",
        "## Scope",
        "",
        "Rules for workspaces.",
      ].join("\n"),
    });
    const specRender = renderDoc(specDoc);
    expect(specRender.container.querySelector(".nd-cover-bl")).toBeNull();
    expect(specRender.container.textContent).toContain("Folders hold code, never identity.");
    expect(specRender.container.querySelector(".ng-spec-num")).toBeTruthy();
    specRender.unmount();

    const plainDoc = makeDoc({
      kind: "docs",
      slug: "workflow-guide",
      title: "Workflow guide",
      content: [
        "---",
        "section: documents",
        "---",
        "",
        "# Workflow guide",
        "",
        "## Tickets",
        "Open one ticket per change.",
        "",
        "## Building",
        "Run clean builds.",
        "",
        "## Testing",
        "Keep suites fast.",
      ].join("\n"),
    });
    renderDoc(plainDoc);
    const chaptersNav = screen.getByRole("navigation", { name: "Chapters" });
    expect(within(chaptersNav).getByRole("button", { name: /Tickets/ })).toBeTruthy();
    expect(within(chaptersNav).getByRole("button", { name: /Building/ })).toBeTruthy();
    expect(within(chaptersNav).getByRole("button", { name: /Testing/ })).toBeTruthy();
  });

  it("supports multi-page At a glance, compact cover on chapter 2+, visited checkmarks, and arrow-key turns in Deco", () => {
    const longBody = "Detailed architecture prose covering contracts and state transitions. ".repeat(85);
    const content = [
      "---",
      "template: plan",
      "section: plans",
      "status: draft",
      "---",
      "",
      "# Multi-chapter platform plan",
      "",
      "<BottomLine>One shared pipeline from storage to display.</BottomLine>",
      "",
      "## Goals",
      "",
      "- Fast startup.",
      "",
      "## Tasks",
      "",
      "- [ ] Build core layer",
      "",
      "## Architecture",
      "",
      longBody,
      "",
      "## Migration",
      "",
      longBody,
    ].join("\n");

    const { container } = renderDoc(
      makeDoc({
        kind: "plans",
        slug: "multi-chapter-plan",
        title: "Multi-chapter platform plan",
        content,
      }),
    );

    const toc = screen.getByRole("navigation", { name: "Table of Contents" });
    // First item in Contents is "At a glance"; promoted Goals/Tasks are not duplicated in Contents.
    const glanceBtn = within(toc).getByRole("button", { name: "At a glance" });
    expect(glanceBtn.getAttribute("aria-current")).toBe("location");
    expect(within(toc).queryByRole("button", { name: /Goals/ })).toBeNull();
    expect(within(toc).queryByRole("button", { name: /Tasks/ })).toBeNull();
    expect(container.querySelector(".nd-cover.is-compact")).toBeNull();
    expect(screen.getByRole("heading", { name: "What it brings" })).toBeTruthy();

    // ArrowRight moves from "At a glance" to chapter 1 ("Architecture") and shrinks the cover.
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(container.querySelector(".nd-cover.is-compact")).toBeTruthy();
    expect(within(toc).getByRole("button", { name: /Architecture/ }).getAttribute("aria-current")).toBe("location");

    // ArrowRight again visits chapter 2 ("Migration") and leaves a visited check on chapter 1.
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(within(toc).getByRole("button", { name: /Migration/ }).getAttribute("aria-current")).toBe("location");
    expect(within(toc).getByRole("button", { name: /Architecture/ }).querySelector(".nerve-nav-seen")).toBeTruthy();

    // ArrowLeft goes back to Architecture, then back to At a glance (restoring full cover).
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(container.querySelector(".nd-cover.is-compact")).toBeNull();
    expect(screen.getByRole("heading", { name: "What it brings" })).toBeTruthy();
  });

  it("leaves non-Deco themes on today's reader untouched", () => {
    const content = [
      "---",
      "template: plan",
      "section: plans",
      "status: draft",
      "---",
      "",
      "# Legacy theme plan",
      "",
      "<BottomLine>Unchanged outside Obsidian Deco.</BottomLine>",
      "",
      "## Goals",
      "",
      "- Keep existing layout.",
    ].join("\n");

    const { container } = renderDoc(
      makeDoc({
        kind: "plans",
        slug: "legacy-theme-plan",
        title: "Legacy theme plan",
        content,
      }),
      { deco: false },
    );

    expect(container.querySelector(".nd-cover.is-deco")).toBeNull();
    expect(container.querySelector(".ng-glance")).toBeNull();
    expect(container.querySelector(".lens-page-bottomline")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "What it brings" })).toBeNull();
  });

  it("shows plan requester with bright Approve and quiet Review while unapproved, omits duplicate rail outline when wide", async () => {
    const sha = "a".repeat(64);
    mockReadProjectPageReview.mockResolvedValueOnce({
      project_id: "proj-1",
      kind: "plans",
      slug: "approval-plan",
      sha256: sha,
      approved: false,
      approved_at: null,
      approved_by: null,
    });
    mockNeedsYouItems.push({
      id: "ny-1",
      ref: "NY-1",
      type: "decision",
      status: "open",
      project_id: "proj-1",
      project_name: "Workspace",
      agent_id: "agent-coord",
      agent_name: "Coordinator",
      reason: "Approve the rollout plan",
      detail: "",
      link: "lens://project/proj-1/plans/approval-plan",
      dedupe_key: "k1",
      version_key: "rev-a",
      created_at: 1,
      updated_at: 1,
      revision: 1,
      request_count: 1,
      resolved_at: null,
      resolved_by: null,
      resolution_reason: "",
      decision: null,
      conversation: null,
      action: null,
      metadata: {},
    });

    const longBody = "Section text for multi-page plan approval bar verification. ".repeat(90);
    const content = [
      "---",
      "template: plan",
      "section: plans",
      "status: draft",
      "---",
      "",
      "# Rollout approval plan",
      "",
      "<BottomLine>One bright key per page while approval is wanted.</BottomLine>",
      "",
      "## Goals",
      "",
      "- Clear handoff.",
      "",
      "## Details",
      "",
      longBody,
      "",
      "## Verification",
      "",
      longBody,
    ].join("\n");

    const { container } = renderDoc(
      makeDoc({
        kind: "plans",
        slug: "approval-plan",
        title: "Rollout approval plan",
        sha256: sha,
        content,
      }),
    );

    const approveBtn = await screen.findByRole("button", { name: "Approve" });
    expect(approveBtn.getAttribute("data-lens-variant")).toBe("primary");
    expect(screen.getByText("Coordinator asks for your yes")).toBeTruthy();
    expect(screen.getByText("0 of 2 pages read")).toBeTruthy();

    // Top Review button yields the single bright key slot while approval is wanted.
    const reviewBtn = container.querySelector(".nr-review");
    expect(reviewBtn?.getAttribute("data-quiet")).toBe("true");

    // Wide Deco page keeps its own Contents and does not duplicate the outline into the left rail.
    expect(mockCompanionCalls.filter((c) => c.kind === "contents")).toHaveLength(0);
  });

  it("omits requester line when nobody asked and restores bright Review once plan is approved", async () => {
    const sha = "b".repeat(64);
    mockReadProjectPageReview.mockResolvedValueOnce({
      project_id: "proj-1",
      kind: "plans",
      slug: "approved-plan",
      sha256: sha,
      approved: true,
      approved_at: Date.UTC(2026, 11, 27, 13, 0),
      approved_by: "operator",
    });

    const longBody = "Approved plan section text. ".repeat(95);
    const content = [
      "---",
      "template: plan",
      "section: plans",
      "status: approved",
      "---",
      "",
      "# Approved plan",
      "",
      "## Goals",
      "",
      "- Ship cleanly.",
      "",
      "## Details",
      "",
      longBody,
      "",
      "## Next",
      "",
      longBody,
    ].join("\n");

    const { container } = renderDoc(
      makeDoc({
        kind: "plans",
        slug: "approved-plan",
        title: "Approved plan",
        sha256: sha,
        content,
      }),
    );

    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("Approved");
    });
    expect(screen.queryByText(/asks for your yes/)).toBeNull();
    expect(screen.getByText("0 of 2 pages read")).toBeTruthy();
    const reviewBtn = container.querySelector(".nr-review");
    expect(reviewBtn?.getAttribute("data-quiet")).toBeNull();
  });

  it("preserves all report summary prose when mixed with severity bullets", () => {
    const content = [
      "---",
      "section: reports",
      "status: draft",
      "---",
      "",
      "# Release readiness report",
      "",
      "## Summary",
      "",
      "Do not ship.",
      "",
      "- **Bug (High)** text",
      "",
      "Rollback required.",
      "",
      "## Findings",
      "",
      "### First finding",
      "",
      "Details here.",
    ].join("\n");

    const { container } = renderDoc(
      makeDoc({
        kind: "reports",
        slug: "release-readiness-report",
        title: "Release readiness report",
        content,
      }),
    );

    const summaryText = container.querySelector(".ng-glance")?.textContent ?? "";
    expect(summaryText).toContain("Do not ship.");
    expect(summaryText).toContain("Bug (High)");
    expect(summaryText).toContain("Rollback required.");
    expect(container.querySelector(".ng-short")).toBeNull();
  });

  it("shows chapter links on At a glance when a multi-chapter document without preamble switches to Sectioned mode", () => {
    const content = [
      "---",
      "section: documents",
      "---",
      "",
      "# Operations handbook",
      "",
      "## Intake",
      "Log incoming work.",
      "",
      "## Dispatch",
      "Assign an owner.",
      "",
      "## Closure",
      "Verify receipts.",
    ].join("\n");

    const { container } = renderDoc(
      makeDoc({
        kind: "docs",
        slug: "operations-handbook",
        title: "Operations handbook",
        content,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Sectioned" }));

    const glance = container.querySelector(".ng-glance[data-doc-type='documents']")!;
    expect(glance).toBeTruthy();
    const chaptersNav = within(glance as HTMLElement).getByRole("navigation", { name: "Chapters" });
    expect(within(chaptersNav).getByRole("button", { name: /Intake/ })).toBeTruthy();
    expect(within(chaptersNav).getByRole("button", { name: /Dispatch/ })).toBeTruthy();
    expect(within(chaptersNav).getByRole("button", { name: /Closure/ })).toBeTruthy();

    // Clicking a chapter link from At a glance opens that chapter in Sectioned mode.
    fireEvent.click(within(chaptersNav).getByRole("button", { name: /Dispatch/ }));
    expect(container.querySelector(".nd-cover.is-compact")).toBeTruthy();
    expect(container.textContent).toContain("Assign an owner.");
  });
});
