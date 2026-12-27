// Event-driven change notification bus for core settings and profiles.
// Emits immediately on writes and bridge change notifications without polling.

import type { CoreProfile, GlobalSettingKey, GlobalSettings } from "./schema";

export type CoreSettingsEvent =
  | {
      type: "settings.updated";
      version: number;
      keys: GlobalSettingKey[];
      global: GlobalSettings;
      emittedAtMs: number;
    }
  | {
      type: "settings.reset";
      version: number;
      keys: GlobalSettingKey[];
      global: GlobalSettings;
      emittedAtMs: number;
    }
  | {
      type: "profile.created";
      version: number;
      profile: CoreProfile;
      emittedAtMs: number;
    }
  | {
      type: "profile.renamed";
      version: number;
      profileId: string;
      previousName: string;
      profile: CoreProfile;
      emittedAtMs: number;
    }
  | {
      type: "profile.updated";
      version: number;
      profile: CoreProfile;
      emittedAtMs: number;
    }
  | {
      type: "profile.deleted";
      version: number;
      profileId: string;
      emittedAtMs: number;
    }
  | {
      type: "profile.switched";
      version: number;
      previousProfileId: string;
      activeProfileId: string;
      profile: CoreProfile;
      emittedAtMs: number;
    }
  | {
      type: "store.synced";
      version: number;
      seq: number;
      operation: string;
      emittedAtMs: number;
    };

export type CoreSettingsListener = (event: CoreSettingsEvent) => void;

export interface CoreSettingsEventBus {
  subscribe(listener: CoreSettingsListener): () => void;
  subscribeProfile(profileId: string, listener: CoreSettingsListener): () => void;
  emit(event: CoreSettingsEvent): void;
  listenerCount(): number;
  clear(): void;
}

export function createCoreSettingsEventBus(
  onError?: (error: unknown, event: CoreSettingsEvent) => void,
): CoreSettingsEventBus {
  const listeners = new Set<CoreSettingsListener>();

  function deliver(listener: CoreSettingsListener, event: CoreSettingsEvent): void {
    try {
      listener(event);
    } catch (error) {
      onError?.(error, event);
    }
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeProfile(profileId, listener) {
      const filtered: CoreSettingsListener = (event) => {
        if (event.type === "store.synced") {
          listener(event);
          return;
        }
        if (
          (event.type === "profile.created" || event.type === "profile.updated") &&
          event.profile.id === profileId
        ) {
          listener(event);
          return;
        }
        if (
          (event.type === "profile.renamed" || event.type === "profile.deleted") &&
          event.profileId === profileId
        ) {
          listener(event);
          return;
        }
        if (
          event.type === "profile.switched" &&
          (event.activeProfileId === profileId || event.previousProfileId === profileId)
        ) {
          listener(event);
        }
      };
      listeners.add(filtered);
      return () => {
        listeners.delete(filtered);
      };
    },
    emit(event) {
      for (const listener of [...listeners]) {
        deliver(listener, event);
      }
    },
    listenerCount() {
      return listeners.size;
    },
    clear() {
      listeners.clear();
    },
  };
}
