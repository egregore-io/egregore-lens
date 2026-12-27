// Bridge-backed persistence for core settings and profiles.
// Uses LensStoreTransport (read, batch, receipt, changes) exclusively; never opens lens.db directly.

import {
  LensStoreError,
  validReceipt,
  type LensChangeEvent,
  type LensFilter,
  type LensRow,
  type LensStoreTransport,
  type LensWriteOp,
} from "@/threads/storage/transport";
import {
  CORE_SETTINGS_SUBJECT,
  DEFAULT_PROFILE_ID,
  DEFAULT_PROFILE_NAME,
  defaultGlobalSettings,
  SettingsError,
  validateCustomRecord,
  validateGlobalSettingValue,
  validatePreferencesPatch,
  validateThemePatch,
  type CorePreferences,
  type CoreProfile,
  type CoreThemeSettings,
  type GlobalSettingKey,
  type GlobalSettings,
  type SettingPrimitive,
  type SettingsSnapshot,
} from "./schema";

export const GLOBAL_SCOPE = "global";

export interface WriteOptions {
  expectedVersion?: number;
  idempotencyKey?: string;
}

export interface CommitResult {
  revision: number;
  seq: number;
  committedAtMs: number;
  mutationId: string;
  replayed: boolean;
}

export interface CoreSettingsStoreOptions {
  transport: LensStoreTransport;
  subject?: string;
  now?: () => number;
  newId?: () => string;
}

export interface LoadedState {
  snapshot: SettingsSnapshot;
  seq: number;
  bootEpoch: string;
  persistedProfileIds: Set<string>;
  hasPersistedActiveState: boolean;
}

function generateId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const eq = (col: string, value: unknown): LensFilter => ({ col, op: "eq", value });

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Corrupted JSON falls back to empty object so defaults apply safely.
  }
  return {};
}

function parseJsonValue(raw: unknown): unknown {
  if (typeof raw !== "string") return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function defaultProfile(nowMs: number): CoreProfile {
  return {
    id: DEFAULT_PROFILE_ID,
    name: DEFAULT_PROFILE_NAME,
    description: "",
    theme: {},
    preferences: {},
    custom: {},
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  };
}

function decodeGlobalSettings(rows: LensRow[]): GlobalSettings {
  const settings = defaultGlobalSettings();
  for (const row of rows) {
    if (row.scope !== GLOBAL_SCOPE || typeof row.key !== "string") continue;
    const key = row.key as GlobalSettingKey;
    const parsed = parseJsonValue(row.value_json);
    if (parsed === undefined) continue;
    try {
      const validated = validateGlobalSettingValue(key, parsed);
      (settings as unknown as Record<string, unknown>)[key] = validated;
    } catch {
      // Ignore unknown or outdated keys gracefully so forward/backward schema evolution is safe.
    }
  }
  return settings;
}

function decodeProfileRow(row: LensRow, fallbackNowMs: number): CoreProfile | null {
  if (typeof row.id !== "string" || !row.id || typeof row.name !== "string" || !row.name) {
    return null;
  }
  let theme: Partial<CoreThemeSettings> = {};
  let preferences: Partial<CorePreferences> = {};
  let custom: Record<string, SettingPrimitive> = {};
  try {
    theme = validateThemePatch(parseJsonObject(row.theme_json) as Partial<CoreThemeSettings>);
  } catch {
    theme = {};
  }
  try {
    preferences = validatePreferencesPatch(parseJsonObject(row.preferences_json) as Partial<CorePreferences>);
  } catch {
    preferences = {};
  }
  try {
    custom = validateCustomRecord(
      parseJsonObject(row.custom_json) as Record<string, SettingPrimitive>,
      false,
    ) as Record<string, SettingPrimitive>;
  } catch {
    custom = {};
  }
  const createdAtMs = typeof row.created_at_ms === "number" && Number.isFinite(row.created_at_ms)
    ? row.created_at_ms
    : fallbackNowMs;
  const updatedAtMs = typeof row.updated_at_ms === "number" && Number.isFinite(row.updated_at_ms)
    ? row.updated_at_ms
    : createdAtMs;
  return {
    id: row.id,
    name: row.name,
    description: typeof row.description === "string" ? row.description : "",
    theme,
    preferences,
    custom,
    createdAtMs,
    updatedAtMs,
  };
}

export class CoreSettingsStore {
  private readonly transport: LensStoreTransport;
  readonly subject: string;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly ownMutationIds = new Set<string>();
  private lastKnownSeq = 0;
  private lastKnownBootEpoch: string | undefined;

  constructor(options: CoreSettingsStoreOptions) {
    this.transport = options.transport;
    this.subject = options.subject ?? CORE_SETTINGS_SUBJECT;
    this.now = options.now ?? (() => Date.now());
    this.newId = options.newId ?? generateId;
  }

  /** Reads a consistent point-in-time snapshot across all core settings tables. */
  async load(): Promise<LoadedState> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const [settingsPage, profilesPage, statePage] = await Promise.all([
        this.transport.read({
          subject: this.subject,
          table: "core_settings",
          filter: [eq("scope", GLOBAL_SCOPE)],
          limit: 500,
        }),
        this.transport.read({
          subject: this.subject,
          table: "core_profiles",
          orderBy: [{ col: "created_at_ms", dir: "asc" }],
          limit: 500,
        }),
        this.transport.read({
          subject: this.subject,
          table: "core_profile_state",
          filter: [eq("singleton", 1)],
          limit: 1,
        }),
      ]);

      const consistent =
        settingsPage.revision === profilesPage.revision &&
        profilesPage.revision === statePage.revision &&
        settingsPage.bootEpoch === profilesPage.bootEpoch &&
        profilesPage.bootEpoch === statePage.bootEpoch;

      if (!consistent) {
        if (attempt === 2) {
          throw new SettingsError("conflict", "Settings changed concurrently during read; please retry");
        }
        continue;
      }

      const nowMs = this.now();
      const global = decodeGlobalSettings(settingsPage.rows);
      const persistedProfileIds = new Set<string>();
      const profiles: CoreProfile[] = [];
      for (const row of profilesPage.rows) {
        const decoded = decodeProfileRow(row, nowMs);
        if (decoded) {
          profiles.push(decoded);
          persistedProfileIds.add(decoded.id);
        }
      }

      if (profiles.length === 0) {
        profiles.push(defaultProfile(nowMs));
      }

      const stateRow = statePage.rows[0];
      const hasPersistedActiveState = Boolean(stateRow && typeof stateRow.active_profile_id === "string");
      let activeProfileId = hasPersistedActiveState
        ? (stateRow.active_profile_id as string)
        : profiles[0].id;
      if (!profiles.some((p) => p.id === activeProfileId)) {
        activeProfileId = profiles[0].id;
      }

      this.lastKnownSeq = Math.max(this.lastKnownSeq, settingsPage.seq, profilesPage.seq, statePage.seq);
      this.lastKnownBootEpoch = settingsPage.bootEpoch;

      return {
        snapshot: {
          version: settingsPage.revision,
          global,
          activeProfileId,
          profiles,
        },
        seq: Math.max(settingsPage.seq, profilesPage.seq, statePage.seq),
        bootEpoch: settingsPage.bootEpoch,
        persistedProfileIds,
        hasPersistedActiveState,
      };
    }

    throw new SettingsError("conflict", "Failed to read consistent settings snapshot");
  }

  /** Checks whether an idempotency key already committed on this subject. */
  async findReceipt(mutationId: string): Promise<CommitResult | null> {
    const answer = await this.transport.receipt(mutationId);
    if (!answer.found || !validReceipt(answer.receipt)) return null;
    const receipt = answer.receipt;
    if (receipt.subject !== this.subject || receipt.mutationId !== mutationId) {
      return null;
    }
    return {
      revision: receipt.revision,
      seq: receipt.seq,
      committedAtMs: receipt.committedAtMs,
      mutationId: receipt.mutationId,
      replayed: true,
    };
  }

  /**
   * Commits a batch with optimistic revision checking and idempotency key support.
   * Recovers cleanly from duplicate_mutation_id or ambiguous transport errors via receipt().
   */
  async commit(params: {
    expectedRevision: number;
    callerExpectedVersion?: number;
    idempotencyKey?: string;
    operation: string;
    operations: LensWriteOp[];
  }): Promise<CommitResult> {
    const { expectedRevision, callerExpectedVersion, operation, operations } = params;
    const hasExplicitKey = typeof params.idempotencyKey === "string" && params.idempotencyKey.length > 0;
    const mutationId = hasExplicitKey ? params.idempotencyKey! : `settings.${this.newId()}`;

    // If the caller supplied an explicit idempotency key, check for a prior commit
    // before rejecting on expectedVersion mismatch (a retry may carry the original version).
    if (hasExplicitKey) {
      const prior = await this.findReceipt(mutationId).catch(() => null);
      if (prior) {
        return prior;
      }
    }

    if (callerExpectedVersion !== undefined && callerExpectedVersion !== expectedRevision) {
      throw new SettingsError(
        "stale_revision",
        `Version conflict: expected ${callerExpectedVersion}, actual ${expectedRevision}`,
        { expectedVersion: callerExpectedVersion, actualVersion: expectedRevision },
      );
    }

    this.rememberOwnMutation(mutationId);

    try {
      const result = await this.transport.batch({
        subject: this.subject,
        mutationId,
        expectedRevision,
        visibility: "shared",
        operation,
        operations,
      });
      this.lastKnownSeq = Math.max(this.lastKnownSeq, result.seq);
      this.lastKnownBootEpoch = result.bootEpoch;
      return {
        revision: result.revision,
        seq: result.seq,
        committedAtMs: result.committedAtMs,
        mutationId: result.mutationId,
        replayed: false,
      };
    } catch (error) {
      if (error instanceof LensStoreError) {
        if (error.kind === "duplicate_mutation_id") {
          const receipt = error.data.receipt;
          if (validReceipt(receipt) && receipt.subject === this.subject && receipt.mutationId === mutationId) {
            return {
              revision: receipt.revision,
              seq: receipt.seq,
              committedAtMs: receipt.committedAtMs,
              mutationId: receipt.mutationId,
              replayed: true,
            };
          }
          const fetched = await this.findReceipt(mutationId).catch(() => null);
          if (fetched) return fetched;
        }

        if (error.kind === "stale_revision" || error.kind === "conflict") {
          throw new SettingsError("stale_revision", error.message, error.data);
        }

        if (["internal_error", "invalid_response", "timeout", "unavailable"].includes(error.kind)) {
          const recovered = await this.findReceipt(mutationId).catch(() => null);
          if (recovered) return recovered;
          throw new SettingsError("unavailable", error.message, error.data);
        }
      }
      throw error;
    }
  }

  /**
   * Event-driven bridge change listener. Blocks on transport.changes() until
   * a commit arrives or the AbortSignal fires — never uses interval polling.
   */
  async watchChanges(
    signal: AbortSignal,
    onExternalEvent: (event: LensChangeEvent) => void,
    onGap?: (latestSeq: number, revision: number) => void,
  ): Promise<void> {
    let afterSeq = this.lastKnownSeq;
    let bootEpoch = this.lastKnownBootEpoch;

    while (!signal.aborted) {
      let page;
      try {
        page = await this.transport.changes(
          {
            subject: this.subject,
            afterSeq,
            waitMs: 25_000,
            limit: 100,
            ...(bootEpoch ? { expectedBootEpoch: bootEpoch } : {}),
          },
          signal,
        );
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof LensStoreError && error.kind === "unavailable") {
          return;
        }
        throw error;
      }

      if (signal.aborted) return;

      const epochChanged = bootEpoch !== undefined && page.bootEpoch !== bootEpoch;
      bootEpoch = page.bootEpoch;
      this.lastKnownBootEpoch = bootEpoch;

      if (page.gap || epochChanged) {
        afterSeq = page.latestSeq;
        this.lastKnownSeq = Math.max(this.lastKnownSeq, page.latestSeq);
        onGap?.(page.latestSeq, page.currentRevision);
        continue;
      }

      if (page.nextSeq > afterSeq) {
        afterSeq = page.nextSeq;
      }
      this.lastKnownSeq = Math.max(this.lastKnownSeq, page.latestSeq);

      for (const event of page.events) {
        if (this.ownMutationIds.has(event.mutationId)) {
          continue;
        }
        onExternalEvent(event);
      }
    }
  }

  private rememberOwnMutation(mutationId: string): void {
    this.ownMutationIds.add(mutationId);
    if (this.ownMutationIds.size > 500) {
      const oldest = this.ownMutationIds.values().next().value;
      if (oldest !== undefined) this.ownMutationIds.delete(oldest);
    }
  }
}

export function upsertGlobalKeyOp(key: GlobalSettingKey, value: unknown, updatedAtMs: number): LensWriteOp {
  return {
    table: "core_settings",
    op: "upsert",
    conflictColumns: ["scope", "key"],
    row: {
      scope: GLOBAL_SCOPE,
      key,
      value_json: JSON.stringify(value),
      updated_at_ms: updatedAtMs,
    },
  };
}

export function deleteGlobalKeyOp(key: GlobalSettingKey): LensWriteOp {
  return {
    table: "core_settings",
    op: "delete",
    filter: [eq("scope", GLOBAL_SCOPE), eq("key", key)],
  };
}

export function upsertProfileOp(profile: CoreProfile): LensWriteOp {
  return {
    table: "core_profiles",
    op: "upsert",
    conflictColumns: ["id"],
    row: {
      id: profile.id,
      name: profile.name,
      description: profile.description,
      theme_json: JSON.stringify(profile.theme),
      preferences_json: JSON.stringify(profile.preferences),
      custom_json: JSON.stringify(profile.custom),
      created_at_ms: profile.createdAtMs,
      updated_at_ms: profile.updatedAtMs,
    },
  };
}

export function deleteProfileOp(profileId: string): LensWriteOp {
  return {
    table: "core_profiles",
    op: "delete",
    filter: [eq("id", profileId)],
    expectChanges: { min: 1, max: 1 },
  };
}

export function upsertActiveProfileOp(profileId: string, updatedAtMs: number): LensWriteOp {
  return {
    table: "core_profile_state",
    op: "upsert",
    conflictColumns: ["singleton"],
    row: {
      singleton: 1,
      active_profile_id: profileId,
      updated_at_ms: updatedAtMs,
    },
  };
}
