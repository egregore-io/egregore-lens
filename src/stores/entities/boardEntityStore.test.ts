// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import type { ActionDecision, BoardLink, PersistedActionItem } from "@/runtime/types/projects";
import {
  applyOptimisticDecision,
  applyOptimisticTicket,
  diffTicketPatch,
  ensureDecision,
  ensureProjectSurfaceLinks,
  ensureTicket,
  getDecisionByIdOrRef,
  getTicketByIdOrRef,
  hasHydratedProjectSurfaceLinks,
  ingestBoardEntityEvent,
  isDecisionKnownMissing,
  isTicketKnownMissing,
  isTicketStale,
  reconcileFullBoardTickets,
  removeTicketEntity,
  resetBoardEntityStoreForTests,
  subscribeDecisionEntity,
  subscribeTicketEntity,
  upsertDecisionEntity,
  upsertTicketEntity,
  type BoardEntityDoor,
} from "./boardEntityStore";

function makeTicket(overrides: Partial<PersistedActionItem> = {}): PersistedActionItem {
  return {
    id: "ticket-1",
    ref: "T-10",
    title: "Unify live entity copy",
    description: "Full description body",
    status: "todo",
    owner: "human",
    executionMode: "manual",
    priority: "medium",
    source: "lens",
    project: "Lens",
    egregoreProjectId: "proj-1",
    assignee: { type: "user", id: "human" },
    acceptance_criteria: "",
    origin: { type: "user", id: "" },
    labels: ["core"],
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
    boardSeq: 5,
    boardLinks: [],
    ...overrides,
  };
}

function makeDecision(overrides: Partial<ActionDecision> = {}): ActionDecision {
  return {
    id: "dec-1",
    ref: "D-4",
    project_id: "proj-1",
    track_id: null,
    title: "Choose cache strategy",
    context: "Context text",
    area: "architecture",
    options: [
      { key: "a", label: "Single store", description: "" },
      { key: "b", label: "Per view", description: "" },
    ],
    recommended_key: "a",
    recommendation: "Use one store",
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

describe("boardEntityStore", () => {
  beforeEach(() => {
    resetBoardEntityStoreForTests();
  });

  afterEach(() => {
    resetBoardEntityStoreForTests();
  });

  it("holds one canonical copy by id and ref with per-entity subscription isolation", () => {
    const aListener = vi.fn();
    const bListener = vi.fn();
    const unsubA = subscribeTicketEntity("T-10", aListener);
    const unsubB = subscribeTicketEntity("ticket-2", bListener);

    upsertTicketEntity(makeTicket({ id: "ticket-1", ref: "T-10", title: "Alpha" }));
    expect(aListener).toHaveBeenCalledTimes(1);
    expect(bListener).toHaveBeenCalledTimes(0);

    expect(getTicketByIdOrRef("ticket-1")?.title).toBe("Alpha");
    expect(getTicketByIdOrRef("T-10")?.id).toBe("ticket-1");

    upsertTicketEntity(makeTicket({ id: "ticket-1", ref: "T-10", title: "Alpha updated", boardSeq: 6 }));
    expect(aListener).toHaveBeenCalledTimes(2);
    expect(bListener).toHaveBeenCalledTimes(0);
    expect(getTicketByIdOrRef("T-10")?.title).toBe("Alpha updated");

    unsubA();
    unsubB();
  });

  it("enforces monotonic ordering on boardSeq and decision revision so stale reads never overwrite newer state", () => {
    upsertTicketEntity(makeTicket({ id: "ticket-1", ref: "T-10", status: "done", boardSeq: 12, updatedAt: 5000 }));
    // Stale read arriving later with lower boardSeq is ignored.
    upsertTicketEntity(makeTicket({ id: "ticket-1", ref: "T-10", status: "todo", boardSeq: 9, updatedAt: 9999 }));
    expect(getTicketByIdOrRef("ticket-1")?.status).toBe("done");
    expect(getTicketByIdOrRef("ticket-1")?.boardSeq).toBe(12);

    // Decision revision monotonicity.
    upsertDecisionEntity(makeDecision({ id: "dec-1", ref: "D-4", state: "decided", revision: 3 }));
    upsertDecisionEntity(makeDecision({ id: "dec-1", ref: "D-4", state: "open", revision: 2 }));
    expect(getDecisionByIdOrRef("D-4")?.state).toBe("decided");
    expect(getDecisionByIdOrRef("dec-1")?.revision).toBe(3);
  });

  it("marks lean explicitly, preserves held full fields without erasing lean on newer updates, and upgrades on whole read", () => {
    const link: BoardLink = {
      id: "lnk-1",
      fromId: "ticket-1",
      kind: "approved_mockup",
      toType: "mockup",
      toRef: "mockups/home/index.html",
      toVersion: "rev-1",
      state: "active",
      metadata: { approved: true },
      createdAt: 100,
      updatedAt: 100,
    };

    // Start with a whole ticket.
    upsertTicketEntity(makeTicket({ id: "ticket-1", description: "Full body", boardLinks: [link], boardSeq: 5, lean: undefined }));
    expect(getTicketByIdOrRef("ticket-1")?.lean).toBeFalsy();

    // A lean record at the SAME seq/updatedAt never downgrades the full record.
    upsertTicketEntity(makeTicket({ id: "ticket-1", description: "", boardLinks: undefined, boardSeq: 5, updatedAt: 2000, lean: true }));
    expect(getTicketByIdOrRef("ticket-1")?.lean).toBeFalsy();
    expect(getTicketByIdOrRef("ticket-1")?.description).toBe("Full body");
    expect(getTicketByIdOrRef("ticket-1")?.boardLinks).toHaveLength(1);

    // A NEWER lean record updates status/title while preserving held preview and explicitly staying lean: true.
    upsertTicketEntity(makeTicket({ id: "ticket-1", title: "Renamed", status: "in_progress", description: "", boardLinks: undefined, boardSeq: 8, updatedAt: 3000, lean: true }));
    const afterNewerLean = getTicketByIdOrRef("ticket-1");
    expect(afterNewerLean?.title).toBe("Renamed");
    expect(afterNewerLean?.status).toBe("in_progress");
    expect(afterNewerLean?.lean).toBe(true);
    expect(afterNewerLean?.description).toBe("Full body");
    expect(afterNewerLean?.boardLinks).toHaveLength(1);

    // Whole read at the SAME seq upgrades lean -> full.
    upsertTicketEntity(makeTicket({ id: "ticket-1", title: "Renamed", status: "in_progress", description: "Updated body", boardLinks: [link], boardSeq: 8, updatedAt: 3000 }));
    const afterWhole = getTicketByIdOrRef("ticket-1");
    expect(afterWhole?.lean).toBeFalsy();
    expect(afterWhole?.description).toBe("Updated body");
  });

  it("diffTicketPatch sends only changed fields and never emits description or boardLinks for lean records", () => {
    const base = makeTicket({ id: "ticket-1", title: "Old title", priority: "medium", description: "", lean: true });
    const draft = { ...base, title: "New title", description: "", boardLinks: [] };
    const patch = diffTicketPatch(base, draft);
    expect(patch).toEqual({ title: "New title" });
    expect("description" in patch).toBe(false);
    expect("boardLinks" in patch).toBe(false);
    expect("lean" in patch).toBe(false);
    expect("boardSeq" in patch).toBe(false);

    const wholeBase = makeTicket({ id: "ticket-2", title: "Whole", description: "Old desc", priority: "low" });
    const wholeDraft = { ...wholeBase, description: "New desc", priority: "high" as const };
    expect(diffTicketPatch(wholeBase, wholeDraft)).toEqual({ description: "New desc", priority: "high" });
  });

  it("applies optimistic updates immediately and rolls back cleanly on refusal", () => {
    upsertTicketEntity(makeTicket({ id: "ticket-1", ref: "T-10", status: "todo", priority: "low", boardSeq: 5 }));
    const listener = vi.fn();
    const unsub = subscribeTicketEntity("T-10", listener);

    const pending = applyOptimisticTicket("ticket-1", { status: "in_progress", priority: "high" });
    expect(getTicketByIdOrRef("T-10")?.status).toBe("in_progress");
    expect(getTicketByIdOrRef("ticket-1")?.priority).toBe("high");
    expect(listener).toHaveBeenCalledTimes(1);

    pending.rollback();
    expect(getTicketByIdOrRef("T-10")?.status).toBe("todo");
    expect(getTicketByIdOrRef("ticket-1")?.priority).toBe("low");
    expect(listener).toHaveBeenCalledTimes(2);

    // Decision optimistic + rollback.
    upsertDecisionEntity(makeDecision({ id: "dec-1", ref: "D-4", state: "open", revision: 1 }));
    const decListener = vi.fn();
    const unsubDec = subscribeDecisionEntity("D-4", decListener);
    const pendingDec = applyOptimisticDecision("dec-1", { state: "decided" });
    expect(getDecisionByIdOrRef("D-4")?.state).toBe("decided");
    expect(decListener).toHaveBeenCalledTimes(1);
    pendingDec.rollback();
    expect(getDecisionByIdOrRef("D-4")?.state).toBe("open");
    expect(decListener).toHaveBeenCalledTimes(2);

    unsub();
    unsubDec();
  });

  it("coalesces concurrent chip reads into one batch RPC without calling list", async () => {
    const list = vi.fn();
    const getBatch = vi.fn(async ({ ids, refs }: { ids?: readonly string[]; refs?: readonly string[] }) => ({
      items: [
        makeTicket({ id: "ticket-1", ref: "T-10", title: "Ten" }),
        makeTicket({ id: "ticket-2", ref: "T-11", title: "Eleven" }),
      ].filter((it) => ids?.includes(it.id) || (it.ref && refs?.includes(it.ref))),
      headSeq: 20,
    }));
    const getDecisionsBatch = vi.fn(async () => ({
      decisions: [
        makeDecision({ id: "dec-1", ref: "D-4", title: "Four" }),
        makeDecision({ id: "dec-2", ref: "D-5", title: "Five" }),
      ],
    }));
    const door: BoardEntityDoor = { list, getBatch, getDecisionsBatch };

    const [t1, t2, d1, d2] = await Promise.all([
      ensureTicket("T-10", door),
      ensureTicket("ticket-2", door),
      ensureDecision("D-4", door),
      ensureDecision("dec-2", door),
    ]);

    expect(list).not.toHaveBeenCalled();
    expect(getBatch).toHaveBeenCalledTimes(1);
    expect(getDecisionsBatch).toHaveBeenCalledTimes(1);
    expect(t1.status === "ready" && t1.entity.title).toBe("Ten");
    expect(t2.status === "ready" && t2.entity.title).toBe("Eleven");
    expect(d1.status === "ready" && d1.entity.title).toBe("Four");
    expect(d2.status === "ready" && d2.entity.title).toBe("Five");
  });

  it("updates held tickets and decisions from live lane events in 0 RPCs and preserves held phone entities across catchUp", async () => {
    upsertTicketEntity(makeTicket({ id: "ticket-1", ref: "T-10", status: "todo", boardSeq: 5 }));
    upsertDecisionEntity(makeDecision({ id: "dec-1", ref: "D-4", state: "open", revision: 1 }));

    // Live full item event updates immediately.
    ingestBoardEntityEvent(
      new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
        detail: {
          kind: "item",
          itemId: "ticket-1",
          item: makeTicket({ id: "ticket-1", ref: "T-10", status: "done", title: "Done via event", boardSeq: 7 }),
        },
      }),
    );
    expect(getTicketByIdOrRef("T-10")?.status).toBe("done");
    expect(getTicketByIdOrRef("T-10")?.title).toBe("Done via event");

    // Live full decision event updates immediately.
    ingestBoardEntityEvent(
      new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
        detail: {
          kind: "decision",
          change: "answered",
          decisionId: "dec-1",
          ref: "D-4",
          revision: 2,
          decision: makeDecision({ id: "dec-1", ref: "D-4", state: "decided", revision: 2 }),
        },
      }),
    );
    expect(getDecisionByIdOrRef("D-4")?.state).toBe("decided");
    expect(getDecisionByIdOrRef("dec-1")?.revision).toBe(2);

    // Disconnect / catchUp preserves held entities (never blanks them!).
    ingestBoardEntityEvent(
      new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
        detail: { catchUp: true, reason: "delayed_subscribe" },
      }),
    );
    expect(getTicketByIdOrRef("T-10")?.title).toBe("Done via event");
    expect(getDecisionByIdOrRef("D-4")?.state).toBe("decided");

    // Deletion removes cleanly.
    removeTicketEntity("ticket-1");
    expect(getTicketByIdOrRef("T-10")).toBeNull();
  });

  it("hydrates project-scoped mockup and coding links into held lean tickets without clearing lean", async () => {
    upsertTicketEntity(makeTicket({ id: "ticket-1", ref: "T-10", egregoreProjectId: "proj-1", description: "", boardLinks: undefined, lean: true, boardSeq: 5 }));
    const wtLink: BoardLink = {
      id: "lnk-wt-1",
      fromId: "ticket-1",
      kind: "implemented_in",
      toType: "worktree",
      toRef: "/tmp/wt-feature",
      toVersion: null,
      state: "active",
      metadata: {},
      createdAt: 10,
      updatedAt: 20,
    };
    const listProjectLinks = vi.fn(async () => ({
      projectId: "proj-1",
      linksByItemId: { "ticket-1": [wtLink] },
      headSeq: 6,
    }));

    await ensureProjectSurfaceLinks("proj-1", "coding", ["implemented_in"], { listProjectLinks });
    expect(listProjectLinks).toHaveBeenCalledWith("proj-1", ["implemented_in"]);
    expect(hasHydratedProjectSurfaceLinks("proj-1", "coding")).toBe(true);

    const hydrated = getTicketByIdOrRef("ticket-1");
    expect(hydrated?.lean).toBe(true);
    expect(hydrated?.boardLinks?.map((l) => l.id)).toEqual(["lnk-wt-1"]);
  });

  it("marks unsubscribed held tickets and decisions stale on gap and re-reads on first use without blanking", async () => {
    upsertTicketEntity(makeTicket({ id: "ticket-1", ref: "T-10", status: "todo", title: "Before cut", boardSeq: 5 }));
    upsertDecisionEntity(makeDecision({ id: "dec-1", ref: "D-4", state: "open", revision: 1 }));

    // Nobody is subscribed during the disconnect/catchUp gap.
    ingestBoardEntityEvent(
      new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
        detail: { catchUp: true, reason: "delayed_subscribe" },
      }),
    );

    // Held copies stay visible (never blanked).
    expect(getTicketByIdOrRef("T-10")?.status).toBe("todo");
    expect(getDecisionByIdOrRef("D-4")?.state).toBe("open");

    const getBatch = vi.fn(async () => ({
      items: [makeTicket({ id: "ticket-1", ref: "T-10", status: "done", title: "After cut", boardSeq: 8 })],
      headSeq: 8,
    }));
    const getDecisionsBatch = vi.fn(async () => ({
      decisions: [makeDecision({ id: "dec-1", ref: "D-4", state: "decided", revision: 2 })],
    }));
    const door: BoardEntityDoor = { getBatch, getDecisionsBatch };

    // First use after the cut MUST re-read instead of returning the stale copy blindly.
    const [tRes, dRes] = await Promise.all([
      ensureTicket("T-10", door, { allowLean: true }),
      ensureDecision("D-4", door),
    ]);
    expect(getBatch).toHaveBeenCalledTimes(1);
    expect(getDecisionsBatch).toHaveBeenCalledTimes(1);
    expect(tRes.status === "ready" && tRes.entity.status).toBe("done");
    expect(tRes.status === "ready" && tRes.entity.title).toBe("After cut");
    expect(dRes.status === "ready" && dRes.entity.state).toBe("decided");

    // Subsequent read after revalidation uses the fresh held copy in 0 RPCs.
    await ensureTicket("T-10", door, { allowLean: true });
    await ensureDecision("D-4", door);
    expect(getBatch).toHaveBeenCalledTimes(1);
    expect(getDecisionsBatch).toHaveBeenCalledTimes(1);
  });

  it("asks again after a gap for what was missing before it, and keeps the answer on screen until then", async () => {
    const nothing: BoardEntityDoor = {
      getBatch: vi.fn(async () => ({ items: [], headSeq: 1 })),
      getDecisionsBatch: vi.fn(async () => ({ decisions: [] })),
    };
    const stop = subscribeTicketEntity("T-12", () => {});
    await Promise.all([ensureTicket("T-11", nothing), ensureTicket("T-12", nothing), ensureDecision("D-7", nothing)]);
    expect([isTicketKnownMissing("T-11"), isTicketKnownMissing("T-12"), isDecisionKnownMissing("D-7")]).toEqual([true, true, true]);

    ingestBoardEntityEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { catchUp: true, reason: "reconnected" } }));

    expect([isTicketKnownMissing("T-11"), isTicketKnownMissing("T-12"), isDecisionKnownMissing("D-7")]).toEqual([false, true, false]);
    stop();
  });

  it("chunks more than 200 concurrent ticket or decision requests into batches of at most 200", async () => {
    const ticketBatchSizes: number[] = [];
    const decisionBatchSizes: number[] = [];
    const door: BoardEntityDoor = {
      getBatch: vi.fn(async ({ ids, refs }) => {
        const count = (ids?.length ?? 0) + (refs?.length ?? 0);
        ticketBatchSizes.push(count);
        if (count > 200) throw new Error("too many items requested");
        const items = (refs ?? []).map((ref: string) => {
          const num = Number(ref.slice(2));
          return makeTicket({ id: `ticket-${num}`, ref, title: `Ticket ${num}`, boardSeq: 5 });
        });
        return { items, headSeq: 5 };
      }),
      getDecisionsBatch: vi.fn(async ({ ids, refs }) => {
        const count = (ids?.length ?? 0) + (refs?.length ?? 0);
        decisionBatchSizes.push(count);
        if (count > 200) throw new Error("too many decisions requested");
        const decisions = (refs ?? []).map((ref: string) => {
          const num = Number(ref.slice(2));
          return makeDecision({ id: `dec-${num}`, ref, title: `Decision ${num}`, revision: 1 });
        });
        return { decisions };
      }),
    };

    const ticketResults = await Promise.all(
      Array.from({ length: 250 }, (_, idx) => ensureTicket(`T-${idx + 1}`, door, { allowLean: true })),
    );
    expect(ticketBatchSizes).toEqual([200, 50]);
    expect(ticketResults.every((r) => r.status === "ready")).toBe(true);

    const decisionResults = await Promise.all(
      Array.from({ length: 250 }, (_, idx) => ensureDecision(`D-${idx + 1}`, door)),
    );
    expect(decisionBatchSizes).toEqual([200, 50]);
    expect(decisionResults.every((r) => r.status === "ready")).toBe(true);
  });

  it("does not bake in-flight optimistic values into confirmed state on a status-only event so rollback restores confirmed values", () => {
    upsertTicketEntity(
      makeTicket({
        id: "ticket-1",
        ref: "T-10",
        title: "Confirmed title",
        priority: "medium",
        status: "todo",
        boardSeq: 5,
      }),
    );

    const handle = applyOptimisticTicket("ticket-1", {
      title: "Refused optimistic title",
      priority: "urgent",
    });
    expect(getTicketByIdOrRef("T-10")?.title).toBe("Refused optimistic title");

    // Status-only transition arrives while the optimistic save is still in flight.
    ingestBoardEntityEvent(
      new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
        detail: {
          kind: "item",
          itemId: "ticket-1",
          after: { status: "in_progress" },
        },
      }),
    );

    // Save is refused -> rollback must discard the refused optimistic title & priority,
    // while keeping the confirmed status transition.
    handle.rollback();
    const afterRollback = getTicketByIdOrRef("T-10");
    expect(afterRollback?.status).toBe("in_progress");
    expect(afterRollback?.title).toBe("Confirmed title");
    expect(afterRollback?.priority).toBe("medium");
  });

  it("reconcileFullBoardTickets preserves tickets newer than the list headSeq, tickets with in-flight writes, and removes nothing without headSeq", () => {
    // Existing older ticket and a new ticket arriving via event while a full list (headSeq 10) was in flight.
    upsertTicketEntity(makeTicket({ id: "t-old", ref: "T-10", title: "Old removed", boardSeq: 8 }));
    upsertTicketEntity(makeTicket({ id: "t-new", ref: "T-99", title: "Created mid-flight", boardSeq: 11 }));
    const inFlight = applyOptimisticTicket("t-writing", { title: "Saving" });
    upsertTicketEntity(makeTicket({ id: "t-writing", ref: "T-50", title: "Saving", boardSeq: 9 }));

    // A full list without headSeq must never remove held tickets.
    reconcileFullBoardTickets([makeTicket({ id: "t-kept", ref: "T-1", boardSeq: 5 })]);
    expect(getTicketByIdOrRef("t-old")).not.toBeNull();
    expect(getTicketByIdOrRef("t-new")).not.toBeNull();
    expect(getTicketByIdOrRef("t-writing")).not.toBeNull();

    // A full list WITH headSeq=10 removes t-old (seq 8 <= 10), keeps t-new (seq 11 > 10),
    // and keeps t-writing (write in flight).
    reconcileFullBoardTickets([makeTicket({ id: "t-kept", ref: "T-1", boardSeq: 10 })], { laneSeq: 10 });
    expect(getTicketByIdOrRef("t-old")).toBeNull();
    expect(isTicketKnownMissing("t-old")).toBe(true);
    expect(getTicketByIdOrRef("t-new")?.title).toBe("Created mid-flight");
    expect(isTicketKnownMissing("T-99")).toBe(false);
    expect(getTicketByIdOrRef("t-writing")?.title).toBe("Saving");
    inFlight.rollback();
  });

  it("never deletes a held ticket or decision on fuzzy error texts like no such table, no such file, or command not found", async () => {
    upsertTicketEntity(makeTicket({ id: "t-keep", ref: "T-71", title: "Must survive", boardSeq: 10 }));
    upsertDecisionEntity(makeDecision({ id: "d-keep", ref: "D-71", title: "Decision survives", revision: 2 }));

    for (const errText of ["no such table: action_items", "no such file or directory", "command not found"]) {
      const door: BoardEntityDoor = {
        get: vi.fn(async () => { throw new Error(errText); }),
        getDecision: vi.fn(async () => { throw new Error(errText); }),
      };
      const tRes = await ensureTicket("t-keep", door, { forceRefresh: true });
      const dRes = await ensureDecision("d-keep", door, { forceRefresh: true });
      expect(tRes.status).toBe("unavailable");
      expect(dRes.status).toBe("unavailable");
      expect(getTicketByIdOrRef("t-keep")?.title).toBe("Must survive");
      expect(isTicketKnownMissing("t-keep")).toBe(false);
      expect(isTicketStale("t-keep")).toBe(true);
      expect(getDecisionByIdOrRef("d-keep")?.title).toBe("Decision survives");
      expect(isDecisionKnownMissing("d-keep")).toBe(false);
    }

    // Structured NOT_FOUND code or authoritative omission from batch DOES delete the held copy.
    const notFoundErr = Object.assign(new Error("Unknown board item"), { code: "NOT_FOUND" });
    const structuredDoor: BoardEntityDoor = {
      get: vi.fn(async () => { throw notFoundErr; }),
      getDecisionsBatch: vi.fn(async () => ({ decisions: [] })),
    };
    const tGone = await ensureTicket("t-keep", structuredDoor, { forceRefresh: true });
    const dGone = await ensureDecision("d-keep", structuredDoor, { forceRefresh: true });
    expect(tGone.status).toBe("missing");
    expect(dGone.status).toBe("missing");
    expect(getTicketByIdOrRef("t-keep")).toBeNull();
    expect(getDecisionByIdOrRef("d-keep")).toBeNull();
  });
});
