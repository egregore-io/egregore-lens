// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import {
  createTestRuntime,
  installLensRuntime,
  type ActionDecision,
  type PersistedActionItem,
} from "@/runtime";
import type { BoardLink } from "@/runtime/types/projects";
import {
  getDecisionByIdOrRef,
  getTicketByIdOrRef,
  resetBoardEntityStoreForTests,
  upsertDecisionEntity,
  upsertTicketEntity,
} from "@/stores/entities/boardEntityStore";
import {
  saveActionBoardItem,
  updateActionBoardItem,
  useActionBoardTask,
} from "@/ui/extensions/action-board/actionBoardStore";
import { useAliasData } from "./referenceLoaders";
import { resetReferenceDataForTests } from "./referenceData";
import { normalizeActionItem } from "@/ui/extensions/action-board/actionBoardModel";

function makeTicket(overrides: Partial<PersistedActionItem> = {}): PersistedActionItem {
  return {
    id: "t-entity-1",
    ref: "T-42",
    title: "Unified phone ticket",
    description: "Detailed body text",
    status: "todo",
    owner: "human",
    executionMode: "manual",
    priority: "medium",
    source: "lens",
    project: "Lens",
    egregoreProjectId: "p1",
    assignee: { type: "user", id: "human" },
    acceptance_criteria: "",
    origin: { type: "user", id: "" },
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
    boardSeq: 10,
    boardLinks: [],
    ...overrides,
  };
}

function makeDecision(overrides: Partial<ActionDecision> = {}): ActionDecision {
  return {
    id: "dec-entity-1",
    ref: "D-17",
    project_id: "p1",
    track_id: null,
    title: "Single store for chips",
    context: "Keep chip and board in sync",
    area: "core",
    options: [
      { key: "a", label: "Yes", description: "" },
      { key: "b", label: "No", description: "" },
    ],
    recommended_key: "a",
    recommendation: "Yes",
    state: "open",
    origin: "local_user",
    asked_by: { type: "user", id: "human", label: "Operator" },
    asker: null,
    linked_ticket_id: null,
    answer: null,
    revision: 1,
    created_at: 1000,
    updated_at: 2000,
    decided_at: null,
    ...overrides,
  };
}

describe("unified entity store cross-surface sync", () => {
  beforeEach(() => {
    resetReferenceDataForTests();
    resetBoardEntityStoreForTests();
  });

  afterEach(() => {
    cleanup();
    resetReferenceDataForTests();
    resetBoardEntityStoreForTests();
  });

  it("opens a single ticket from a chip without calling board.items_list", async () => {
    const list = vi.fn(async () => ({ items: [] }));
    const getBatch = vi.fn(async () => ({ items: [makeTicket()], headSeq: 10 }));
    const base = createTestRuntime();
    installLensRuntime({
      ...base,
      actionItems: {
        ...base.actionItems,
        list,
        getBatch,
      },
    });

    const { result } = renderHook(() => useActionBoardTask("T-42"));
    await waitFor(() => expect(result.current.loaded).toBe(true));

    expect(list).not.toHaveBeenCalled();
    expect(getBatch).toHaveBeenCalledTimes(1);
    expect(result.current.task?.id).toBe("t-entity-1");
    expect(result.current.task?.title).toBe("Unified phone ticket");
  });

  it("propagates optimistic updates to chips immediately and rolls back cleanly on refusal", async () => {
    let rejectWrite!: (error: Error) => void;
    const update = vi.fn(
      () =>
        new Promise<PersistedActionItem>((_resolve, reject) => {
          rejectWrite = reject;
        }),
    );
    const base = createTestRuntime();
    installLensRuntime({
      ...base,
      actionItems: {
        ...base.actionItems,
        update,
        getBatch: vi.fn(async () => ({ items: [makeTicket()], headSeq: 10 })),
      },
    });
    upsertTicketEntity(makeTicket());

    function ChipProbe() {
      const state = useAliasData("T-42", "task");
      if (state?.status !== "ready" || state.data.kind !== "task") return <span>loading</span>;
      return <span data-testid="chip-status">{state.data.task.priority}</span>;
    }

    render(<ChipProbe />);
    expect(screen.getByTestId("chip-status").textContent).toBe("medium");

    let pending!: Promise<PersistedActionItem>;
    act(() => {
      pending = updateActionBoardItem("t-entity-1", { priority: "urgent" });
    });
    // Immediate optimistic update before backend responds.
    expect(screen.getByTestId("chip-status").textContent).toBe("urgent");
    expect(getTicketByIdOrRef("T-42")?.priority).toBe("urgent");

    // Backend refuses -> automatic rollback across store and chip.
    await act(async () => {
      rejectWrite(new Error("permission denied"));
      await expect(pending).rejects.toThrow("permission denied");
    });
    expect(screen.getByTestId("chip-status").textContent).toBe("medium");
    expect(getTicketByIdOrRef("T-42")?.priority).toBe("medium");
  });

  it("saveActionBoardItem sends only changed fields and never wipes description on a lean ticket", async () => {
    const update = vi.fn(async (_id: string, patch: Partial<PersistedActionItem>) =>
      makeTicket({ ...patch, boardSeq: 11, updatedAt: 3000 }),
    );
    const base = createTestRuntime();
    installLensRuntime({
      ...base,
      actionItems: {
        ...base.actionItems,
        update,
      },
    });
    const leanTicket = makeTicket({ description: "", boardLinks: undefined, lean: true });
    upsertTicketEntity(leanTicket);

    const edited = normalizeActionItem({ ...leanTicket, title: "Renamed on phone", description: "" })!;
    await saveActionBoardItem(edited);

    expect(update).toHaveBeenCalledTimes(1);
    const sentPatch = update.mock.calls[0]?.[1];
    expect(sentPatch).toEqual({ title: "Renamed on phone" });
    expect("description" in (sentPatch ?? {})).toBe(false);
    expect("boardLinks" in (sentPatch ?? {})).toBe(false);
  });

  it("updates a decision chip in 0 RPCs when a live board.changed decision event carries full decision", async () => {
    const lookupRef = vi.fn();
    const base = createTestRuntime();
    installLensRuntime({
      ...base,
      projects: {
        ...base.projects,
        lookupRef,
      },
    });
    upsertDecisionEntity(makeDecision());

    function DecisionChipProbe() {
      const state = useAliasData("D-17", "decision");
      if (state?.status !== "ready" || state.data.kind !== "decision") return <span>loading</span>;
      return <span data-testid="dec-state">{state.data.decision.state}</span>;
    }

    render(<DecisionChipProbe />);
    expect(screen.getByTestId("dec-state").textContent).toBe("open");

    act(() => {
      window.dispatchEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
          detail: {
            kind: "decision",
            change: "answered",
            decisionId: "dec-entity-1",
            ref: "D-17",
            revision: 2,
            decision: makeDecision({ state: "decided", revision: 2 }),
          },
        }),
      );
    });

    expect(screen.getByTestId("dec-state").textContent).toBe("decided");
    expect(getDecisionByIdOrRef("D-17")?.revision).toBe(2);
    expect(lookupRef).not.toHaveBeenCalled();
  });

  it("merges project-scoped links onto held lean tickets without clearing lean", async () => {
    const wtLink: BoardLink = {
      id: "lnk-wt-1",
      fromId: "t-entity-1",
      kind: "implemented_in",
      toType: "worktree",
      toRef: "/repo/wt-a",
      toVersion: null,
      state: "active",
      metadata: {},
      createdAt: 1,
      updatedAt: 2,
    };
    const listProjectLinks = vi.fn(async () => ({
      projectId: "p1",
      linksByItemId: { "t-entity-1": [wtLink] },
      headSeq: 12,
    }));
    const { ensureProjectSurfaceLinks } = await import("@/stores/entities/boardEntityStore");
    upsertTicketEntity(makeTicket({ description: "", boardLinks: undefined, lean: true }));

    await ensureProjectSurfaceLinks("p1", "coding", ["implemented_in"], { listProjectLinks });

    const ticket = getTicketByIdOrRef("T-42");
    expect(ticket?.lean).toBe(true);
    expect(ticket?.boardLinks?.map((l) => l.toRef)).toEqual(["/repo/wt-a"]);
  });

  it("preserves a new ticket announced by an event between a full board list request and its older response", async () => {
    let resolveList!: (value: { items: PersistedActionItem[]; headSeq: number }) => void;
    const list = vi.fn(
      () =>
        new Promise<{ items: PersistedActionItem[]; headSeq: number }>((resolve) => {
          resolveList = resolve;
        }),
    );
    const base = createTestRuntime();
    installLensRuntime({
      ...base,
      actionItems: {
        ...base.actionItems,
        list,
      },
    });

    const { refreshActionBoardItems } = await import("@/ui/extensions/action-board/actionBoardStore");
    const { isTicketKnownMissing } = await import("@/stores/entities/boardEntityStore");

    // 1. Start a full board list request (whose backend snapshot is at headSeq 10).
    const pendingRefresh = refreshActionBoardItems({ full: true });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));

    // 2. While the list is in flight, a brand-new ticket arrives via live event at boardSeq 11.
    window.dispatchEvent(
      new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
        detail: {
          kind: "item",
          eventType: "item.created",
          itemId: "t-midflight-99",
          item: makeTicket({
            id: "t-midflight-99",
            ref: "T-99",
            title: "Created while list in flight",
            boardSeq: 11,
            updatedAt: 5000,
          }),
        },
      }),
    );
    expect(getTicketByIdOrRef("T-99")?.title).toBe("Created while list in flight");

    // 3. The older list snapshot (headSeq 10, without T-99) resolves.
    resolveList({
      items: [makeTicket({ id: "t-entity-1", ref: "T-42", boardSeq: 10 })],
      headSeq: 10,
    });
    await pendingRefresh;

    // T-99 (boardSeq 11 > headSeq 10) must survive and never be marked missing.
    expect(getTicketByIdOrRef("T-99")?.title).toBe("Created while list in flight");
    expect(isTicketKnownMissing("t-midflight-99")).toBe(false);
    expect(isTicketKnownMissing("T-99")).toBe(false);
  });
});
