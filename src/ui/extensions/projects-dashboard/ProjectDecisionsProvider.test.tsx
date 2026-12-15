// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";

const mockUseProjectOpenDecisions = vi.fn();

vi.mock("./useProjectOpenDecisions", () => ({
  useProjectOpenDecisions: (...args: unknown[]) => mockUseProjectOpenDecisions(...args),
}));

vi.mock("./DecisionDiscussSlot", () => ({
  DecisionDiscussSlot: () => null,
  renderDecisionDiscuss: () => null,
  useDecisionCardSender: () => () => null,
}));

vi.mock("./DecisionNotificationMark", () => ({
  DecisionNotificationMark: () => null,
}));

import { ProjectDecisionsProvider, DecisionRecordCard } from "./ProjectNeedsYouPanel";

describe("ProjectDecisionsProvider", () => {
  afterEach(() => {
    cleanup();
    mockUseProjectOpenDecisions.mockReset();
  });

  it("shares one project decisions subscription across five Decision cards on the same page", () => {
    const shared = {
      view: Object.freeze({
        state: "current" as const,
        decisions: Object.freeze(
          ["D-76", "D-77", "D-78", "D-79", "D-80"].map((ref, i) => ({
            id: `dec-${i}`,
            ref,
            projectId: "proj-1",
            title: `Question for ${ref}?`,
            context: "",
            options: [{ key: "a", label: "Option A", description: "" }],
            recommendedKey: "a",
            revision: 1,
            createdAt: 1000,
            updatedAt: 1000,
            askedBy: { kind: "agent", label: "aria" },
            linkedTickets: [],
            ticketRefs: [],
          })),
        ),
        openTotal: 5,
        readAt: 1000,
      }),
      decided: Object.freeze({ state: "current" as const, decisions: Object.freeze([]), total: 0 }),
      retry: null,
      retryDecided: null,
      answer: null,
      reopen: null,
      remove: null,
      notice: null,
      setNotice: vi.fn(),
    };
    const inactive = {
      ...shared,
      view: Object.freeze({ state: "unavailable" as const }),
      decided: Object.freeze({ state: "unavailable" as const }),
    };

    mockUseProjectOpenDecisions.mockImplementation((scope: unknown) => (scope ? shared : inactive));

    render(
      <ProjectDecisionsProvider projectId="proj-1">
        {["D-76", "D-77", "D-78", "D-79", "D-80"].map((ref) => (
          <DecisionRecordCard key={ref} decisionRef={ref} projectId="proj-1" />
        ))}
      </ProjectDecisionsProvider>,
    );

    const activeCalls = mockUseProjectOpenDecisions.mock.calls.filter(([scope]) => scope !== null);
    expect(activeCalls).toHaveLength(1);
    expect(activeCalls[0]).toEqual([{ kind: "project", projectId: "proj-1" }, true]);
    for (const ref of ["D-76", "D-77", "D-78", "D-79", "D-80"]) {
      expect(screen.getByText(`Question for ${ref}?`)).toBeTruthy();
    }
  });
});
