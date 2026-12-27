// High-level core settings and profiles service.
// Coordinates typed validation, optimistic concurrency, idempotency, and event-driven notifications.

import type { LensStoreTransport, LensWriteOp } from "@/threads/storage/transport";
import {
  createCoreSettingsEventBus,
  type CoreSettingsEvent,
  type CoreSettingsEventBus,
  type CoreSettingsListener,
} from "./events";
import {
  ALL_GLOBAL_SETTING_KEYS,
  CORE_SETTINGS_SUBJECT,
  DEFAULT_PROFILE_ID,
  defaultGlobalSettings,
  mergeEffectiveSettings,
  SettingsError,
  validateCustomRecord,
  validateGlobalPatch,
  validateGlobalSettingValue,
  validatePreferencesPatch,
  validateProfileDescription,
  validateProfileId,
  validateProfileName,
  validateThemePatch,
  type CoreProfile,
  type EffectiveSettings,
  type GlobalSettingKey,
  type GlobalSettings,
  type GlobalSettingsPatch,
  type ProfileCreateInput,
  type ProfileSettingsPatch,
  type SettingsSnapshot,
} from "./schema";
import {
  CoreSettingsStore,
  deleteGlobalKeyOp,
  deleteProfileOp,
  upsertActiveProfileOp,
  upsertGlobalKeyOp,
  upsertProfileOp,
  type LoadedState,
  type WriteOptions,
} from "./store";

export interface CoreSettingsServiceOptions {
  transport: LensStoreTransport;
  subject?: string;
  now?: () => number;
  newId?: () => string;
  onListenerError?: (error: unknown, event: CoreSettingsEvent) => void;
}

export interface GlobalSettingsResult {
  version: number;
  settings: GlobalSettings;
}

export interface ProfileListResult {
  version: number;
  activeProfileId: string;
  profiles: CoreProfile[];
}

export interface ProfileMutationResult {
  version: number;
  profile: CoreProfile;
  replayed: boolean;
}

export interface ProfileSwitchResult {
  version: number;
  previousProfileId: string;
  activeProfileId: string;
  profile: CoreProfile;
  replayed: boolean;
}

export interface ProfileDeleteResult {
  version: number;
  deletedProfileId: string;
  replayed: boolean;
}

export interface SettingsMutationResult {
  version: number;
  settings: GlobalSettings;
  replayed: boolean;
}

function generateId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function slugifyProfileId(name: string, fallback: () => string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (base && /^[a-z0-9]/.test(base)) {
    return base;
  }
  return `profile-${fallback().slice(0, 8).toLowerCase()}`;
}

function cloneProfile(profile: CoreProfile): CoreProfile {
  return {
    ...profile,
    theme: { ...profile.theme },
    preferences: { ...profile.preferences },
    custom: { ...profile.custom },
  };
}

function cloneGlobal(global: GlobalSettings): GlobalSettings {
  return {
    ...global,
    custom: { ...global.custom },
  };
}

export class CoreSettingsService {
  private readonly store: CoreSettingsStore;
  private readonly bus: CoreSettingsEventBus;
  private readonly now: () => number;
  private readonly newId: () => string;
  private watchController: AbortController | null = null;
  private watchPromise: Promise<void> | null = null;

  constructor(options: CoreSettingsServiceOptions) {
    this.now = options.now ?? (() => Date.now());
    this.newId = options.newId ?? generateId;
    this.store = new CoreSettingsStore({
      transport: options.transport,
      subject: options.subject ?? CORE_SETTINGS_SUBJECT,
      now: this.now,
      newId: this.newId,
    });
    this.bus = createCoreSettingsEventBus(options.onListenerError);
  }

  /** Starts the event-driven bridge change listener (no polling). */
  start(): void {
    if (this.watchController) return;
    const controller = new AbortController();
    this.watchController = controller;
    this.watchPromise = this.store
      .watchChanges(
        controller.signal,
        (event) => {
          this.bus.emit({
            type: "store.synced",
            version: event.revision,
            seq: event.seq,
            operation: event.operation,
            emittedAtMs: this.now(),
          });
        },
        (latestSeq, revision) => {
          this.bus.emit({
            type: "store.synced",
            version: revision,
            seq: latestSeq,
            operation: "resync",
            emittedAtMs: this.now(),
          });
        },
      )
      .catch(() => {
        // Watch loop ends cleanly when transport disconnects or stops.
      });
  }

  /** Stops the bridge change listener. */
  async stop(): Promise<void> {
    const controller = this.watchController;
    const pending = this.watchPromise;
    this.watchController = null;
    this.watchPromise = null;
    controller?.abort();
    await pending;
  }

  subscribe(listener: CoreSettingsListener): () => void {
    return this.bus.subscribe(listener);
  }

  subscribeProfile(profileId: string, listener: CoreSettingsListener): () => void {
    return this.bus.subscribeProfile(profileId, listener);
  }

  async getSnapshot(): Promise<SettingsSnapshot> {
    const { snapshot } = await this.store.load();
    return {
      version: snapshot.version,
      activeProfileId: snapshot.activeProfileId,
      global: cloneGlobal(snapshot.global),
      profiles: snapshot.profiles.map(cloneProfile),
    };
  }

  // ---- Global Settings ----

  async getGlobalSettings(): Promise<GlobalSettingsResult> {
    const { snapshot } = await this.store.load();
    return {
      version: snapshot.version,
      settings: cloneGlobal(snapshot.global),
    };
  }

  async getSetting<K extends GlobalSettingKey>(key: K): Promise<{ version: number; value: GlobalSettings[K] }> {
    if (!ALL_GLOBAL_SETTING_KEYS.includes(key)) {
      throw new SettingsError("invalid_input", `Unknown global setting '${String(key)}'`);
    }
    const { snapshot } = await this.store.load();
    const value = key === "custom" ? { ...snapshot.global.custom } : snapshot.global[key];
    return {
      version: snapshot.version,
      value: value as GlobalSettings[K],
    };
  }

  async setSetting<K extends GlobalSettingKey>(
    key: K,
    value: GlobalSettings[K],
    options: WriteOptions = {},
  ): Promise<SettingsMutationResult> {
    const validated = validateGlobalSettingValue(key, value);
    const loaded = await this.store.load();
    const nowMs = this.now();
    const nextGlobal = cloneGlobal(loaded.snapshot.global);
    (nextGlobal as unknown as Record<string, unknown>)[key] =
      key === "custom" ? { ...(validated as GlobalSettings["custom"]) } : validated;

    const commit = await this.store.commit({
      expectedRevision: loaded.snapshot.version,
      callerExpectedVersion: options.expectedVersion,
      idempotencyKey: options.idempotencyKey,
      operation: `settings.set:${String(key)}`,
      operations: [upsertGlobalKeyOp(key, validated, nowMs)],
    });

    if (commit.replayed) {
      const current = await this.store.load();
      return { version: current.snapshot.version, settings: cloneGlobal(current.snapshot.global), replayed: true };
    }

    this.bus.emit({
      type: "settings.updated",
      version: commit.revision,
      keys: [key],
      global: cloneGlobal(nextGlobal),
      emittedAtMs: nowMs,
    });

    return { version: commit.revision, settings: cloneGlobal(nextGlobal), replayed: false };
  }

  async patchGlobalSettings(
    patch: GlobalSettingsPatch,
    options: WriteOptions = {},
  ): Promise<SettingsMutationResult> {
    const validated = validateGlobalPatch(patch);
    const keys = Object.keys(validated) as GlobalSettingKey[];
    const loaded = await this.store.load();

    if (keys.length === 0) {
      if (options.expectedVersion !== undefined && options.expectedVersion !== loaded.snapshot.version) {
        throw new SettingsError(
          "stale_revision",
          `Version conflict: expected ${options.expectedVersion}, actual ${loaded.snapshot.version}`,
        );
      }
      return { version: loaded.snapshot.version, settings: cloneGlobal(loaded.snapshot.global), replayed: false };
    }

    const nowMs = this.now();
    const nextGlobal = cloneGlobal(loaded.snapshot.global);
    const operations: LensWriteOp[] = [];

    for (const key of keys) {
      if (key === "custom") {
        const mergedCustom = { ...nextGlobal.custom };
        for (const [ck, cv] of Object.entries(validated.custom ?? {})) {
          if (cv === undefined) {
            delete mergedCustom[ck];
          } else {
            mergedCustom[ck] = cv;
          }
        }
        nextGlobal.custom = mergedCustom;
        operations.push(upsertGlobalKeyOp("custom", mergedCustom, nowMs));
      } else {
        const val = (validated as unknown as Record<string, unknown>)[key];
        (nextGlobal as unknown as Record<string, unknown>)[key] = val;
        operations.push(upsertGlobalKeyOp(key, val, nowMs));
      }
    }

    const commit = await this.store.commit({
      expectedRevision: loaded.snapshot.version,
      callerExpectedVersion: options.expectedVersion,
      idempotencyKey: options.idempotencyKey,
      operation: "settings.patch",
      operations,
    });

    if (commit.replayed) {
      const current = await this.store.load();
      return { version: current.snapshot.version, settings: cloneGlobal(current.snapshot.global), replayed: true };
    }

    this.bus.emit({
      type: "settings.updated",
      version: commit.revision,
      keys,
      global: cloneGlobal(nextGlobal),
      emittedAtMs: nowMs,
    });

    return { version: commit.revision, settings: cloneGlobal(nextGlobal), replayed: false };
  }

  async resetGlobalSettings(
    keys?: readonly GlobalSettingKey[],
    options: WriteOptions = {},
  ): Promise<SettingsMutationResult> {
    const targetKeys: GlobalSettingKey[] = keys ? [...keys] : [...ALL_GLOBAL_SETTING_KEYS];
    for (const key of targetKeys) {
      if (!ALL_GLOBAL_SETTING_KEYS.includes(key)) {
        throw new SettingsError("invalid_input", `Unknown global setting '${String(key)}'`);
      }
    }

    const loaded = await this.store.load();
    if (targetKeys.length === 0) {
      return { version: loaded.snapshot.version, settings: cloneGlobal(loaded.snapshot.global), replayed: false };
    }

    const defaults = defaultGlobalSettings();
    const nextGlobal = cloneGlobal(loaded.snapshot.global);
    const operations: LensWriteOp[] = [];

    for (const key of targetKeys) {
      (nextGlobal as unknown as Record<string, unknown>)[key] = key === "custom" ? {} : defaults[key];
      operations.push(deleteGlobalKeyOp(key));
    }

    const nowMs = this.now();
    const commit = await this.store.commit({
      expectedRevision: loaded.snapshot.version,
      callerExpectedVersion: options.expectedVersion,
      idempotencyKey: options.idempotencyKey,
      operation: "settings.reset",
      operations,
    });

    if (commit.replayed) {
      const current = await this.store.load();
      return { version: current.snapshot.version, settings: cloneGlobal(current.snapshot.global), replayed: true };
    }

    this.bus.emit({
      type: "settings.reset",
      version: commit.revision,
      keys: targetKeys,
      global: cloneGlobal(nextGlobal),
      emittedAtMs: nowMs,
    });

    return { version: commit.revision, settings: cloneGlobal(nextGlobal), replayed: false };
  }

  // ---- Profiles ----

  async listProfiles(): Promise<ProfileListResult> {
    const { snapshot } = await this.store.load();
    return {
      version: snapshot.version,
      activeProfileId: snapshot.activeProfileId,
      profiles: snapshot.profiles.map(cloneProfile),
    };
  }

  async getProfile(profileId: string): Promise<{ version: number; profile: CoreProfile | null }> {
    const { snapshot } = await this.store.load();
    const found = snapshot.profiles.find((p) => p.id === profileId) ?? null;
    return {
      version: snapshot.version,
      profile: found ? cloneProfile(found) : null,
    };
  }

  async getActiveProfile(): Promise<{ version: number; profile: CoreProfile }> {
    const { snapshot } = await this.store.load();
    const active =
      snapshot.profiles.find((p) => p.id === snapshot.activeProfileId) ?? snapshot.profiles[0];
    return {
      version: snapshot.version,
      profile: cloneProfile(active),
    };
  }

  async getEffectiveSettings(profileId?: string): Promise<EffectiveSettings> {
    const { snapshot } = await this.store.load();
    const targetId = profileId ?? snapshot.activeProfileId;
    const profile = snapshot.profiles.find((p) => p.id === targetId);
    if (!profile) {
      throw new SettingsError("not_found", `Profile '${targetId}' not found`);
    }
    return {
      version: snapshot.version,
      profileId: profile.id,
      profileName: profile.name,
      settings: mergeEffectiveSettings(snapshot.global, profile),
    };
  }

  async createProfile(
    input: ProfileCreateInput,
    options: WriteOptions = {},
  ): Promise<ProfileMutationResult> {
    const name = validateProfileName(input.name);
    const description = validateProfileDescription(input.description);
    const theme = input.theme ? validateThemePatch(input.theme) : {};
    const preferences = input.preferences ? validatePreferencesPatch(input.preferences) : {};
    const custom = input.custom
      ? (validateCustomRecord(input.custom, false) as Record<string, string | number | boolean | null>)
      : {};

    // Check for idempotent replay before duplicate checks.
    if (options.idempotencyKey) {
      const prior = await this.store.findReceipt(options.idempotencyKey).catch(() => null);
      if (prior) {
        const current = await this.store.load();
        const existing = input.id
          ? current.snapshot.profiles.find((p) => p.id === input.id)
          : current.snapshot.profiles.find((p) => p.name.toLowerCase() === name.toLowerCase());
        if (existing) {
          return { version: current.snapshot.version, profile: cloneProfile(existing), replayed: true };
        }
      }
    }

    const loaded = await this.store.load();
    const id = input.id !== undefined ? validateProfileId(input.id) : this.allocateProfileId(name, loaded);

    const replacingSynthesizedDefault =
      !loaded.persistedProfileIds.has(DEFAULT_PROFILE_ID) &&
      (id === DEFAULT_PROFILE_ID || name.toLowerCase() === "default");

    if (
      loaded.snapshot.profiles.some(
        (p) => p.id === id && !(replacingSynthesizedDefault && p.id === DEFAULT_PROFILE_ID),
      )
    ) {
      throw new SettingsError("duplicate_id", `Profile id '${id}' already exists`);
    }
    if (
      loaded.snapshot.profiles.some(
        (p) =>
          p.name.toLowerCase() === name.toLowerCase() &&
          !(replacingSynthesizedDefault && p.id === DEFAULT_PROFILE_ID),
      )
    ) {
      throw new SettingsError("duplicate_name", `Profile named '${name}' already exists`);
    }

    const nowMs = this.now();
    const profile: CoreProfile = {
      id,
      name,
      description,
      theme,
      preferences,
      custom,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };

    const operations: LensWriteOp[] = [];
    this.appendBootstrapOps(
      loaded,
      operations,
      nowMs,
      replacingSynthesizedDefault ? DEFAULT_PROFILE_ID : undefined,
      replacingSynthesizedDefault && !loaded.hasPersistedActiveState,
    );
    operations.push(upsertProfileOp(profile));
    if (replacingSynthesizedDefault && !loaded.hasPersistedActiveState) {
      operations.push(upsertActiveProfileOp(profile.id, nowMs));
    }

    const commit = await this.store.commit({
      expectedRevision: loaded.snapshot.version,
      callerExpectedVersion: options.expectedVersion,
      idempotencyKey: options.idempotencyKey,
      operation: `profile.create:${id}`,
      operations,
    });

    if (commit.replayed) {
      const current = await this.store.load();
      const existing = current.snapshot.profiles.find((p) => p.id === id) ?? profile;
      return { version: current.snapshot.version, profile: cloneProfile(existing), replayed: true };
    }

    this.bus.emit({
      type: "profile.created",
      version: commit.revision,
      profile: cloneProfile(profile),
      emittedAtMs: nowMs,
    });

    return { version: commit.revision, profile: cloneProfile(profile), replayed: false };
  }

  async renameProfile(
    profileId: string,
    newName: string,
    options: WriteOptions = {},
  ): Promise<ProfileMutationResult> {
    const validatedId = validateProfileId(profileId);
    const name = validateProfileName(newName);

    if (options.idempotencyKey) {
      const prior = await this.store.findReceipt(options.idempotencyKey).catch(() => null);
      if (prior) {
        const current = await this.store.load();
        const existing = current.snapshot.profiles.find((p) => p.id === validatedId);
        if (existing) {
          return { version: current.snapshot.version, profile: cloneProfile(existing), replayed: true };
        }
      }
    }

    const loaded = await this.store.load();
    const existing = loaded.snapshot.profiles.find((p) => p.id === validatedId);
    if (!existing) {
      throw new SettingsError("not_found", `Profile '${validatedId}' not found`);
    }
    if (
      loaded.snapshot.profiles.some(
        (p) => p.id !== validatedId && p.name.toLowerCase() === name.toLowerCase(),
      )
    ) {
      throw new SettingsError("duplicate_name", `Profile named '${name}' already exists`);
    }

    const nowMs = this.now();
    const previousName = existing.name;
    const updated: CoreProfile = {
      ...cloneProfile(existing),
      name,
      updatedAtMs: nowMs,
    };

    const operations: LensWriteOp[] = [];
    this.appendBootstrapOps(loaded, operations, nowMs, validatedId);
    operations.push(upsertProfileOp(updated));

    const commit = await this.store.commit({
      expectedRevision: loaded.snapshot.version,
      callerExpectedVersion: options.expectedVersion,
      idempotencyKey: options.idempotencyKey,
      operation: `profile.rename:${validatedId}`,
      operations,
    });

    if (commit.replayed) {
      const current = await this.store.load();
      const refreshed = current.snapshot.profiles.find((p) => p.id === validatedId) ?? updated;
      return { version: current.snapshot.version, profile: cloneProfile(refreshed), replayed: true };
    }

    this.bus.emit({
      type: "profile.renamed",
      version: commit.revision,
      profileId: validatedId,
      previousName,
      profile: cloneProfile(updated),
      emittedAtMs: nowMs,
    });

    return { version: commit.revision, profile: cloneProfile(updated), replayed: false };
  }

  async updateProfileSettings(
    profileId: string,
    patch: ProfileSettingsPatch & { description?: string },
    options: WriteOptions = {},
  ): Promise<ProfileMutationResult> {
    const validatedId = validateProfileId(profileId);

    if (options.idempotencyKey) {
      const prior = await this.store.findReceipt(options.idempotencyKey).catch(() => null);
      if (prior) {
        const current = await this.store.load();
        const existing = current.snapshot.profiles.find((p) => p.id === validatedId);
        if (existing) {
          return { version: current.snapshot.version, profile: cloneProfile(existing), replayed: true };
        }
      }
    }

    const themePatch = patch.theme ? validateThemePatch(patch.theme) : undefined;
    const preferencesPatch = patch.preferences ? validatePreferencesPatch(patch.preferences) : undefined;
    const customPatch = patch.custom ? validateCustomRecord(patch.custom, true) : undefined;
    const description =
      patch.description !== undefined ? validateProfileDescription(patch.description) : undefined;

    const loaded = await this.store.load();
    const existing = loaded.snapshot.profiles.find((p) => p.id === validatedId);
    if (!existing) {
      throw new SettingsError("not_found", `Profile '${validatedId}' not found`);
    }

    const nowMs = this.now();
    const mergedCustom = { ...existing.custom };
    if (customPatch) {
      for (const [k, v] of Object.entries(customPatch)) {
        if (v === undefined) delete mergedCustom[k];
        else mergedCustom[k] = v;
      }
    }

    const updated: CoreProfile = {
      ...cloneProfile(existing),
      description: description !== undefined ? description : existing.description,
      theme: themePatch ? { ...existing.theme, ...themePatch } : { ...existing.theme },
      preferences: preferencesPatch
        ? { ...existing.preferences, ...preferencesPatch }
        : { ...existing.preferences },
      custom: mergedCustom,
      updatedAtMs: nowMs,
    };

    const operations: LensWriteOp[] = [];
    this.appendBootstrapOps(loaded, operations, nowMs, validatedId);
    operations.push(upsertProfileOp(updated));

    const commit = await this.store.commit({
      expectedRevision: loaded.snapshot.version,
      callerExpectedVersion: options.expectedVersion,
      idempotencyKey: options.idempotencyKey,
      operation: `profile.update:${validatedId}`,
      operations,
    });

    if (commit.replayed) {
      const current = await this.store.load();
      const refreshed = current.snapshot.profiles.find((p) => p.id === validatedId) ?? updated;
      return { version: current.snapshot.version, profile: cloneProfile(refreshed), replayed: true };
    }

    this.bus.emit({
      type: "profile.updated",
      version: commit.revision,
      profile: cloneProfile(updated),
      emittedAtMs: nowMs,
    });

    return { version: commit.revision, profile: cloneProfile(updated), replayed: false };
  }

  async resetProfileSettings(
    profileId: string,
    options: WriteOptions = {},
  ): Promise<ProfileMutationResult> {
    const validatedId = validateProfileId(profileId);

    if (options.idempotencyKey) {
      const prior = await this.store.findReceipt(options.idempotencyKey).catch(() => null);
      if (prior) {
        const current = await this.store.load();
        const existing = current.snapshot.profiles.find((p) => p.id === validatedId);
        if (existing) {
          return { version: current.snapshot.version, profile: cloneProfile(existing), replayed: true };
        }
      }
    }

    const loaded = await this.store.load();
    const existing = loaded.snapshot.profiles.find((p) => p.id === validatedId);
    if (!existing) {
      throw new SettingsError("not_found", `Profile '${validatedId}' not found`);
    }

    const nowMs = this.now();
    const updated: CoreProfile = {
      ...cloneProfile(existing),
      theme: {},
      preferences: {},
      custom: {},
      updatedAtMs: nowMs,
    };

    const operations: LensWriteOp[] = [];
    this.appendBootstrapOps(loaded, operations, nowMs, validatedId);
    operations.push(upsertProfileOp(updated));

    const commit = await this.store.commit({
      expectedRevision: loaded.snapshot.version,
      callerExpectedVersion: options.expectedVersion,
      idempotencyKey: options.idempotencyKey,
      operation: `profile.reset:${validatedId}`,
      operations,
    });

    if (commit.replayed) {
      const current = await this.store.load();
      const refreshed = current.snapshot.profiles.find((p) => p.id === validatedId) ?? updated;
      return { version: current.snapshot.version, profile: cloneProfile(refreshed), replayed: true };
    }

    this.bus.emit({
      type: "profile.updated",
      version: commit.revision,
      profile: cloneProfile(updated),
      emittedAtMs: nowMs,
    });

    return { version: commit.revision, profile: cloneProfile(updated), replayed: false };
  }

  async switchActiveProfile(
    profileId: string,
    options: WriteOptions = {},
  ): Promise<ProfileSwitchResult> {
    const validatedId = validateProfileId(profileId);

    if (options.idempotencyKey) {
      const prior = await this.store.findReceipt(options.idempotencyKey).catch(() => null);
      if (prior) {
        const current = await this.store.load();
        const active = current.snapshot.profiles.find((p) => p.id === current.snapshot.activeProfileId);
        if (active) {
          return {
            version: current.snapshot.version,
            previousProfileId: current.snapshot.activeProfileId,
            activeProfileId: active.id,
            profile: cloneProfile(active),
            replayed: true,
          };
        }
      }
    }

    const loaded = await this.store.load();
    const target = loaded.snapshot.profiles.find((p) => p.id === validatedId);
    if (!target) {
      throw new SettingsError("not_found", `Profile '${validatedId}' not found`);
    }

    const previousProfileId = loaded.snapshot.activeProfileId;
    const nowMs = this.now();
    const operations: LensWriteOp[] = [];
    this.appendBootstrapOps(loaded, operations, nowMs, undefined, true);
    operations.push(upsertActiveProfileOp(validatedId, nowMs));

    const commit = await this.store.commit({
      expectedRevision: loaded.snapshot.version,
      callerExpectedVersion: options.expectedVersion,
      idempotencyKey: options.idempotencyKey,
      operation: `profile.switch:${validatedId}`,
      operations,
    });

    if (commit.replayed) {
      const current = await this.store.load();
      const active = current.snapshot.profiles.find((p) => p.id === validatedId) ?? target;
      return {
        version: current.snapshot.version,
        previousProfileId,
        activeProfileId: active.id,
        profile: cloneProfile(active),
        replayed: true,
      };
    }

    this.bus.emit({
      type: "profile.switched",
      version: commit.revision,
      previousProfileId,
      activeProfileId: validatedId,
      profile: cloneProfile(target),
      emittedAtMs: nowMs,
    });

    return {
      version: commit.revision,
      previousProfileId,
      activeProfileId: validatedId,
      profile: cloneProfile(target),
      replayed: false,
    };
  }

  async deleteProfile(
    profileId: string,
    options: WriteOptions = {},
  ): Promise<ProfileDeleteResult> {
    const validatedId = validateProfileId(profileId);

    if (options.idempotencyKey) {
      const prior = await this.store.findReceipt(options.idempotencyKey).catch(() => null);
      if (prior) {
        const current = await this.store.load();
        return {
          version: current.snapshot.version,
          deletedProfileId: validatedId,
          replayed: true,
        };
      }
    }

    const loaded = await this.store.load();
    if (loaded.snapshot.activeProfileId === validatedId) {
      throw new SettingsError(
        "active_profile_delete",
        `Cannot delete active profile '${validatedId}'; switch to another profile first`,
      );
    }

    const target = loaded.snapshot.profiles.find((p) => p.id === validatedId);
    if (!target) {
      throw new SettingsError("not_found", `Profile '${validatedId}' not found`);
    }

    const nowMs = this.now();
    const operations: LensWriteOp[] = [];
    this.appendBootstrapOps(loaded, operations, nowMs, validatedId);
    operations.push(deleteProfileOp(validatedId));

    const commit = await this.store.commit({
      expectedRevision: loaded.snapshot.version,
      callerExpectedVersion: options.expectedVersion,
      idempotencyKey: options.idempotencyKey,
      operation: `profile.delete:${validatedId}`,
      operations,
    });

    if (commit.replayed) {
      const current = await this.store.load();
      return { version: current.snapshot.version, deletedProfileId: validatedId, replayed: true };
    }

    this.bus.emit({
      type: "profile.deleted",
      version: commit.revision,
      profileId: validatedId,
      emittedAtMs: nowMs,
    });

    return { version: commit.revision, deletedProfileId: validatedId, replayed: false };
  }

  private allocateProfileId(name: string, loaded: LoadedState): string {
    const base = slugifyProfileId(name, this.newId);
    const existing = new Set(loaded.snapshot.profiles.map((p) => p.id));
    if (!existing.has(base)) return base;
    for (let suffix = 2; suffix < 1000; suffix++) {
      const candidate = `${base}-${suffix}`;
      if (!existing.has(candidate)) return candidate;
    }
    return `profile-${this.newId().slice(0, 8).toLowerCase()}`;
  }

  /**
   * Ensures any synthesized default profile and active profile pointer are persisted
   * atomically on the first profile mutation.
   */
  private appendBootstrapOps(
    loaded: LoadedState,
    operations: LensWriteOp[],
    nowMs: number,
    skipProfileId?: string,
    skipActivePointer = false,
  ): void {
    for (const profile of loaded.snapshot.profiles) {
      if (profile.id === skipProfileId) continue;
      if (!loaded.persistedProfileIds.has(profile.id)) {
        operations.push(upsertProfileOp(profile));
      }
    }
    if (!skipActivePointer && !loaded.hasPersistedActiveState) {
      operations.push(upsertActiveProfileOp(loaded.snapshot.activeProfileId, nowMs));
    }
  }
}

export function createCoreSettingsService(options: CoreSettingsServiceOptions): CoreSettingsService {
  return new CoreSettingsService(options);
}
