// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import type { ProjectCommit, ProjectCommitPreview } from "@/runtime/types/projects";
import { OverlayHost } from "@/ui/workbench/overlays/OverlayHost";
import { localizeMarkdownFileUrls } from "@/ui/features/chat/rendering/localFileLink";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { ReferenceText } from "@/ui/features/references/ReferenceLink";
import { CommitPeekCard, ProjectPagePeekCard } from "@/ui/features/references/chips/WorkPeekCards";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";
import { resetReferenceOverlayForTests } from "@/ui/features/references/chips/referenceOverlay";
import {
  commitRefHref,
  formatCommitLink,
  parseCommitHref,
  parseCommitLink,
  parseCommitShorthand,
  parseCommitUri,
  shortCommitLabel,
} from "./commitUri";

const PROJECT_ID = "00000000000000000000000000000002";
const FULL_OID = "9481ab6e3ad1199070e1fc769daa135d04285a23";
const SHORT_SHA = "9481ab6e";
const COMMIT_URI = `lens://project/${PROJECT_ID}/commit/${SHORT_SHA}`;
const REPO_COMMIT_URI = `lens://project/${PROJECT_ID}/commit/egregore-lens/${SHORT_SHA}`;

function makeCommit(patch: Partial<ProjectCommit> = {}): ProjectCommit {
  return {
    prefix: SHORT_SHA,
    oid: FULL_OID,
    repo: "egregore-lens",
    resource_id: "res_lens",
    date: "2026-12-15",
    subject: "Add commit reference chips",
    ...patch,
  };
}

function makePreview(commit: ProjectCommit = makeCommit()): ProjectCommitPreview {
  return {
    ...commit,
    files: [
      { path: "src/ui/features/projects/commitUri.ts", additions: 88, deletions: 0 },
      { path: "src/ui/features/references/references.ts", additions: 42, deletions: 2 },
    ],
    diff: "@@ -1,2 +1,4 @@\n-old line\n+new line\n+second line",
    truncated: false,
  };
}

describe("commit reference chips and diff overlay", () => {
  beforeEach(() => {
    resetReferenceDataForTests();
    resetReferenceOverlayForTests();
  });

  afterEach(() => {
    cleanup();
    resetReferenceOverlayForTests();
    resetReferenceDataForTests();
  });

  it("parses and formats canonical commit URIs, repo-qualified URIs, and shorthand tokens", () => {
    const plain = parseCommitUri(COMMIT_URI);
    expect(plain).toEqual({ projectId: PROJECT_ID, sha: SHORT_SHA });
    expect(formatCommitLink(plain!)).toBe(COMMIT_URI);
    expect(parseCommitHref(commitRefHref(plain!))).toEqual(plain);

    const qualified = parseCommitUri(REPO_COMMIT_URI);
    expect(qualified).toEqual({ projectId: PROJECT_ID, repo: "egregore-lens", sha: SHORT_SHA });
    expect(formatCommitLink(qualified!)).toBe(REPO_COMMIT_URI);
    expect(shortCommitLabel(qualified!)).toBe("egregore-lens@9481ab6e");

    expect(parseCommitShorthand(`commit:${SHORT_SHA}`)).toEqual({ sha: SHORT_SHA });
    expect(parseCommitShorthand(`commit:egregore-lens@${SHORT_SHA}`)).toEqual({
      repo: "egregore-lens",
      sha: SHORT_SHA,
    });
    expect(parseCommitLink(`commit:egregore-lens@${FULL_OID}`)).toEqual({
      repo: "egregore-lens",
      sha: FULL_OID,
    });

    // Reject traversal, invalid SHAs, query strings, and non-commit kinds.
    expect(parseCommitUri(`lens://project/${PROJECT_ID}/commit/not-hex`)).toBeNull();
    expect(parseCommitUri(`lens://project/${PROJECT_ID}/commit/abc12`)).toBeNull();
    expect(parseCommitUri(`lens://project/${PROJECT_ID}/commit/../${SHORT_SHA}`)).toBeNull();
    expect(parseCommitUri(`lens://project/${PROJECT_ID}/commit/${SHORT_SHA}?x=1`)).toBeNull();
    expect(parseCommitUri(`lens://project/${PROJECT_ID}/reports/foo`)).toBeNull();
    expect(parseCommitShorthand("commit:xyz")).toBeNull();
  });

  it("rewrites Markdown commit links to sanitizer-safe #lens-ref:commit hrefs", () => {
    const out = localizeMarkdownFileUrls(
      `See [the fix](${COMMIT_URI}) and [repo fix](${REPO_COMMIT_URI}) and [short](commit:egregore-lens@${SHORT_SHA}).`,
    );
    expect(out).toContain(commitRefHref({ projectId: PROJECT_ID, sha: SHORT_SHA }));
    expect(out).toContain(commitRefHref({ projectId: PROJECT_ID, repo: "egregore-lens", sha: SHORT_SHA }));
    expect(out).toContain(commitRefHref({ repo: "egregore-lens", sha: SHORT_SHA }));
  });

  it("a commit shows what it changed before one opens it", async () => {
    const commit = makeCommit();
    const base = createTestRuntime();
    const runtime = { ...base, projects: { ...base.projects, resolveCommits: vi.fn(async () => [commit]), readCommit: vi.fn(async () => makePreview(commit)) } };
    const actions = { open: vi.fn() };
    const card = (projectId: string | null) => (
      <LensRuntimeProvider runtime={runtime}>
        <CommitPeekCard commit={{ sha: SHORT_SHA }} projectId={projectId} actions={actions} expanded={false} onExpand={() => {}} />
      </LensRuntimeProvider>
    );
    const { rerender } = render(card(PROJECT_ID));
    expect(await screen.findByText("Add commit reference chips")).toBeTruthy();
    expect(await screen.findByText("+130")).toBeTruthy();
    expect(screen.getByText("commitUri.ts")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(actions.open).toHaveBeenCalled();
    rerender(card(null));
    expect(await screen.findByText("This commit was not found.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
  });

  it("a project page shows how it begins", async () => {
    const base = createTestRuntime();
    const readDoc = vi.fn(async () => ({ title: "Delivery plan", body: "# Delivery plan\n\nFirst the panes, then the motion." }));
    const runtime = { ...base, projects: { ...base.projects, readDoc: readDoc as never } };
    render(
      <LensRuntimeProvider runtime={runtime}>
        <ProjectPagePeekCard page={{ projectId: PROJECT_ID, kind: "plans", slug: "delivery-plan" }} actions={{}} expanded={false} onExpand={() => {}} />
      </LensRuntimeProvider>,
    );
    expect(await screen.findByText("Delivery plan")).toBeTruthy();
    expect(screen.getByText("First the panes, then the motion.")).toBeTruthy();
  });

  it("renders interactive commit chips across Markdown and ReferenceText and opens commit diff overlay", async () => {
    const commit = makeCommit();
    const preview = makePreview(commit);
    const resolveCommits = vi.fn(async () => [commit]);
    const readCommit = vi.fn(async () => preview);
    const base = createTestRuntime();
    const runtime = {
      ...base,
      projects: {
        ...base.projects,
        resolveCommits,
        readCommit,
      },
    };

    render(
      <LensRuntimeProvider runtime={runtime}>
        <OverlayHost />
        <div>
          <StreamdownMarkdown
            mode="static"
            content={`Landed in [writing standards fix](${REPO_COMMIT_URI}) and bare ${COMMIT_URI}.`}
          />
          <p data-testid="ref-text">
            <ReferenceText projectId={PROJECT_ID} text={`Also commit:egregore-lens@${SHORT_SHA} and \`commit:${SHORT_SHA}\`.`} />
          </p>
        </div>
      </LensRuntimeProvider>,
    );

    const authored = await screen.findByText("writing standards fix");
    const chip = authored.closest("a.lens-refchip--commit") as HTMLAnchorElement | null;
    expect(chip).not.toBeNull();
    expect(chip?.getAttribute("data-lens-commit-link")).toBe(REPO_COMMIT_URI);

    await waitFor(() => {
      expect(resolveCommits).toHaveBeenCalledWith(PROJECT_ID, [SHORT_SHA], "egregore-lens");
    });

    // ReferenceText renders both prose and inline-code commit shorthands with project context.
    const refTextContainer = screen.getByTestId("ref-text");
    expect(refTextContainer.querySelectorAll("a.lens-refchip--commit")).toHaveLength(2);

    // Clicking a commit chip opens the centralized commit details and diff overlay.
    fireEvent.click(chip!);
    const dialog = await screen.findByRole("dialog", { name: /Commit egregore-lens@9481ab6e/i });
    expect(await within(dialog).findByText("Add commit reference chips")).toBeTruthy();
    expect(await within(dialog).findByText("+130")).toBeTruthy();
    expect(within(dialog).getByText("src/ui/features/projects/commitUri.ts")).toBeTruthy();
    expect(within(dialog).getByLabelText("Commit diff").textContent).toContain("+new line");
    expect(readCommit).toHaveBeenCalledWith(PROJECT_ID, "res_lens", FULL_OID);
  });

  it("shows missing state on chips when a commit does not resolve in linked repos", async () => {
    const resolveCommits = vi.fn(async () => []);
    const base = createTestRuntime();
    const runtime = {
      ...base,
      projects: {
        ...base.projects,
        resolveCommits,
      },
    };

    const view = render(
      <LensRuntimeProvider runtime={runtime}>
        <OverlayHost />
        <ReferenceText projectId={PROJECT_ID} text="Missing commit:deadbeef." />
      </LensRuntimeProvider>,
    );

    await waitFor(() => {
      const chip = view.container.querySelector("a.lens-refchip--commit");
      expect(chip?.getAttribute("data-chip-state")).toBe("missing");
    });

    const chip = view.container.querySelector("a.lens-refchip--commit")!;
    fireEvent.click(chip);
    const dialog = await screen.findByRole("dialog", { name: /Commit deadbeef/i });
    expect(await within(dialog).findByText(/was not found in this project's linked repositories/i)).toBeTruthy();
  });
});
