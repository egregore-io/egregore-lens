// @vitest-environment jsdom
/**
 * Phone-only chip catch-up tests.
 * Intentionally NEVER imports `actionBoardStore` to prove that registering the
 * entity door happens at runtime installation, not only when the board loads.
 */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import {
  createTestRuntime,
  installLensRuntime,
  type PersistedActionItem,
} from "@/runtime";
import {
  ingestBoardEntityEvent,
  resetBoardEntityStoreForTests,
  upsertTicketEntity,
} from "@/stores/entities/boardEntityStore";
import { useAliasData } from "./referenceLoaders";
import { resetReferenceDataForTests } from "./referenceData";

function makeTicket(overrides: Partial<PersistedActionItem> = {}): PersistedActionItem {
  return {
    id: "t-phone-1",
    ref: "T-77",
    title: "Phone chat chip ticket",
    description: "Body",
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

describe("Phone chips catch-up without loading actionBoardStore", () => {
  beforeEach(() => {
    resetReferenceDataForTests();
    resetBoardEntityStoreForTests();
  });

  afterEach(() => {
    cleanup();
    resetReferenceDataForTests();
    resetBoardEntityStoreForTests();
  });

  it("revalidates a subscribed chip on catchUp using the runtime-installed door without actionBoardStore", async () => {
    const getBatch = vi.fn(async () => ({
      items: [makeTicket({ status: "done", title: "Updated during cut", boardSeq: 14 })],
      headSeq: 14,
    }));
    const list = vi.fn(async () => ({ items: [] }));
    const base = createTestRuntime();
    const rt = createTestRuntime({
      actionItems: {
        ...base.actionItems,
        list,
        get: vi.fn(async () => makeTicket()),
        getBatch,
      },
    });
    installLensRuntime(rt);

    upsertTicketEntity(makeTicket({ status: "todo", title: "Before cut", boardSeq: 10 }));

    const { result } = renderHook(() => useAliasData("T-77", "task"));
    expect(result.current?.status).toBe("ready");
    if (result.current?.status === "ready" && result.current.data.kind === "task") {
      expect(result.current.data.task.status).toBe("todo");
    }

    act(() => {
      ingestBoardEntityEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
          detail: { catchUp: true, reason: "delayed_subscribe" },
        }),
      );
    });

    await waitFor(() => {
      expect(result.current?.status).toBe("ready");
      if (result.current?.status === "ready" && result.current.data.kind === "task") {
        expect(result.current.data.task.status).toBe("done");
        expect(result.current.data.task.title).toBe("Updated during cut");
      }
    });
    expect(getBatch).toHaveBeenCalledTimes(1);
    expect(list).not.toHaveBeenCalled();
  });

  it("revalidates a previously unsubscribed held chip on first mount after a catchUp gap", async () => {
    const getBatch = vi.fn(async () => ({
      items: [makeTicket({ status: "in_review", title: "Changed while unmounted", boardSeq: 15 })],
      headSeq: 15,
    }));
    const base = createTestRuntime();
    const rt = createTestRuntime({
      actionItems: {
        ...base.actionItems,
        list: vi.fn(async () => ({ items: [] })),
        get: vi.fn(async () => makeTicket()),
        getBatch,
      },
    });
    installLensRuntime(rt);

    upsertTicketEntity(makeTicket({ status: "todo", title: "Cached before cut", boardSeq: 10 }));

    // Cut happens while NO chip is mounted for T-77.
    act(() => {
      ingestBoardEntityEvent(
        new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
          detail: { catchUp: true, reason: "delayed_subscribe" },
        }),
      );
    });
    expect(getBatch).not.toHaveBeenCalled();

    // Later, a chip mounts for T-77: renders held copy immediately (never blanks) AND re-reads.
    const { result } = renderHook(() => useAliasData("T-77", "task"));
    expect(result.current?.status).toBe("ready");
    if (result.current?.status === "ready" && result.current.data.kind === "task") {
      expect(result.current.data.task.title).toBe("Cached before cut");
    }

    await waitFor(() => {
      expect(result.current?.status).toBe("ready");
      if (result.current?.status === "ready" && result.current.data.kind === "task") {
        expect(result.current.data.task.status).toBe("in_review");
        expect(result.current.data.task.title).toBe("Changed while unmounted");
      }
    });
    expect(getBatch).toHaveBeenCalledTimes(1);
  });

  it("keeps showing the held chip copy when a refresh fails with unavailable (line cut never blanks)", async () => {
    const lookupRef = vi.fn(async () => {
      throw new Error("Lens disconnected.");
    });
    const base = createTestRuntime();
    installLensRuntime(
      createTestRuntime({
        projects: {
          ...base.projects,
          lookupRef,
        },
      }),
    );

    upsertTicketEntity(makeTicket({ status: "in_progress", title: "Known before cut", boardSeq: 10 }));

    const { result } = renderHook(() => useAliasData("T-77", "task"));
    expect(result.current?.status).toBe("ready");

    // Trigger a refresh while offline: lookupRef rejects with unavailable.
    act(() => {
      window.dispatchEvent(new Event(LENS_ACTION_ITEMS_REFRESH_EVENT));
    });
    await waitFor(() => expect(lookupRef).toHaveBeenCalled());

    // Held copy must stay visible (never blanked to unavailable!).
    expect(result.current?.status).toBe("ready");
    if (result.current?.status === "ready" && result.current.data.kind === "task") {
      expect(result.current.data.task.title).toBe("Known before cut");
      expect(result.current.data.task.status).toBe("in_progress");
    }
  });
});
