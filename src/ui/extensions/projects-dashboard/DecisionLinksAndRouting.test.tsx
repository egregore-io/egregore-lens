// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const navMock = vi.hoisted(() => ({ to: vi.fn() }));
vi.mock("@/stores/workbench/navigation/NavigationProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/workbench/navigation/NavigationProvider")>()),
  useNavigationOptional: () => ({ to: navMock.to }), useNavigationOnPress: () => ({ to: navMock.to }),
}));

import { DecisionAnswerCard } from "./DecisionAnswerCard";
import type { AdmittedDecision, DecisionNotice } from "./projectDecisions";

const PROJECT_ID = "00000000000000000000000000000001";

function makeDecision(overrides: Partial<AdmittedDecision> = {}): AdmittedDecision {
  return {
    id: "dec-81",
    ref: "D-81",
    projectId: PROJECT_ID,
    title: "How long should Lens wait before flipping to failed?",
    context: "Review questions in plans/tiered-delivery-confirmation.md",
    recommendation: "Use 30s per lens://project/00000000000000000000000000000001/docs/delivery-spec",
    options: [{ key: "a", label: "30 seconds", description: "", recommended: true }],
    askedBy: { type: "agent", id: "scout", label: "scout" },
    asker: { kind: "agent", id: "scout" },
    createdAt: 1_700_000_000_000,
    revision: 1,
    ...overrides,
  };
}

describe("Decision card links and non-silent outcome notice", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("linkifies relative project paths and lens://project URIs in decision cards to open the Nerve Center reader", () => {
    const decision = makeDecision();

    render(
      <DecisionAnswerCard
        decision={decision}
        baseId="decision-sample"
        answer={vi.fn(async () => ({ ok: true as const }))}
        sender={null}
      />,
    );

    const planLink = document.querySelector<HTMLAnchorElement>(
      `a[data-lens-project-page-link="lens://project/${PROJECT_ID}/plans/tiered-delivery-confirmation"]`,
    );
    expect(planLink).not.toBeNull();
    expect(planLink!.textContent).toContain("plans/tiered-delivery-confirmation.md");

    fireEvent.click(planLink!);
    expect(navMock.to).toHaveBeenCalledTimes(1);
    expect(navMock.to.mock.calls[0]![0]).toMatchObject({
      kind: "extension-surface",
      params: { projectId: PROJECT_ID },
      subView: {
        tab: "nerve-center",
        section: "plans",
        page: "plans:tiered-delivery-confirmation",
      },
    });

    const docLink = document.querySelector<HTMLAnchorElement>(
      `a[data-lens-project-page-link="lens://project/${PROJECT_ID}/docs/delivery-spec"]`,
    );
    expect(docLink).not.toBeNull();
    fireEvent.click(docLink!);
    expect(navMock.to).toHaveBeenCalledTimes(2);
    expect(navMock.to.mock.calls[1]![0]).toMatchObject({
      kind: "extension-surface",
      params: { projectId: PROJECT_ID },
      subView: {
        tab: "nerve-center",
        section: "documents",
        page: "docs:delivery-spec",
      },
    });
  });

  it("linkifies Markdown lens:// links and backticked project paths in decision text", () => {
    const decision = makeDecision({
      context: "See [Tiered Delivery](lens://project/00000000000000000000000000000001/plans/tiered-delivery-plan) and `reports/audit.md`.",
      recommendation: "",
    });

    render(
      <DecisionAnswerCard
        decision={decision}
        baseId="decision-md"
        answer={vi.fn(async () => ({ ok: true as const }))}
        sender={null}
      />,
    );

    const mdLink = document.querySelector<HTMLAnchorElement>(
      `a[data-lens-project-page-link="lens://project/${PROJECT_ID}/plans/tiered-delivery-plan"]`,
    );
    expect(mdLink).not.toBeNull();
    expect(mdLink!.textContent).toContain("Tiered Delivery");

    const codePathLink = document.querySelector<HTMLAnchorElement>(
      `a[data-lens-project-page-link="lens://project/${PROJECT_ID}/reports/audit"]`,
    );
    expect(codePathLink).not.toBeNull();
    expect(codePathLink!.textContent).toContain("reports/audit.md");
  });

  it("reports an explicit not-sent notice instead of 'No agent to tell' when an asking agent is unreachable", async () => {
    const decision = makeDecision({ asker: { kind: "agent", id: "ghost" } });
    const onRecorded = vi.fn<(notice: DecisionNotice) => void>();
    const answer = vi.fn(async (_d: AdmittedDecision, _a: unknown, onceRecorded?: () => Promise<void>) => {
      await onceRecorded?.();
      return { ok: true as const };
    });

    render(
      <DecisionAnswerCard
        decision={decision}
        baseId="decision-unreachable"
        answer={answer}
        onRecorded={onRecorded}
        sender={{
          recipientLabel: null,
          outcomeRecipientLabel: null,
          outcomeRecipientKey: null,
          outcomeUnreachableReason: "The owner ghost isn't a live agent, so it was not sent to them.",
          send: vi.fn(),
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Approve A: 30 seconds/ }));
    await waitFor(() => expect(onRecorded).toHaveBeenCalledTimes(1));
    expect(onRecorded.mock.calls[0]![0]).toMatchObject({
      tone: "done",
      text: "D-81 recorded. Not sent: The owner ghost isn't a live agent, so it was not sent to them.",
    });
  });
});
