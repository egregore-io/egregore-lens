import { useSyncExternalStore } from "react";
import type { OperatorAvatar } from "@/ui/design/primitives/display/OperatorFace";

export type { OperatorAvatar };

export const PROFILE_CLEANUP_WARNING =
  "Your change was saved, but an older copy in shared agent metadata could not be cleared. Try saving again.";

export type OperatorProfileRecord = Readonly<{
  id: string;
  internalName: string;
  displayName: string | null;
  name: string;
  avatar: OperatorAvatar | null;
  email: string;
  shareEmailWithPeers?: boolean;
  ownerProfileSupported?: boolean;
  ownerProfileUpdatedAtMs?: number | null;
  legacyMetadataCleanupFailed?: boolean;
  revision: number;
  source: string | null;
}>;

export type OperatorProfilePatch = Readonly<{
  name?: string;
  displayName?: string | null;
  avatar?: OperatorAvatar | null;
  email?: string | null;
  shareEmailWithPeers?: boolean;
}>;

export type OperatorProfileWriteScope = Readonly<{
  source: string | null;
  ownerId: string;
}>;

export type OperatorProfilePasskey = Readonly<{
  deviceId: string;
  label: string;
  deviceKind: "phone" | "browser" | "desktop";
  createdAt: number;
  lastSeenAt: number | null;
}>;

export type OperatorProfileDevice = Readonly<{
  deviceId: string;
  label: string;
  role: "owner" | "device";
  deviceKind: "phone" | "browser" | "desktop";
  createdAt: number;
  approvedAt: number;
  lastSeenAt: number | null;
}>;

export type OperatorProfileSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "unavailable";
  connected: boolean;
  canEdit?: boolean;
  profile: OperatorProfileRecord | null;
  fallbackName: string | null;
  devicesStatus: "idle" | "loading" | "ready" | "unavailable";
  passkeys: readonly OperatorProfilePasskey[];
  devices: readonly OperatorProfileDevice[];
  error: string | null;
  devicesError: string | null;
}>;

export type OperatorProfileProvider = Readonly<{
  getSnapshot(): OperatorProfileSnapshot;
  subscribe(listener: () => void): () => void;
  attachDevices?(): () => void;
  refresh(): Promise<void>;
  updateProfile(
    patch: OperatorProfilePatch,
    scope?: OperatorProfileWriteScope,
  ): Promise<OperatorProfileRecord>;
  revokeDevice(deviceId: string): Promise<void>;
  revokePasskey(deviceId?: string): Promise<void>;
  openMachinesAndDevices(): void;
}>;

const EMPTY_SNAPSHOT: OperatorProfileSnapshot = Object.freeze({
  status: "unavailable",
  connected: false,
  canEdit: false,
  profile: null,
  fallbackName: null,
  devicesStatus: "unavailable",
  passkeys: [],
  devices: [],
  error: null,
  devicesError: null,
});

let activeProvider: OperatorProfileProvider | null = null;
let unsubscribeActive: (() => void) | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Keep registry notifications isolated per subscriber.
    }
  }
}

export function registerOperatorProfileProvider(
  provider: OperatorProfileProvider,
): () => void {
  unsubscribeActive?.();
  unsubscribeActive = null;
  activeProvider = provider;
  unsubscribeActive = provider.subscribe(notify);
  notify();
  return () => {
    if (activeProvider !== provider) return;
    unsubscribeActive?.();
    unsubscribeActive = null;
    activeProvider = null;
    notify();
  };
}

export function getOperatorProfileProvider(): OperatorProfileProvider | null {
  return activeProvider;
}

function subscribeProvider(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getProviderSnapshot(): OperatorProfileSnapshot {
  return activeProvider ? activeProvider.getSnapshot() : EMPTY_SNAPSHOT;
}

export function useOperatorProfile(): Readonly<{
  snapshot: OperatorProfileSnapshot;
  provider: OperatorProfileProvider | null;
}> {
  const snapshot = useSyncExternalStore(
    subscribeProvider,
    getProviderSnapshot,
    getProviderSnapshot,
  );
  return { snapshot, provider: activeProvider };
}
