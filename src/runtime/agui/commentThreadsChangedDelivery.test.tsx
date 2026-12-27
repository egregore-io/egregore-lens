// @vitest-environment jsdom
// Delivery of a comment thread change to the core comments port through the
// REAL path: the backend's `emit_change` sends `comment_threads_changed` only
// as an AG-UI CUSTOM frame on the global `agui` channel; the real decoder and
// global bridge re-dispatch it as LENS_COMMENT_THREADS_REFRESH_EVENT; the real
// port adapter turns it into a change for its subscribers. The only fake is
// the backend behind `window.lensElectron`.
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LENS_ACTION_ITEMS_REFRESH_EVENT,
  LENS_COMMENT_THREADS_REFRESH_EVENT,
  LENS_PROJECTS_REFRESH_EVENT,
} from "@/lib/protocol";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import type { CommentsChange } from "@/ports/comments/CommentsPort";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { installLensRuntime } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import type { PersistedActionItem } from "../implementations/tauriDomains";
import { commentsOverNexus } from "./__tests__/fakeCommentsStore";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "./__tests__/fakeActionItemsBackend";

const backend = createFakeActionItemsBackend();

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

function task(id: string): PersistedActionItem {
  return {
    ...EMPTY_DRAFT,
    id,
    ref: "T-7",
    title: id,
    egregoreProjectId: "p1",
    createdAt: 1,
    updatedAt: 1,
    metadata: {},
  } as PersistedActionItem;
}

beforeEach(() => {
  backend.reset();
  backend.install();
  installLensRuntime(
    createTestRuntime({
      actionItems: domainActionItemsRuntime(),
      comments: domainCommentsRuntime(),
    }),
  );
  backend.table.set("a1", task("a1"));
});

afterEach(() => {
  cleanup();
  delete window.lensElectron;
});

// The shared store's feed says only that something changed (see sharedDiscussions.test.tsx).
const formerStore = it.skipIf(commentsOverNexus.use);

describe("comment_threads_changed delivery (backend frame -> decoder -> global bridge -> port)", () => {
  it("bridges comment_threads_changed beside sessions, projects and action items", async () => {
    const seen: Array<[string, unknown]> = [];
    const names = [
      "lens:sessions-refresh",
      LENS_PROJECTS_REFRESH_EVENT,
      LENS_ACTION_ITEMS_REFRESH_EVENT,
      LENS_COMMENT_THREADS_REFRESH_EVENT,
    ];
    const listeners = names.map((name) => {
      const listener = (event: Event) => seen.push([name, (event as CustomEvent).detail]);
      window.addEventListener(name, listener);
      return () => window.removeEventListener(name, listener);
    });
    try {
      render(<Bridge />);
      await waitFor(() => expect(backend.channels.get("agui")?.size).toBe(1));
      act(() => {
        backend.emitFrame("sessions_changed", { id: "s1" });
        backend.emitFrame("projects_changed", { id: "p1", updated: true });
        backend.emitFrame("action_items_changed", { id: "a1", created: true });
        backend.emitFrame("comment_threads_changed", {
          threadId: "th1",
          subjectKind: "task",
          subjectKey: "a1",
          change: "opened",
        });
      });
      expect(seen).toEqual([
        ["lens:sessions-refresh", { id: "s1" }],
        [LENS_PROJECTS_REFRESH_EVENT, { id: "p1", updated: true }],
        [LENS_ACTION_ITEMS_REFRESH_EVENT, { id: "a1", created: true }],
        [
          LENS_COMMENT_THREADS_REFRESH_EVENT,
          { threadId: "th1", subjectKind: "task", subjectKey: "a1", change: "opened" },
        ],
      ]);
    } finally {
      for (const remove of listeners) remove();
    }
  });

  formerStore("tells port subscribers about a write another surface made, and stops after unsubscribe", async () => {
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const changes: CommentsChange[] = [];
    const unsubscribe = port.subscribe((change) => changes.push(change));
    render(<Bridge />);
    await waitFor(() => expect(backend.channels.get("agui")?.size).toBe(1));

    let threadId = "";
    await act(async () => {
      const thread = await port.openThread({ kind: "task", taskId: "a1" });
      threadId = thread.id;
      await port.appendComment(thread.id, "First note");
    });

    expect(changes).toEqual([
      { threadId, subjectKind: "task", subjectKey: "a1", change: "opened" },
      { threadId, subjectKind: "task", subjectKey: "a1", change: "appended" },
    ]);

    unsubscribe();
    unsubscribe();
    await act(async () => {
      await port.closeThread(threadId);
    });
    expect(changes).toHaveLength(2);
  });

  formerStore("delivers the subject_deleted change when a task is deleted with its threads", async () => {
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const changes: CommentsChange[] = [];
    const unsubscribe = port.subscribe((change) => changes.push(change));
    render(<Bridge />);
    await waitFor(() => expect(backend.channels.get("agui")?.size).toBe(1));
    await act(async () => {
      await port.openThread({ kind: "task", taskId: "a1" });
    });
    changes.length = 0;

    await act(async () => {
      await domainActionItemsRuntime().delete("a1", { delete_threads: true });
    });

    expect(changes).toEqual([
      { threadId: null, subjectKind: "task", subjectKey: "a1", change: "subject_deleted" },
    ]);
    unsubscribe();
  });
});
