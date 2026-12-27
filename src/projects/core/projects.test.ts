import { describe, expect, it } from "vitest";
import {
  LensStoreError,
  type LensBatchRequest,
  type LensBatchResult,
  type LensChangeEvent,
  type LensChangesPage,
  type LensChangesRequest,
  type LensFilter,
  type LensMutationReceipt,
  type LensReadRequest,
  type LensReadResult,
  type LensRow,
  type LensStoreTransport,
} from "@/threads/storage/transport";
import {
  PROJECTS_SUBJECT,
  createProjectService,
  projectTables,
  type ProjectChangeEvent,
} from "./index";

/**
 * In-memory bridge transport faithful to `LensStoreTransport`:
 * supports `read`, atomic `batch` with `expectedRevision` & `expectChanges`,
 * `receipt` idempotency lookup, and event-driven blocking `changes` push.
 */
function createInMemoryBridgeTransport(options?: { bootEpoch?: string }) {
  let bootEpoch = options?.bootEpoch ?? "boot-1";
  let seq = 0;
  const revisions = new Map<string, number>();
  const tables = new Map<string, LensRow[]>([
    ["projects", []],
    ["project_members", []],
    ["project_plugins", []],
  ]);
  const receipts = new Map<string, LensMutationReceipt>();
  const eventLog: LensChangeEvent[] = [];
  const waiters = new Set<() => void>();

  function wakeWaiters() {
    for (const wake of [...waiters]) wake();
  }

  function matchesFilter(row: LensRow, filter: readonly LensFilter[] | undefined): boolean {
    if (!filter || filter.length === 0) return true;
    return filter.every((f) => {
      const value = row[f.col];
      switch (f.op) {
        case "eq":
          return value === f.value;
        case "ne":
          return value !== f.value;
        case "gt":
          return typeof value === "number" && typeof f.value === "number" && value > f.value;
        case "gte":
          return typeof value === "number" && typeof f.value === "number" && value >= f.value;
        case "lt":
          return typeof value === "number" && typeof f.value === "number" && value < f.value;
        case "lte":
          return typeof value === "number" && typeof f.value === "number" && value <= f.value;
        case "in":
          return Array.isArray(f.value) && f.value.includes(value);
        case "is_null":
          return value === null || value === undefined;
        case "is_not_null":
          return value !== null && value !== undefined;
        case "like":
          return typeof value === "string" && typeof f.value === "string" && value.includes(f.value);
      }
    });
  }

  function cloneTables(): Map<string, LensRow[]> {
    const copy = new Map<string, LensRow[]>();
    for (const [name, rows] of tables) {
      copy.set(name, rows.map((r) => ({ ...r })));
    }
    return copy;
  }

  function uniqueKey(table: string, row: LensRow): string {
    if (table === "projects") return String(row.id);
    if (table === "project_members") return `${row.project_id}\0${row.member_id}`;
    if (table === "project_plugins") return `${row.project_id}\0${row.plugin_id}`;
    return JSON.stringify(row);
  }

  const transport: LensStoreTransport = {
    async read(request: LensReadRequest): Promise<LensReadResult> {
      const source = tables.get(request.table);
      if (!source) throw new LensStoreError("invalid_params", `Unknown table ${request.table}`);
      let rows = source.filter((row) => matchesFilter(row, request.filter)).map((r) => ({ ...r }));
      if (request.orderBy && request.orderBy.length > 0) {
        rows.sort((a, b) => {
          for (const order of request.orderBy!) {
            const av = a[order.col];
            const bv = b[order.col];
            if (av === bv) continue;
            const cmp = String(av).localeCompare(String(bv), undefined, { numeric: true });
            return order.dir === "desc" ? -cmp : cmp;
          }
          return 0;
        });
      }
      const offset = request.offset ?? 0;
      const limit = request.limit ?? rows.length;
      const sliced = rows.slice(offset, offset + limit);
      return {
        rows: sliced,
        truncated: offset + sliced.length < rows.length,
        revision: revisions.get(request.subject) ?? 0,
        seq,
        elapsedMs: 1,
        bootEpoch,
      };
    },

    async batch(request: LensBatchRequest): Promise<LensBatchResult> {
      const existingReceipt = receipts.get(request.mutationId);
      if (existingReceipt) {
        return {
          subject: existingReceipt.subject,
          mutationId: existingReceipt.mutationId,
          seq: existingReceipt.seq,
          revision: existingReceipt.revision,
          committedAtMs: existingReceipt.committedAtMs,
          operationChanges: [...existingReceipt.result.operationChanges],
          queueWaitMs: 0,
          elapsedMs: 1,
          bootEpoch,
        };
      }

      const currentRevision = revisions.get(request.subject) ?? 0;
      if (request.expectedRevision !== currentRevision) {
        throw new LensStoreError(
          "stale_revision",
          `stale revision for subject '${request.subject}': expected ${request.expectedRevision}, actual ${currentRevision}`,
        );
      }

      const working = cloneTables();
      const operationChanges: number[] = [];

      for (const op of request.operations) {
        const list = working.get(op.table);
        if (!list) throw new LensStoreError("invalid_params", `Unknown table ${op.table}`);
        let changed = 0;

        if (op.op === "insert") {
          const toInsert = op.rows ?? (op.row ? [op.row] : []);
          const existingKeys = new Set(list.map((r) => uniqueKey(op.table, r)));
          for (const row of toInsert) {
            const key = uniqueKey(op.table, row);
            if (existingKeys.has(key)) {
              throw new LensStoreError("constraint_violation", `Duplicate key in ${op.table}`);
            }
            existingKeys.add(key);
            list.push({ ...row });
            changed++;
          }
        } else if (op.op === "upsert") {
          const toUpsert = op.rows ?? (op.row ? [op.row] : []);
          for (const row of toUpsert) {
            const idx = list.findIndex((existing) =>
              op.conflictColumns.every((col) => existing[col] === row[col]),
            );
            if (idx >= 0) {
              list[idx] = { ...list[idx], ...row };
            } else {
              list.push({ ...row });
            }
            changed++;
          }
        } else if (op.op === "update") {
          for (let i = 0; i < list.length; i++) {
            if (matchesFilter(list[i], op.filter)) {
              list[i] = { ...list[i], ...op.set };
              changed++;
            }
          }
        } else if (op.op === "delete") {
          const kept: LensRow[] = [];
          for (const row of list) {
            if (matchesFilter(row, op.filter)) {
              changed++;
            } else {
              kept.push(row);
            }
          }
          working.set(op.table, kept);
        }

        if (op.expectChanges?.min !== undefined && changed < op.expectChanges.min) {
          throw new LensStoreError("conflict", `Expected at least ${op.expectChanges.min} changes`);
        }
        if (op.expectChanges?.max !== undefined && changed > op.expectChanges.max) {
          throw new LensStoreError("conflict", `Expected at most ${op.expectChanges.max} changes`);
        }
        operationChanges.push(changed);
      }

      // Commit atomically
      for (const [name, rows] of working) tables.set(name, rows);
      seq += 1;
      const nextRevision = currentRevision + 1;
      revisions.set(request.subject, nextRevision);
      const committedAtMs = Date.now();

      const receipt: LensMutationReceipt = {
        subject: request.subject,
        mutationId: request.mutationId,
        seq,
        revision: nextRevision,
        committedAtMs,
        intentDigest: `digest:${request.mutationId}`,
        result: { operationChanges },
      };
      receipts.set(request.mutationId, receipt);

      eventLog.push({
        subject: request.subject,
        mutationId: request.mutationId,
        seq,
        revision: nextRevision,
        committedAtMs,
        operation: request.operation ?? "batch",
      });
      wakeWaiters();

      return {
        subject: request.subject,
        mutationId: request.mutationId,
        seq,
        revision: nextRevision,
        committedAtMs,
        operationChanges,
        queueWaitMs: 0,
        elapsedMs: 1,
        bootEpoch,
      };
    },

    async receipt(mutationId: string) {
      const found = receipts.get(mutationId);
      return found
        ? { bootEpoch, found: true as const, receipt: found }
        : { bootEpoch, found: false as const, receipt: null };
    },

    async changes(request: LensChangesRequest, signal?: AbortSignal): Promise<LensChangesPage> {
      const waitMs = request.waitMs ?? 0;
      const limit = request.limit ?? 100;

      for (;;) {
        if (signal?.aborted) {
          throw new LensStoreError("unavailable", "Change stream aborted");
        }
        if (request.expectedBootEpoch && request.expectedBootEpoch !== bootEpoch) {
          return {
            gap: true,
            reason: "boot_epoch_changed",
            events: [],
            nextSeq: seq,
            latestSeq: seq,
            currentRevision: request.subject ? (revisions.get(request.subject) ?? 0) : 0,
            bootEpoch,
          };
        }
        const matched = eventLog
          .filter(
            (e) =>
              e.seq > request.afterSeq &&
              (request.subject === undefined || e.subject === request.subject),
          )
          .slice(0, limit);
        if (matched.length > 0 || waitMs === 0) {
          const last = matched.at(-1);
          return {
            gap: false,
            reason: null,
            events: matched,
            nextSeq: last ? last.seq : request.afterSeq,
            latestSeq: seq,
            currentRevision: request.subject ? (revisions.get(request.subject) ?? 0) : 0,
            bootEpoch,
          };
        }
        await new Promise<void>((resolve, reject) => {
          const onWake = () => {
            waiters.delete(onWake);
            signal?.removeEventListener("abort", onAbort);
            resolve();
          };
          const onAbort = () => {
            waiters.delete(onWake);
            reject(new LensStoreError("unavailable", "Change stream aborted"));
          };
          waiters.add(onWake);
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
    },
  };

  return {
    transport,
    bumpBootEpoch(next: string) {
      bootEpoch = next;
      wakeWaiters();
    },
    getWaiterCount: () => waiters.size,
  };
}

describe("core projects over bridge transport", () => {
  it("declares only the core project tables", () => {
    expect(projectTables.map((t) => t.name)).toEqual([
      "projects",
      "project_members",
      "project_plugins",
    ]);
  });

  it("supports full project CRUD with name, picture, folder, members, and enabledPlugins", async () => {
    let clock = 1000;
    const bridge = createInMemoryBridgeTransport();
    const service = createProjectService({
      transport: bridge.transport,
      now: () => (clock += 100),
    });

    const created = await service.createProject({
      id: "alpha",
      name: "  Alpha Workspace  ",
      picture: "asset://icons/alpha.png",
      folder: "/workspaces/alpha",
      members: [
        { id: "person_1", kind: "person", role: "owner" },
        { id: "agent_1", kind: "agent", role: "builder" },
      ],
      enabledPlugins: ["lens.action-board", "lens.docs"],
    });

    expect(created).toEqual({
      id: "alpha",
      name: "Alpha Workspace",
      picture: "asset://icons/alpha.png",
      folder: "/workspaces/alpha",
      members: [
        { id: "agent_1", kind: "agent", role: "builder", addedAt: 1100 },
        { id: "person_1", kind: "person", role: "owner", addedAt: 1100 },
      ],
      enabledPlugins: ["lens.action-board", "lens.docs"],
      createdAt: 1100,
      updatedAt: 1100,
      version: 1,
    });

    expect(await service.getProject("alpha")).toEqual(created);
    expect(await service.listProjects()).toEqual([created]);

    const updated = await service.updateProject("alpha", {
      expectedVersion: 1,
      name: "Alpha Prime",
      picture: null,
      folder: "/workspaces/alpha-v2",
    });
    expect(updated.name).toBe("Alpha Prime");
    expect(updated.picture).toBeNull();
    expect(updated.folder).toBe("/workspaces/alpha-v2");
    expect(updated.version).toBe(2);
    expect(updated.updatedAt).toBe(1200);
    expect(updated.createdAt).toBe(1100);

    const deleted = await service.deleteProject("alpha", { expectedVersion: 2 });
    expect(deleted.deleted).toBe(true);
    expect(deleted.projectId).toBe("alpha");
    expect(await service.getProject("alpha")).toBeNull();
    expect(await service.listProjects()).toEqual([]);
  });

  it("enforces optimistic version checks and retries cleanly on unrelated subject contention", async () => {
    const bridge = createInMemoryBridgeTransport();
    const service = createProjectService({ transport: bridge.transport });

    await service.createProject({ id: "p1", name: "First" });
    await service.createProject({ id: "p2", name: "Second" });

    // Stale expectedVersion fails with version_conflict
    await expect(
      service.updateProject("p1", { expectedVersion: 99, name: "Wrong" }),
    ).rejects.toMatchObject({
      name: "LensStoreError",
      kind: "version_conflict",
    });

    // Simulate a concurrent write on p2 between p1's read and batch -> auto-retries on stale_revision
    const realBatch = bridge.transport.batch;
    let injected = false;
    const racingTransport: LensStoreTransport = {
      ...bridge.transport,
      async batch(req) {
        if (!injected && req.operation?.includes("p1")) {
          injected = true;
          await service.updateProject("p2", { expectedVersion: 1, name: "Second Updated" });
        }
        return realBatch(req);
      },
    };
    const racingService = createProjectService({ transport: racingTransport });
    const updatedP1 = await racingService.updateProject("p1", {
      expectedVersion: 1,
      name: "First Updated",
    });
    expect(updatedP1.version).toBe(2);
    expect(updatedP1.name).toBe("First Updated");

    // Simulate a concurrent write on the SAME project p1 -> retry sees version=3 != expected 2 -> version_conflict
    let injectedSame = false;
    const conflictingTransport: LensStoreTransport = {
      ...bridge.transport,
      async batch(req) {
        if (!injectedSame && req.operation?.includes("p1")) {
          injectedSame = true;
          await service.updateProject("p1", { expectedVersion: 2, name: "Winner" });
        }
        return realBatch(req);
      },
    };
    const conflictingService = createProjectService({ transport: conflictingTransport });
    await expect(
      conflictingService.updateProject("p1", { expectedVersion: 2, name: "Loser" }),
    ).rejects.toMatchObject({ kind: "version_conflict" });
  });

  it("handles idempotent writes across create, update, member/plugin mutations, and delete", async () => {
    const bridge = createInMemoryBridgeTransport();
    const service = createProjectService({ transport: bridge.transport });
    const events: ProjectChangeEvent[] = [];
    service.subscribeChanges((e) => events.push(e));

    const firstCreate = await service.createProject({
      id: "idem",
      name: "Idempotent",
      mutationId: "mut-create-1",
    });
    const replayCreate = await service.createProject({
      id: "idem",
      name: "Idempotent",
      mutationId: "mut-create-1",
    });
    expect(replayCreate).toEqual(firstCreate);
    expect(events).toHaveLength(1);

    const firstUpdate = await service.updateProject("idem", {
      expectedVersion: 1,
      name: "Idempotent v2",
      mutationId: "mut-update-1",
    });
    // Replay with the same mutationId succeeds even though version is now 2
    const replayUpdate = await service.updateProject("idem", {
      expectedVersion: 1,
      name: "Idempotent v2",
      mutationId: "mut-update-1",
    });
    expect(replayUpdate).toEqual(firstUpdate);
    expect(events).toHaveLength(2);

    const firstDelete = await service.deleteProject("idem", {
      expectedVersion: 2,
      mutationId: "mut-delete-1",
    });
    const replayDelete = await service.deleteProject("idem", {
      expectedVersion: 2,
      mutationId: "mut-delete-1",
    });
    expect(replayDelete.deleted).toBe(true);
    expect(replayDelete.projectId).toBe(firstDelete.projectId);
    expect(events).toHaveLength(3);
  });

  it("manages members (add, role update, no-op, remove) and plugins (enable, disable)", async () => {
    const bridge = createInMemoryBridgeTransport();
    const service = createProjectService({ transport: bridge.transport });

    await service.createProject({ id: "team", name: "Team Project" });

    const withMember = await service.addMember("team", {
      id: "agent_7",
      kind: "agent",
      role: "reviewer",
      expectedVersion: 1,
    });
    expect(withMember.version).toBe(2);
    expect(withMember.members).toHaveLength(1);
    expect(withMember.members[0]).toMatchObject({
      id: "agent_7",
      kind: "agent",
      role: "reviewer",
    });

    // Re-adding identical member is a no-op (no version bump)
    const noopMember = await service.addMember("team", {
      id: "agent_7",
      kind: "agent",
      role: "reviewer",
      expectedVersion: 2,
    });
    expect(noopMember.version).toBe(2);

    // Updating role bumps version and preserves addedAt
    const promoted = await service.addMember("team", {
      id: "agent_7",
      kind: "agent",
      role: "lead",
      expectedVersion: 2,
    });
    expect(promoted.version).toBe(3);
    expect(promoted.members[0].role).toBe("lead");
    expect(promoted.members[0].addedAt).toBe(withMember.members[0].addedAt);

    // Enable plugin
    const withPlugin = await service.enablePlugin("team", {
      pluginId: "lens.board",
      expectedVersion: 3,
    });
    expect(withPlugin.version).toBe(4);
    expect(withPlugin.enabledPlugins).toEqual(["lens.board"]);
    expect(await service.getProjectEnabledPlugins("team")).toEqual(["lens.board"]);
    expect(await service.getProjectEnabledPlugins("nonexistent")).toEqual([]);

    // Re-enabling same plugin is a no-op
    const noopPlugin = await service.enablePlugin("team", {
      pluginId: "lens.board",
      expectedVersion: 4,
    });
    expect(noopPlugin.version).toBe(4);

    // Disable plugin
    const withoutPlugin = await service.disablePlugin("team", {
      pluginId: "lens.board",
      expectedVersion: 4,
    });
    expect(withoutPlugin.version).toBe(5);
    expect(withoutPlugin.enabledPlugins).toEqual([]);
    expect(await service.getProjectEnabledPlugins("team")).toEqual([]);

    // Remove member
    const withoutMember = await service.removeMember("team", {
      memberId: "agent_7",
      expectedVersion: 5,
    });
    expect(withoutMember.version).toBe(6);
    expect(withoutMember.members).toEqual([]);

    // Removing non-existent member fails with not_found
    await expect(
      service.removeMember("team", { memberId: "missing" }),
    ).rejects.toMatchObject({ kind: "not_found" });
  });

  it("propagates local and remote change events to subscribers without polling or duplicates", async () => {
    const bridge = createInMemoryBridgeTransport();
    const serviceA = createProjectService({ transport: bridge.transport });
    const serviceB = createProjectService({ transport: bridge.transport });

    const allEventsA: ProjectChangeEvent[] = [];
    const allEventsB: ProjectChangeEvent[] = [];
    const onlyP1EventsB: ProjectChangeEvent[] = [];
    const errors: unknown[] = [];

    serviceA.subscribeChanges((e) => allEventsA.push(e));
    serviceB.subscribeChanges(() => {
      throw new Error("listener failure must be isolated");
    });
    serviceB.subscribeChanges((e) => allEventsB.push(e));
    serviceB.subscribeProject("p1", (e) => onlyP1EventsB.push(e));

    // Re-create serviceB with error hook to confirm isolation
    const isolatedErrors: unknown[] = [];
    const serviceC = createProjectService({
      transport: bridge.transport,
      onError: (err) => isolatedErrors.push(err),
    });
    const receivedC: ProjectChangeEvent[] = [];
    serviceC.subscribeChanges(() => {
      throw new Error("boom");
    });
    serviceC.subscribeChanges((e) => receivedC.push(e));

    serviceA.start();
    serviceB.start();
    serviceC.start();

    // Wait one microtask tick for change streams to attach their blocking waiters
    await new Promise((resolve) => setImmediate(resolve));
    expect(bridge.getWaiterCount()).toBe(3);

    // Write from serviceA -> serviceA gets 1 local event (no duplicate from stream), serviceB & C get 1 remote push
    await serviceA.createProject({ id: "p1", name: "Shared One" });
    await serviceA.createProject({ id: "p2", name: "Shared Two" });
    await serviceA.enablePlugin("p1", { pluginId: "lens.canvas" });

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(allEventsA.map((e) => [e.kind, e.projectId])).toEqual([
      ["created", "p1"],
      ["created", "p2"],
      ["plugin_enabled", "p1"],
    ]);
    expect(allEventsB.map((e) => [e.kind, e.projectId])).toEqual([
      ["created", "p1"],
      ["created", "p2"],
      ["plugin_enabled", "p1"],
    ]);
    expect(onlyP1EventsB.map((e) => [e.kind, e.projectId])).toEqual([
      ["created", "p1"],
      ["plugin_enabled", "p1"],
    ]);
    expect(receivedC).toHaveLength(3);
    expect(isolatedErrors).toHaveLength(3);
    expect(errors).toHaveLength(0);

    // Boot epoch change triggers a "synced" event to all listeners
    bridge.bumpBootEpoch("boot-2");
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(allEventsB.at(-1)?.kind).toBe("synced");
    expect(onlyP1EventsB.at(-1)?.kind).toBe("synced");

    serviceA.stop();
    serviceB.stop();
    serviceC.stop();
    await new Promise((resolve) => setImmediate(resolve));
    expect(bridge.getWaiterCount()).toBe(0);
    expect(PROJECTS_SUBJECT).toBe("projects.core");
  });
});
