// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ActionBoardArchived } from "./ActionBoardArchived";

const listArchivedMock = vi.fn();
const restoreMock = vi.fn();
const sweepMock = vi.fn();
const getScheduleMock = vi.fn();
const setScheduleMock = vi.fn();
const refreshMock = vi.fn();
const openTicketMock = vi.fn();

vi.mock("@/ui/extensions/host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ui/extensions/host")>();
  return {
    ...actual,
    listArchivedActionItems: (...args: unknown[]) => listArchivedMock(...args),
    restoreActionItem: (...args: unknown[]) => restoreMock(...args),
    runActionDedupeSweep: (...args: unknown[]) => sweepMock(...args),
    getActionDedupeSweepSchedule: (...args: unknown[]) => getScheduleMock(...args),
    setActionDedupeSweepSchedule: (...args: unknown[]) => setScheduleMock(...args),
    useOpenTaskTabOptional: () => null,
  };
});

vi.mock("./actionBoardStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./actionBoardStore")>();
  return {
    ...actual,
    refreshActionBoardItems: (...args: unknown[]) => refreshMock(...args),
  };
});

vi.mock("./actionBoardTicketOpen", () => ({
  openTicket: (...args: unknown[]) => openTicketMock(...args),
}));

describe("ActionBoardArchived (/ D-112a)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listArchivedMock.mockResolvedValue({
      items: [
        {
          id: "board-dup-1",
          ref: "T-205",
          title: "Duplicate mobile socket reconnect",
          description: "",
          status: "todo",
          owner: "unassigned",
          executionMode: "manual",
          priority: "medium",
          source: "lens",
          project: "Nexus",
          egregoreProjectId: "proj-1",
          assignee: { type: "user", id: "" },
          acceptance_criteria: "",
          origin: { type: "user", id: "" },
          parent_id: null,
          labels: [],
          dueDate: "",
          scheduledStart: "",
          scheduledEnd: "",
          estimateMinutes: null,
          repo: "",
          repoUrl: "",
          branch: "",
          linkedFile: "",
          linkedSessionIds: [],
          linkedPullRequest: "",
          linkedIssue: "",
          linearKey: "",
          linearUrl: "",
          externalId: "",
          runId: "",
          sessionId: "",
          lastAgentStatus: "",
          lastAgentError: "",
          lastAgentEventAt: null,
          createdAt: 1000,
          updatedAt: 2000,
          completedAt: null,
          metadata: {},
          archivedAt: 3000,
          archivedBy: "verifier",
          archiveReason: "Merged into T-100",
          canonicalItemId: "board-canon-1",
          canonicalItemRef: "T-100",
          updateCount: 2,
        },
      ],
      headSeq: 5,
    });
    restoreMock.mockResolvedValue({ id: "board-dup-1", archivedAt: null });
    refreshMock.mockResolvedValue(undefined);
    sweepMock.mockResolvedValue({
      mode: "hybrid",
      scanned_count: 14,
      clusters_found: 2,
      decisions_created: 2,
      open_dedupe_decisions: 2,
      skipped_decided: 0,
      skipped_open: 0,
      skipped_cap: 0,
      clusters: [],
    });
    getScheduleMock.mockResolvedValue({
      paused: true,
      interval_secs: 604800,
      max_open: 5,
      last_run_at_ms: null,
      next_run_at_ms: null,
      updated_by: "default",
      updated_at_ms: null,
    });
    setScheduleMock.mockImplementation(async (input: { paused: boolean }) => ({
      paused: input.paused,
      interval_secs: 604800,
      max_open: 5,
      last_run_at_ms: null,
      next_run_at_ms: input.paused ? null : 999999,
      updated_by: "user",
      updated_at_ms: 5000,
    }));
    openTicketMock.mockReturnValue("opened");
  });

  it("renders archived tickets with canonical link, pauses weekly sweep by default, toggles schedule, and runs sweep manually", async () => {
    render(<ActionBoardArchived scope="proj-1" projectName="Nexus" />);

    expect(await screen.findByText("Duplicate mobile socket reconnect")).toBeTruthy();
    expect(screen.getByText("Merged into T-100")).toBeTruthy();
    expect(screen.getByTestId("dedupe-sweep-schedule-status").textContent).toContain("Paused");

    fireEvent.click(screen.getByRole("button", { name: /Resume weekly sweep/i }));
    await waitFor(() =>
      expect(setScheduleMock).toHaveBeenCalledWith({ paused: false, actor: "user" }),
    );
    expect(await screen.findByText(/Weekly duplicate sweep resumed/i)).toBeTruthy();
    expect(screen.getByTestId("dedupe-sweep-schedule-status").textContent).toContain("Active");

    fireEvent.click(screen.getByRole("button", { name: /Pause weekly sweep/i }));
    await waitFor(() =>
      expect(setScheduleMock).toHaveBeenCalledWith({ paused: true, actor: "user" }),
    );
    expect(screen.getByTestId("dedupe-sweep-schedule-status").textContent).toContain("Paused");

    fireEvent.click(screen.getByRole("button", { name: /Canonical T-100/i }));
    expect(openTicketMock).toHaveBeenCalledWith("board-canon-1", "rail");

    fireEvent.click(screen.getByRole("button", { name: /Restore/i }));
    await waitFor(() =>
      expect(restoreMock).toHaveBeenCalledWith({
        id: "board-dup-1",
        actor: "user",
        note: "Restored from Archived view",
      }),
    );
    expect(refreshMock).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Run sweep now/i }));
    expect(await screen.findByText(/opened 2 Decision cards in Decisions/i)).toBeTruthy();
  });
});
