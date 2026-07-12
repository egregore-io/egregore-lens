import { describe, expect, it, vi } from "vitest";
import type { LensProjectionWindow } from "@/lib/types";
import type { LensRuntimeContract } from "@/runtime";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import type { ChatUiRow } from "./chatRowCache";
import {
  PACT_VIEWPORT_PAGE_LIMIT,
  PactViewportStore,
  type PactViewportIdentity,
} from "./pactViewportStore";

const MAIN: PactViewportIdentity = {
  sessionId: "session-a",
  agentId: null,
  mode: "activity_surface",
};

describe("PactViewportStore", () => {
  it("cold-loads one bounded tail then asks only for rows after its cursor", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(
        page([row("m1", 1), row("m2", 2)], {
          before: "m1",
          after: "m2",
          hasBefore: true,
        }),
      )
      .mockResolvedValueOnce(
        page([row("m3", 3)], { before: "m3", after: "m3" }),
      );
    const store = new PactViewportStore(runtimeWith(read));

    await store.refresh(MAIN);
    await store.refresh(MAIN);

    expect(read).toHaveBeenNthCalledWith(1, "session-a", {
      agent_id: null,
      mode: "activity_surface",
      anchor_row_id: null,
      anchor_seq: null,
      direction: "before",
      limit: PACT_VIEWPORT_PAGE_LIMIT,
    });
    expect(read).toHaveBeenNthCalledWith(2, "session-a", {
      agent_id: null,
      mode: "activity_surface",
      anchor_row_id: "m2",
      anchor_seq: 2,
      direction: "after",
      limit: PACT_VIEWPORT_PAGE_LIMIT,
    });
    expect(store.getSnapshot(MAIN).rows.map((item) => item.row_id)).toEqual([
      "m1",
      "m2",
      "m3",
    ]);
  });

  it("prepends older pages once per advancing cursor", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(
        page([row("m3", 3), row("m4", 4)], {
          before: "m3",
          after: "m4",
          hasBefore: true,
        }),
      )
      .mockResolvedValueOnce(
        page([row("m1", 1), row("m2", 2)], {
          before: "m1",
          after: "m2",
        }),
      );
    const store = new PactViewportStore(runtimeWith(read));
    await store.refresh(MAIN);

    await Promise.all([store.loadBefore(MAIN), store.loadBefore(MAIN)]);
    await store.loadBefore(MAIN);

    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith("session-a", {
      agent_id: null,
      mode: "activity_surface",
      anchor_row_id: "m3",
      anchor_seq: 3,
      direction: "before",
      limit: PACT_VIEWPORT_PAGE_LIMIT,
    });
    expect(store.getSnapshot(MAIN).rows.map((item) => item.row_id)).toEqual([
      "m1",
      "m2",
      "m3",
      "m4",
    ]);
  });

  it("reuses cached lanes across A to B to A navigation", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(
        page([row("a1", 1)], { before: "a1", after: "a1" }),
      )
      .mockResolvedValueOnce(
        page([row("b1", 1, "session-b")], { before: "b1", after: "b1" }),
      )
      .mockResolvedValueOnce(page([], {}));
    const store = new PactViewportStore(runtimeWith(read));
    const other = { ...MAIN, sessionId: "session-b" };

    await store.refresh(MAIN);
    await store.refresh(other);
    expect(store.getSnapshot(MAIN).rows.map((item) => item.row_id)).toEqual([
      "a1",
    ]);
    await store.refresh(MAIN);

    expect(read).toHaveBeenNthCalledWith(
      3,
      "session-a",
      expect.objectContaining({ direction: "after", anchor_row_id: "a1" }),
    );
    expect(store.getSnapshot(MAIN).rows.map((item) => item.row_id)).toEqual([
      "a1",
    ]);
  });

  it("keeps durable child branches isolated under one session", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(
        page([row("child-a", 1)], {
          before: "child-a",
          after: "child-a",
          branch: "a",
        }),
      )
      .mockResolvedValueOnce(
        page([row("child-b", 1)], {
          before: "child-b",
          after: "child-b",
          branch: "b",
        }),
      );
    const store = new PactViewportStore(runtimeWith(read));
    const childA = { ...MAIN, agentId: "a" };
    const childB = { ...MAIN, agentId: "b" };

    await store.refresh(childA);
    await store.refresh(childB);

    expect(store.getSnapshot(childA).rows.map((item) => item.row_id)).toEqual([
      "child-a",
    ]);
    expect(store.getSnapshot(childB).rows.map((item) => item.row_id)).toEqual([
      "child-b",
    ]);
    expect(read.mock.calls.map(([, options]) => options.agent_id)).toEqual([
      "a",
      "b",
    ]);
  });

  it("blocks a malformed before cursor that claims history without advancing", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(
        page([row("m2", 2), row("m3", 3)], {
          before: "m2",
          after: "m3",
          hasBefore: true,
        }),
      )
      .mockResolvedValueOnce(
        page([row("m2", 2)], {
          before: "m2",
          after: "m2",
          hasBefore: true,
        }),
      );
    const store = new PactViewportStore(runtimeWith(read));
    await store.refresh(MAIN);

    await expect(store.loadBefore(MAIN)).rejects.toThrow(
      /cursor did not advance/,
    );
    await store.loadBefore(MAIN);

    expect(read).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(MAIN).rows.map((item) => item.row_id)).toEqual([
      "m2",
      "m3",
    ]);
  });

  it("replaces only one lane when its PACT ledger changes", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(
        page([row("old", 1)], {
          before: "old",
          after: "old",
          root: "old-root",
        }),
      )
      .mockResolvedValueOnce(
        page([row("foreign", 2)], {
          before: "foreign",
          after: "foreign",
          root: "new-root",
        }),
      )
      .mockResolvedValueOnce(
        page([row("new", 1)], {
          before: "new",
          after: "new",
          root: "new-root",
        }),
      );
    const store = new PactViewportStore(runtimeWith(read));

    await store.refresh(MAIN);
    await store.refresh(MAIN);

    expect(read.mock.calls.map(([, options]) => options.direction)).toEqual([
      "before",
      "after",
      "before",
    ]);
    expect(store.getSnapshot(MAIN).rows.map((item) => item.row_id)).toEqual([
      "new",
    ]);
  });

  it("rebases one bounded latest page when PACT rejects a stale tail anchor", async () => {
    let resolveLatest!: (value: LensProjectionWindow) => void;
    const latest = new Promise<LensProjectionWindow>((resolve) => {
      resolveLatest = resolve;
    });
    const read = vi
      .fn()
      .mockResolvedValueOnce(
        page([row("old", 1)], { before: "old", after: "old" }),
      )
      .mockRejectedValueOnce(
        new Error(
          "PactInvalidInput: stale message stream anchor node:old: seq 1 does not match immutable order 2",
        ),
      )
      .mockReturnValueOnce(latest);
    const store = new PactViewportStore(runtimeWith(read));
    await store.refresh(MAIN);

    const refreshing = store.refresh(MAIN);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));

    expect(store.getSnapshot(MAIN)).toMatchObject({
      loadingInitial: true,
      beforeCursor: null,
      afterCursor: null,
      error: null,
    });
    expect(store.getSnapshot(MAIN).rows.map((item) => item.row_id)).toEqual([
      "old",
    ]);

    resolveLatest(
      page([row("new", 2)], { before: "new", after: "new", root: "root" }),
    );
    await refreshing;

    expect(
      read.mock.calls.map(([, options]) => [
        options.direction,
        options.anchor_row_id,
      ]),
    ).toEqual([
      ["before", null],
      ["after", "old"],
      ["before", null],
    ]);
    expect(store.getSnapshot(MAIN)).toMatchObject({
      loadingInitial: false,
      error: null,
    });
    expect(store.getSnapshot(MAIN).rows.map((item) => item.row_id)).toEqual([
      "new",
    ]);
  });

  it("rebases a missing history anchor without letting its old generation redraw", async () => {
    let rejectOlder!: (reason: unknown) => void;
    const older = new Promise<LensProjectionWindow>((_resolve, reject) => {
      rejectOlder = reject;
    });
    const read = vi
      .fn()
      .mockResolvedValueOnce(
        page([row("m2", 2), row("m3", 3)], {
          before: "m2",
          after: "m3",
          hasBefore: true,
        }),
      )
      .mockReturnValueOnce(older)
      .mockResolvedValueOnce(
        page([row("new", 4)], { before: "new", after: "new" }),
      );
    const store = new PactViewportStore(runtimeWith(read));
    await store.refresh(MAIN);

    const history = store.loadBefore(MAIN);
    rejectOlder(
      new Error("PactNotFound: message stream anchor row not found: node:m2"),
    );
    await history;

    expect(read).toHaveBeenCalledTimes(3);
    expect(store.getSnapshot(MAIN).rows.map((item) => item.row_id)).toEqual([
      "new",
    ]);
    expect(store.getSnapshot(MAIN).error).toBeNull();
  });

  it("ignores an older in-flight page after another cursor rebases the lane", async () => {
    let resolveOlder!: (value: LensProjectionWindow) => void;
    const older = new Promise<LensProjectionWindow>((resolve) => {
      resolveOlder = resolve;
    });
    const read = vi
      .fn()
      .mockResolvedValueOnce(
        page([row("m2", 2), row("m3", 3)], {
          before: "m2",
          after: "m3",
          hasBefore: true,
        }),
      )
      .mockReturnValueOnce(older)
      .mockRejectedValueOnce(
        new Error(
          "PactInvalidInput: stale message stream anchor node:m3: seq 3 does not match immutable order 4",
        ),
      )
      .mockResolvedValueOnce(
        page([row("new", 4)], { before: "new", after: "new" }),
      );
    const store = new PactViewportStore(runtimeWith(read));
    await store.refresh(MAIN);

    const oldHistory = store.loadBefore(MAIN);
    await store.refresh(MAIN);
    resolveOlder(
      page([row("m1", 1)], {
        before: "m1",
        after: "m1",
        hasAfter: true,
      }),
    );
    await oldHistory;

    expect(read).toHaveBeenCalledTimes(4);
    expect(store.getSnapshot(MAIN).rows.map((item) => item.row_id)).toEqual([
      "new",
    ]);
    expect(store.getSnapshot(MAIN).error).toBeNull();
  });

  it("keeps verified rows visible when the bounded stale-anchor rebase fails", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(
        page([row("old", 1)], { before: "old", after: "old" }),
      )
      .mockRejectedValueOnce(
        new Error("PactNotFound: message stream anchor seq not found: 1"),
      )
      .mockRejectedValueOnce(new Error("latest PACT page unavailable"));
    const store = new PactViewportStore(runtimeWith(read));
    await store.refresh(MAIN);

    await expect(store.refresh(MAIN)).rejects.toThrow(
      "latest PACT page unavailable",
    );

    expect(read).toHaveBeenCalledTimes(3);
    expect(store.getSnapshot(MAIN).rows.map((item) => item.row_id)).toEqual([
      "old",
    ]);
    expect(store.getSnapshot(MAIN)).toMatchObject({
      loadingInitial: false,
      beforeCursor: null,
      afterCursor: null,
      error: "latest PACT page unavailable",
    });
  });

  it("evicts the least-recently-used lane instead of growing without bound", async () => {
    const read = vi.fn(async (sessionId: string) =>
      page([row(`row-${sessionId}`, 1, sessionId)], {
        before: `row-${sessionId}`,
        after: `row-${sessionId}`,
        branch: sessionId,
      }),
    );
    const store = new PactViewportStore(runtimeWith(read));
    for (let index = 0; index < 33; index += 1) {
      await store.refresh({ ...MAIN, sessionId: `session-${index}` });
    }

    expect(
      store.getSnapshot({ ...MAIN, sessionId: "session-0" }).hydrated,
    ).toBe(false);
    expect(
      store.getSnapshot({ ...MAIN, sessionId: "session-32" }).hydrated,
    ).toBe(true);
  });
});

function runtimeWith(
  getPactStream: ReturnType<typeof vi.fn>,
): LensRuntimeContract {
  return createTestRuntime({
    sessions: { getPactStream } as unknown as LensRuntimeContract["sessions"],
  });
}

function row(rowId: string, seq: number, sessionId = "session-a"): ChatUiRow {
  return {
    key: `${sessionId}:${rowId}`,
    row_id: rowId,
    session_id: sessionId,
    surface: "chat",
    seq,
    kind: "message",
    payload: {
      message: {
        id: rowId,
        role: "assistant",
        content: rowId,
        timestamp: seq,
      },
    },
    created_at_ms: seq,
    updated_at_ms: seq,
  };
}

function page(
  rows: readonly ChatUiRow[],
  options: {
    before?: string;
    after?: string;
    hasBefore?: boolean;
    hasAfter?: boolean;
    root?: string;
    branch?: string;
  },
): LensProjectionWindow {
  const byId = new Map(rows.map((item) => [item.row_id, item]));
  const cursor = (id: string | undefined) =>
    id ? { row_id: id, seq: byId.get(id)?.seq ?? null } : undefined;
  return {
    schema: "pact.stream.v1",
    session_id: "session-a",
    branch_id: options.branch ?? "session-a",
    revision: 1,
    surface: "chat",
    direction: "before",
    head: { root_id: options.root ?? "root", revision: 1 },
    anchor: {},
    rows: rows.map((item) => ({
      row_id: item.row_id,
      session_id: item.session_id,
      seq: item.seq,
      kind: item.kind,
      payload: item.payload,
      created_at_ms: item.created_at_ms,
      updated_at_ms: item.updated_at_ms,
    })),
    cursors: {
      before: cursor(options.before),
      after: cursor(options.after),
    },
    has_before: options.hasBefore ?? false,
    has_after: options.hasAfter ?? false,
  };
}
