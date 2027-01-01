// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import type { ActionItemUpdate, ProjectDocsListResult } from "@/runtime/types/projects";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";

const navMock = vi.hoisted(() => ({ to: vi.fn() }));
vi.mock("@/stores/workbench/navigation/NavigationProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/workbench/navigation/NavigationProvider")>()),
  useNavigationOptional: () => ({ to: navMock.to }), useNavigationOnPress: () => ({ to: navMock.to }),
}));

import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { ReferenceText } from "@/ui/features/references/ReferenceLink";
import { humanizeProjectPageSlug } from "./projectPageUri";
import { DecisionAnswerCard } from "@/ui/extensions/projects-dashboard/DecisionAnswerCard";
import type { AdmittedDecision } from "@/ui/extensions/projects-dashboard/projectDecisions";
import { TicketPage } from "@/ui/extensions/action-board/TicketPage";
import { ActionBoardUpdates } from "@/ui/extensions/action-board/ActionBoardUpdates";
import { EMPTY_DRAFT, type ActionItem } from "@/ui/extensions/action-board/actionBoardModel";

const PROJECT_ID = "00000000000000000000000000000002";
const REPORT_URI = `lens://project/${PROJECT_ID}/reports/nexus-daemon-idle-cpu-and-disk-read-burn`;
const DOC_URI = `lens://project/${PROJECT_ID}/docs/delivery-spec`;

function chipDisplayedLabel(anchor: HTMLElement): string {
  const parts = anchor.querySelectorAll<HTMLElement>(".lens-refchip-head, .lens-refchip-tail");
  if (parts.length) {
    return Array.from(parts)
      .map((el) => el.getAttribute("data-label") ?? "")
      .join("");
  }
  return anchor.querySelector<HTMLElement>(".lens-refchip-label")?.getAttribute("data-label") ?? "";
}

function makeActionItem(patch: Partial<ActionItem> = {}): ActionItem {
  return {
    ...EMPTY_DRAFT,
    id: "board-page-chip",
    ref: "T-73",
    title: "Unified chips",
    description: "",
    status: "in_progress",
    priority: "high",
    source: "lens",
    project: PROJECT_ID,
    egregoreProjectId: PROJECT_ID,
    owner: "unassigned",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    assignee: { type: "user", id: "verifier" },
    origin: { type: "agent", id: "verifier" },
    ...patch,
  } as ActionItem;
}

describe("unified Nerve Center project-page reference chips", () => {
  beforeEach(() => {
    resetReferenceDataForTests();
    navMock.to.mockReset();
  });

  afterEach(() => {
    cleanup();
    resetReferenceDataForTests();
  });

  it("humanizes raw kebab/snake slugs as fallback titles", () => {
    expect(humanizeProjectPageSlug("nexus-daemon-idle-cpu-and-disk-read-burn")).toBe(
      "Nexus daemon idle cpu and disk read burn",
    );
    expect(humanizeProjectPageSlug("delivery-spec.md")).toBe("Delivery spec");
  });

  it("resolves Nerve Center titles on exact backticked and multi-word inline-code URIs with one shared listDocs call", async () => {
    const listDocs = vi.fn(async (): Promise<ProjectDocsListResult> => ({
      project_id: PROJECT_ID,
      kind: "reports",
      docs: [
        {
          project_id: PROJECT_ID,
          kind: "reports",
          slug: "nexus-daemon-idle-cpu-and-disk-read-burn",
          title: "Nexus daemon idle CPU and disk read burn",
          section: "reports",
          path: `/tmp/${PROJECT_ID}/reports/nexus-daemon-idle-cpu-and-disk-read-burn.md`,
          status: "",
          importance: "",
          wikilinks: [],
          metadata: {},
          updated_at: 1,
        },
      ],
    }));

    const base = createTestRuntime();
    const runtime = {
      ...base,
      projects: {
        ...base.projects,
        listDocs,
      },
    };

    const view = render(
      <LensRuntimeProvider runtime={runtime}>
        <StreamdownMarkdown
          mode="static"
          content={`Exact: \`${REPORT_URI}\` and multi-word: \`see ${REPORT_URI} for details\`.`}
        />
      </LensRuntimeProvider>,
    );

    const links = await waitFor(() => {
      const found = view.container.querySelectorAll<HTMLAnchorElement>(
        `a[data-lens-project-page-link="${REPORT_URI}"]`,
      );
      expect(found.length).toBe(2);
      return found;
    });

    // Multi-word code span keeps its chip inside <code> so chips.css displays .lens-refchip-label.
    expect(links[1]!.closest("code")).not.toBeNull();

    await waitFor(() => {
      expect(chipDisplayedLabel(links[0]!)).toBe("Nexus daemon idle CPU and disk read burn");
      expect(chipDisplayedLabel(links[1]!)).toBe("Nexus daemon idle CPU and disk read burn");
    });
    expect(listDocs).toHaveBeenCalledTimes(1);
  });

  it("falls back to humanized slug when runtime title is unavailable and handles relative backticked paths", () => {
    const view = render(
      <ReferenceText
        text={`Check \`reports/nexus-daemon-idle-cpu-and-disk-read-burn.md\` and \`${DOC_URI}\`.`}
        code
        projectId={PROJECT_ID}
      />,
    );

    const reportLink = view.container.querySelector<HTMLAnchorElement>(
      `a[data-lens-project-page-link="${REPORT_URI}"]`,
    );
    const docLink = view.container.querySelector<HTMLAnchorElement>(
      `a[data-lens-project-page-link="${DOC_URI}"]`,
    );
    expect(reportLink).not.toBeNull();
    expect(docLink).not.toBeNull();
    expect(chipDisplayedLabel(reportLink!)).toBe("Nexus daemon idle cpu and disk read burn");
    expect(chipDisplayedLabel(docLink!)).toBe("Delivery spec");
  });

  it("renders clickable Nerve Center chips in Decision option labels, embedded recommendation, and option descriptions without toggling the option", () => {
    const decision: AdmittedDecision = {
      id: "dec-1473",
      ref: "D-1473",
      projectId: PROJECT_ID,
      title: "Pick rollout",
      context: "",
      recommendation: `Follow \`${DOC_URI}\` first.`,
      options: [
        {
          key: "a",
          label: `Ship per \`${DOC_URI}\``,
          description: `Audited in \`reports/nexus-daemon-idle-cpu-and-disk-read-burn.md\``,
          recommended: true,
        },
        {
          key: "b",
          label: `Defer per \`${DOC_URI}\``,
          description: "",
          recommended: false,
        },
      ],
      askedBy: { type: "agent", id: "verifier", label: "Verifier" },
      asker: { kind: "agent", id: "verifier" },
      createdAt: 1_700_000_000_000,
      revision: 1,
    };

    const view = render(
      <DecisionAnswerCard
        decision={decision}
        baseId="page-chip-dec"
        embedded
        answer={vi.fn(async () => ({ ok: true as const }))}
        sender={null}
      />,
    );

    const tiles = view.container.querySelectorAll<HTMLElement>(".lens-decision-tile");
    expect(tiles.length).toBe(2);
    const tileA = tiles[0]!;
    const tileB = tiles[1]!;
    expect(tileA.getAttribute("aria-pressed")).toBe("true");
    expect(tileB.getAttribute("aria-pressed")).toBe("false");

    const docLinks = tileA.querySelectorAll<HTMLAnchorElement>(
      `a[data-lens-project-page-link="${DOC_URI}"]`,
    );
    expect(docLinks.length).toBeGreaterThanOrEqual(2);

    const reportLink = tileA.querySelector<HTMLAnchorElement>(
      `a[data-lens-project-page-link="${REPORT_URI}"]`,
    );
    expect(reportLink).not.toBeNull();

    const tileBDocLink = tileB.querySelector<HTMLAnchorElement>(
      `a[data-lens-project-page-link="${DOC_URI}"]`,
    );
    expect(tileBDocLink).not.toBeNull();

    // Clicking a chip inside an unselected option opens Nerve Center and must NOT select that option.
    fireEvent.click(tileBDocLink!);
    expect(navMock.to).toHaveBeenCalledTimes(1);
    expect(tileB.getAttribute("aria-pressed")).toBe("false");
    expect(tileA.getAttribute("aria-pressed")).toBe("true");
  });

  it("renders clickable Nerve Center chips inside TicketPage scope/bug fields and ActionBoardUpdates entries/findings", async () => {
    const item = makeActionItem({
      metadata: {
        asked_for: `Resolve titles per \`${DOC_URI}\``,
        out_of_scope: `See \`reports/nexus-daemon-idle-cpu-and-disk-read-burn.md\``,
        bug_report: `Broken link: ${REPORT_URI}`,
      },
    });

    const pageView = render(
      <TicketPage
        item={item}
        editing={false}
        story={<div />}
        subtasks={<div />}
        comments={<div />}
        related={<div />}
      />,
    );

    expect(
      pageView.container.querySelector(`a[data-lens-project-page-link="${DOC_URI}"]`),
    ).not.toBeNull();
    expect(
      pageView.container.querySelectorAll(`a[data-lens-project-page-link="${REPORT_URI}"]`).length,
    ).toBe(2);
    cleanup();

    const updates: ActionItemUpdate[] = [
      {
        id: "upd-1",
        itemId: item.id,
        kind: "held",
        body: `Audit in \`${REPORT_URI}\``,
        findings: [`Fix spec per \`docs/delivery-spec.md\``],
        author: "tester",
        source: "cli",
        auto: false,
        createdAt: Date.now() - 60_000,
      },
    ];
    const base = createTestRuntime();
    const runtime = {
      ...base,
      actionItems: {
        ...base.actionItems,
        listUpdates: vi.fn(async () => ({ updates })),
      },
    };

    const updatesView = render(
      <LensRuntimeProvider runtime={runtime}>
        <ActionBoardUpdates item={item} />
      </LensRuntimeProvider>,
    );

    await waitFor(() => {
      expect(
        updatesView.container.querySelector(`a[data-lens-project-page-link="${REPORT_URI}"]`),
      ).not.toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: /1 finding/i }));
    expect(
      updatesView.container.querySelector(`a[data-lens-project-page-link="${DOC_URI}"]`),
    ).not.toBeNull();
  });
});
