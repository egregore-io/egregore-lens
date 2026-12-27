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
  CORE_SETTINGS_SUBJECT,
  createCoreSettingsService,
  DEFAULT_PREFERENCES,
  DEFAULT_PROFILE_ID,
  DEFAULT_THEME_SETTINGS,
  SettingsError,
  type CoreSettingsEvent,
} from "./index";

/**
 * In-memory bridge transport test double implementing read, batch, receipt, and
 * event-driven changes with optimistic revision checks and mutationId receipts.
 */
function createInMemoryBridgeTransport(options?: { failNextBatchAfterCommit?: LensStoreError }) {
  const tables = new Map<string, LensRow[]>();
  const revisions = new Map<string, number>();
  const receipts = new Map<string, LensMutationReceipt>();
  const events: LensChangeEvent[] = [];
  const waiters = new Set<() => void>();
  let seq = 0;
  let bootEpoch = "epoch-1";
  let failAfterCommit = options?.failNextBatchAfterCommit ?? null;

  function rowsOf(table: string): LensRow[] {
    let list = tables.get(table);
    if (!list) {
      list = [];
      tables.set(table, list);
    }
    return list;
  }

  function matchesFilter(row: LensRow, filter?: readonly LensFilter[]): boolean {
    if (!filter || filter.length === 0) return true;
    for (const f of filter) {
      const val = row[f.col];
      switch (f.op) {
        case "eq":
          if (val !== f.value) return false;
          break;
        case "ne":
          if (val === f.value) return false;
          break;
        case "is_null":
          if (val !== null && val !== undefined) return false;
          break;
        case "is_not_null":
          if (val === null || val === undefined) return false;
          break;
        default:
          throw new Error(`Unsupported filter op in test double: ${f.op}`);
      }
    }
    return true;
  }

  function wakeWaiters(): void {
    for (const notify of [...waiters]) notify();
    waiters.clear();
  }

  const transport: LensStoreTransport = {
    async read(request: LensReadRequest): Promise<LensReadResult> {
      const revision = revisions.get(request.subject) ?? 0;
      let matched = rowsOf(request.table)
        .filter((row) => matchesFilter(row, request.filter))
        .map((row) => ({ ...row }));

      if (request.orderBy && request.orderBy.length > 0) {
        const [{ col, dir = "asc" }] = request.orderBy;
        matched.sort((a, b) => {
          const av = a[col] as number | string;
          const bv = b[col] as number | string;
          if (av === bv) return 0;
          const cmp = av < bv ? -1 : 1;
          return dir === "desc" ? -cmp : cmp;
        });
      }

      const offset = request.offset ?? 0;
      const limit = request.limit ?? 500;
      const slice = matched.slice(offset, offset + limit);
      return {
        rows: slice,
        truncated: offset + slice.length < matched.length,
        revision,
        seq,
        elapsedMs: 1,
        bootEpoch,
      };
    },

    async batch(request: LensBatchRequest): Promise<LensBatchResult> {
      const existingReceipt = receipts.get(request.mutationId);
      if (existingReceipt) {
        throw new LensStoreError("duplicate_mutation_id", "Mutation already applied", {
          receipt: existingReceipt,
        });
      }

      const currentRevision = revisions.get(request.subject) ?? 0;
      if (request.expectedRevision !== currentRevision) {
        throw new LensStoreError(
          "stale_revision",
          `stale revision for subject '${request.subject}': expected ${request.expectedRevision}, actual ${currentRevision}`,
        );
      }

      const operationChanges: number[] = [];
      for (const op of request.operations) {
        const list = rowsOf(op.table);
        let changed = 0;

        if (op.op === "insert") {
          const toInsert = op.rows ?? [op.row];
          for (const row of toInsert) {
            list.push({ ...row });
            changed++;
          }
        } else if (op.op === "upsert") {
          const toUpsert = op.rows ?? [op.row];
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
          for (let i = list.length - 1; i >= 0; i--) {
            if (matchesFilter(list[i], op.filter)) {
              list.splice(i, 1);
              changed++;
            }
          }
        }

        if (op.expectChanges?.min !== undefined && changed < op.expectChanges.min) {
          throw new LensStoreError("constraint_violation", "Fewer rows changed than expected");
        }
        if (op.expectChanges?.max !== undefined && changed > op.expectChanges.max) {
          throw new LensStoreError("constraint_violation", "More rows changed than expected");
        }
        operationChanges.push(changed);
      }

      seq++;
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

      events.push({
        subject: request.subject,
        mutationId: request.mutationId,
        seq,
        revision: nextRevision,
        committedAtMs,
        operation: request.operation ?? "batch",
      });

      wakeWaiters();

      if (failAfterCommit) {
        const err = failAfterCommit;
        failAfterCommit = null;
        throw err;
      }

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
      if (!found) return { found: false as const, receipt: null, bootEpoch };
      return { found: true as const, receipt: found, bootEpoch };
    },

    async changes(request: LensChangesRequest, signal?: AbortSignal): Promise<LensChangesPage> {
      const filterEvents = () =>
        events
          .filter(
            (e) =>
              e.seq > request.afterSeq &&
              (request.subject === undefined || e.subject === request.subject),
          )
          .slice(0, request.limit ?? 100);

      let matched = filterEvents();
      if (matched.length === 0 && (request.waitMs ?? 0) > 0) {
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new LensStoreError("unavailable", "Aborted"));
            return;
          }
          const done = () => {
            waiters.delete(done);
            signal?.removeEventListener("abort", onAbort);
            resolve();
          };
          const onAbort = () => {
            waiters.delete(done);
            reject(new LensStoreError("unavailable", "Aborted"));
          };
          waiters.add(done);
          signal?.addEventListener("abort", onAbort, { once: true });
        });
        matched = filterEvents();
      }

      const last = matched.length > 0 ? matched[matched.length - 1] : undefined;
      return {
        gap: false,
        reason: null,
        events: matched,
        nextSeq: last ? last.seq : request.afterSeq,
        latestSeq: seq,
        currentRevision: request.subject ? (revisions.get(request.subject) ?? 0) : 0,
        bootEpoch,
      };
    },
  };

  return {
    transport,
    setFailNextBatchAfterCommit(error: LensStoreError) {
      failAfterCommit = error;
    },
    currentRevision(subject = CORE_SETTINGS_SUBJECT) {
      return revisions.get(subject) ?? 0;
    },
  };
}

describe("CoreSettingsService — global settings", () => {
  it("returns typed defaults before any writes and supports get/set/patch/reset", async () => {
    const { transport } = createInMemoryBridgeTransport();
    let clock = 1000;
    const service = createCoreSettingsService({ transport, now: () => (clock += 10) });

    const initial = await service.getGlobalSettings();
    expect(initial.version).toBe(0);
    expect(initial.settings.themeMode).toBe(DEFAULT_THEME_SETTINGS.themeMode);
    expect(initial.settings.accent).toBe(DEFAULT_THEME_SETTINGS.accent);
    expect(initial.settings.uiFontSize).toBe(DEFAULT_PREFERENCES.uiFontSize);
    expect(initial.settings.custom).toEqual({});

    const single = await service.getSetting("density");
    expect(single.value).toBe("comfortable");

    // Set a single setting
    const setRes = await service.setSetting("themeMode", "light");
    expect(setRes.version).toBe(1);
    expect(setRes.replayed).toBe(false);
    expect(setRes.settings.themeMode).toBe("light");

    // Patch multiple settings including custom keys
    const patchRes = await service.patchGlobalSettings({
      accent: "#e11d48",
      uiFontSize: 15,
      compactTabs: true,
      custom: { "editor.tabSize": 2, "workspace.hint": "shown" },
    });
    expect(patchRes.version).toBe(2);
    expect(patchRes.settings.accent).toBe("#e11d48");
    expect(patchRes.settings.uiFontSize).toBe(15);
    expect(patchRes.settings.compactTabs).toBe(true);
    expect(patchRes.settings.custom).toEqual({ "editor.tabSize": 2, "workspace.hint": "shown" });

    // Remove one custom key via patch undefined
    const customPatch = await service.patchGlobalSettings({
      custom: { "workspace.hint": undefined },
    });
    expect(customPatch.settings.custom).toEqual({ "editor.tabSize": 2 });

    // Reset specific keys
    const partialReset = await service.resetGlobalSettings(["accent", "uiFontSize"]);
    expect(partialReset.settings.accent).toBe(DEFAULT_THEME_SETTINGS.accent);
    expect(partialReset.settings.uiFontSize).toBe(DEFAULT_PREFERENCES.uiFontSize);
    expect(partialReset.settings.themeMode).toBe("light");
    expect(partialReset.settings.compactTabs).toBe(true);

    // Full reset
    const fullReset = await service.resetGlobalSettings();
    expect(fullReset.settings.themeMode).toBe(DEFAULT_THEME_SETTINGS.themeMode);
    expect(fullReset.settings.compactTabs).toBe(DEFAULT_PREFERENCES.compactTabs);
    expect(fullReset.settings.custom).toEqual({});
  });

  it("rejects invalid setting values and unknown keys", async () => {
    const { transport } = createInMemoryBridgeTransport();
    const service = createCoreSettingsService({ transport });

    await expect(service.setSetting("contrast", 150)).rejects.toMatchObject({
      name: "SettingsError",
      kind: "invalid_input",
    });
    await expect(
      service.setSetting("themeMode", "neon" as unknown as "dark"),
    ).rejects.toMatchObject({
      kind: "invalid_input",
    });
    await expect(
      service.patchGlobalSettings({ bogus: true } as unknown as Record<string, never>),
    ).rejects.toMatchObject({
      kind: "invalid_input",
    });
  });
});

describe("CoreSettingsService — profiles & active profile switching", () => {
  it("supports create, rename, update settings/theme, switch active profile, effective settings, and delete non-active", async () => {
    const { transport } = createInMemoryBridgeTransport();
    let clock = 5000;
    const service = createCoreSettingsService({ transport, now: () => (clock += 50) });

    // Initial default profile is synthesized
    const initialList = await service.listProfiles();
    expect(initialList.activeProfileId).toBe(DEFAULT_PROFILE_ID);
    expect(initialList.profiles).toHaveLength(1);
    expect(initialList.profiles[0].id).toBe(DEFAULT_PROFILE_ID);

    // Create a new profile with theme and preference overrides
    const created = await service.createProfile({
      name: "Focus Work",
      description: "Minimal distractions",
      theme: { themeMode: "light", density: "compact", accent: "#059669" },
      preferences: { openingAnimation: false, codeFontSize: 14 },
      custom: { "focus.bell": false },
    });
    expect(created.profile.id).toBe("focus-work");
    expect(created.profile.name).toBe("Focus Work");
    expect(created.profile.theme.density).toBe("compact");

    // Duplicate name rejected
    await expect(service.createProfile({ name: "focus work" })).rejects.toMatchObject({
      kind: "duplicate_name",
    });

    // Rename profile
    const renamed = await service.renameProfile("focus-work", "Deep Focus");
    expect(renamed.profile.name).toBe("Deep Focus");

    // Update profile settings and theme
    const updated = await service.updateProfileSettings("focus-work", {
      theme: { contrast: 85 },
      preferences: { chatDetail: "detailed" },
      custom: { "focus.bell": true, "focus.timer": 25 },
    });
    expect(updated.profile.theme).toEqual({
      themeMode: "light",
      density: "compact",
      accent: "#059669",
      contrast: 85,
    });
    expect(updated.profile.preferences).toEqual({
      openingAnimation: false,
      codeFontSize: 14,
      chatDetail: "detailed",
    });
    expect(updated.profile.custom).toEqual({ "focus.bell": true, "focus.timer": 25 });

    // Switch active profile
    const switched = await service.switchActiveProfile("focus-work");
    expect(switched.previousProfileId).toBe(DEFAULT_PROFILE_ID);
    expect(switched.activeProfileId).toBe("focus-work");

    // Effective settings merge global + active profile overrides
    await service.setSetting("translucentSidebar", false);
    const effective = await service.getEffectiveSettings();
    expect(effective.profileId).toBe("focus-work");
    expect(effective.settings.translucentSidebar).toBe(false); // from global
    expect(effective.settings.themeMode).toBe("light"); // from profile override
    expect(effective.settings.density).toBe("compact"); // from profile override
    expect(effective.settings.contrast).toBe(85); // from profile override
    expect(effective.settings.custom).toEqual({ "focus.bell": true, "focus.timer": 25 });

    // Refuses to delete active profile
    await expect(service.deleteProfile("focus-work")).rejects.toMatchObject({
      kind: "active_profile_delete",
    });

    // Deleting non-active profile succeeds
    const deleted = await service.deleteProfile(DEFAULT_PROFILE_ID);
    expect(deleted.deletedProfileId).toBe(DEFAULT_PROFILE_ID);

    const finalList = await service.listProfiles();
    expect(finalList.profiles.map((p) => p.id)).toEqual(["focus-work"]);
    expect(finalList.activeProfileId).toBe("focus-work");

    // Reset profile overrides
    const resetProfile = await service.resetProfileSettings("focus-work");
    expect(resetProfile.profile.theme).toEqual({});
    expect(resetProfile.profile.preferences).toEqual({});
    expect(resetProfile.profile.custom).toEqual({});
  });
});

describe("CoreSettingsService — optimistic version checks & idempotency", () => {
  it("rejects stale expectedVersion with stale_revision without mutating state", async () => {
    const { transport } = createInMemoryBridgeTransport();
    const service = createCoreSettingsService({ transport });

    const first = await service.setSetting("themeMode", "light", { expectedVersion: 0 });
    expect(first.version).toBe(1);

    await expect(
      service.setSetting("themeMode", "system", { expectedVersion: 0 }),
    ).rejects.toSatisfy((err: unknown) => err instanceof SettingsError && err.kind === "stale_revision");

    const current = await service.getSetting("themeMode");
    expect(current.value).toBe("light");
    expect(current.version).toBe(1);
  });

  it("handles idempotent writes on replay and recovers via receipt after lost response", async () => {
    const bridge = createInMemoryBridgeTransport();
    const service = createCoreSettingsService({ transport: bridge.transport });

    const first = await service.createProfile(
      { name: "Presentation", theme: { themeMode: "light" } },
      { expectedVersion: 0, idempotencyKey: "idem-create-pres-1" },
    );
    expect(first.replayed).toBe(false);
    expect(first.version).toBe(1);

    // Replaying the exact same idempotencyKey (even with the original expectedVersion) succeeds idempotently
    const replay = await service.createProfile(
      { name: "Presentation", theme: { themeMode: "light" } },
      { expectedVersion: 0, idempotencyKey: "idem-create-pres-1" },
    );
    expect(replay.replayed).toBe(true);
    expect(replay.profile.id).toBe("presentation");
    expect(bridge.currentRevision()).toBe(1);

    // Simulate a lost transport response AFTER commit on the bridge
    bridge.setFailNextBatchAfterCommit(new LensStoreError("unavailable", "Connection dropped after commit"));
    const recovered = await service.setSetting("accent", "#9333ea", {
      expectedVersion: 1,
      idempotencyKey: "idem-accent-1",
    });
    expect(recovered.replayed).toBe(true);
    expect(recovered.settings.accent).toBe("#9333ea");
    expect(recovered.version).toBe(2);
  });
});

describe("CoreSettingsService — event-driven updates (no polling)", () => {
  it("emits events immediately to all subscribers and isolates listener errors", async () => {
    const { transport } = createInMemoryBridgeTransport();
    const service = createCoreSettingsService({ transport });

    const receivedA: CoreSettingsEvent[] = [];
    const receivedB: CoreSettingsEvent[] = [];
    const profileScoped: CoreSettingsEvent[] = [];
    const errors: unknown[] = [];

    const serviceWithErrorHook = createCoreSettingsService({
      transport,
      onListenerError: (err) => errors.push(err),
    });

    const unsubBad = serviceWithErrorHook.subscribe(() => {
      throw new Error("boom");
    });
    const unsubA = serviceWithErrorHook.subscribe((e) => receivedA.push(e));
    const unsubB = serviceWithErrorHook.subscribe((e) => receivedB.push(e));
    const unsubProfile = serviceWithErrorHook.subscribeProfile("dev", (e) => profileScoped.push(e));

    await serviceWithErrorHook.setSetting("compactTabs", true);
    await serviceWithErrorHook.createProfile({ id: "dev", name: "Dev" });
    await serviceWithErrorHook.switchActiveProfile("dev");

    expect(receivedA.map((e) => e.type)).toEqual([
      "settings.updated",
      "profile.created",
      "profile.switched",
    ]);
    expect(receivedB).toHaveLength(3);
    expect(profileScoped.map((e) => e.type)).toEqual(["profile.created", "profile.switched"]);
    expect(errors).toHaveLength(3);

    unsubBad();
    unsubA();
    unsubB();
    unsubProfile();

    await serviceWithErrorHook.setSetting("compactTabs", false);
    expect(receivedA).toHaveLength(3);
    void service;
  });

  it("receives external changes from another window immediately via bridge changes stream", async () => {
    const { transport } = createInMemoryBridgeTransport();
    const windowA = createCoreSettingsService({ transport });
    const windowB = createCoreSettingsService({ transport });

    const syncedOnB: CoreSettingsEvent[] = [];
    const gotSync = new Promise<CoreSettingsEvent>((resolve) => {
      windowB.subscribe((event) => {
        syncedOnB.push(event);
        if (event.type === "store.synced") resolve(event);
      });
    });

    windowB.start();
    // Allow watchChanges to register its waiter on the transport
    await Promise.resolve();

    await windowA.setSetting("accent", "#f59e0b");

    const event = await gotSync;
    expect(event.type).toBe("store.synced");
    if (event.type === "store.synced") {
      expect(event.version).toBe(1);
      expect(event.operation).toBe("settings.set:accent");
    }

    const latestOnB = await windowB.getSetting("accent");
    expect(latestOnB.value).toBe("#f59e0b");

    await windowB.stop();
  });
});
