import { Me, type OwnerProfileSnapshot } from "@egregore/nexus-sdk/objects";
import { openSettingsLink } from "@/ui/features/app-pages/settings/settingsLinks";
import type {
  OperatorAvatar,
  OperatorProfileDevice,
  OperatorProfilePasskey,
  OperatorProfilePatch,
  OperatorProfileProvider,
  OperatorProfileRecord,
  OperatorProfileSnapshot,
  OperatorProfileWriteScope,
} from "@/stores/extensions/operatorProfile";
import { isLocalOrBridgeGatewayUrl } from "./bridgeMcpGrants";
import { getDevicesStore } from "./devicesStore";
import {
  revokeDeviceCommand,
  revokeOwnerPasskeyCommand,
} from "./machinesDevicesCommands";
import { NEXUS_MACHINES_SETTINGS_PAGE_ID } from "./nexusSettingsCommands";
import type { NexusUi } from "./runtime";

export const OPERATOR_PROFILE_CHANGED = "lens:nexus-operator-profile-changed";

const PROFILE_LOAD_ERROR = "Your profile can't be read right now.";
const DEVICES_LOAD_ERROR = "Your devices can't be read right now.";
const PROFILE_SAVE_ERROR = "That could not be saved. Try again.";

function buildDiagnosticSummary(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const parts: string[] = [];
  const errName =
    error instanceof Error && /^[A-Za-z0-9_.-]{1,40}$/.test(error.name)
      ? error.name
      : null;
  if (errName) parts.push(`error=${errName}`);

  const statusMatch = /\b(?:gateway|http|status)\s+([45]\d{2})\b/i.exec(raw);
  if (statusMatch) parts.push(`status=${statusMatch[1]}`);

  if (/\/api\/v1\/identities\/resolve\b/i.test(raw)) {
    parts.push("path=/api/v1/identities/resolve");
  } else if (/\/api\/v1\/owner\/profile\b/i.test(raw)) {
    parts.push("path=/api/v1/owner/profile");
  } else if (/\/api\/v1\/agents\/[^/\s:?#]+\/metadata\b/i.test(raw)) {
    parts.push("path=/api/v1/agents/[id]/metadata");
  } else if (/\/api\/v1\/devices\b/i.test(raw)) {
    parts.push("path=/api/v1/devices");
  } else if (/\/api\/v1\/owner\/passkeys\b/i.test(raw)) {
    parts.push("path=/api/v1/owner/passkeys");
  }

  let code = "request_failed";
  if (/revision|precondition|412|mismatch/i.test(raw)) code = "revision_conflict";
  else if (/scope changed|source changed/i.test(raw)) code = "scope_changed";
  else if (/not connected|offline|network|unreachable|econnrefused/i.test(raw)) code = "offline";
  else if (/timeout|timed out|aborted/i.test(raw)) code = "timeout";
  else if (/unauthenticated|401/i.test(raw)) code = "unauthenticated";
  else if (/forbidden|403/i.test(raw)) code = "forbidden";
  else if (/404|not found/i.test(raw)) code = "not_found";
  else if (/429|rate limit/i.test(raw)) code = "rate_limited";
  else if (/unreadable/i.test(raw)) code = "invalid_response";
  else if (statusMatch && statusMatch[1]!.startsWith("5")) code = "server_error";
  parts.push(`code=${code}`);

  return parts.join(" ");
}

function logSanitizedError(action: string, error: unknown): void {
  console.warn(`[YourProfile] ${action} (${buildDiagnosticSummary(error)})`);
}

function normalizeGatewayUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : null;
}

function parseAvatar(raw: unknown): OperatorAvatar | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.kind === "identicon" && typeof obj.seed === "string" && obj.seed.trim()) {
    return Object.freeze({
      kind: "identicon" as const,
      seed: obj.seed.trim(),
      ...(typeof obj.palette === "string" && obj.palette.trim()
        ? { palette: obj.palette.trim() }
        : {}),
    });
  }
  if (
    obj.kind === "image" &&
    (obj.mime === "image/png" || obj.mime === "image/jpeg" || obj.mime === "image/webp") &&
    typeof obj.data === "string" &&
    obj.data.trim()
  ) {
    return Object.freeze({
      kind: "image" as const,
      mime: obj.mime,
      data: obj.data.trim(),
    });
  }
  return null;
}

function parseProfileResult(raw: unknown, fallbackSource: string | null): OperatorProfileRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const internalName = typeof obj.internalName === "string" ? obj.internalName.trim() : "";
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!id || !internalName) return null;
  const displayName =
    typeof obj.displayName === "string" && obj.displayName.trim()
      ? obj.displayName.trim()
      : null;
  const email = typeof obj.email === "string" ? obj.email.trim() : "";
  const shareEmailWithPeers = obj.shareEmailWithPeers === true;
  const ownerProfileSupported = obj.ownerProfileSupported === true;
  const ownerProfileUpdatedAtMs =
    typeof obj.ownerProfileUpdatedAtMs === "number" &&
    Number.isInteger(obj.ownerProfileUpdatedAtMs) &&
    obj.ownerProfileUpdatedAtMs >= 0
      ? obj.ownerProfileUpdatedAtMs
      : null;
  const legacyMetadataCleanupFailed = obj.legacyMetadataCleanupFailed === true;
  const revision =
    typeof obj.revision === "number" && Number.isInteger(obj.revision) && obj.revision >= 0
      ? obj.revision
      : 0;
  const source = normalizeGatewayUrl(obj.source) ?? fallbackSource;
  return Object.freeze({
    id,
    internalName,
    displayName,
    name: displayName ?? (name || internalName),
    avatar: parseAvatar(obj.avatar),
    email,
    shareEmailWithPeers,
    ownerProfileSupported,
    ownerProfileUpdatedAtMs,
    legacyMetadataCleanupFailed,
    revision,
    source,
  });
}

function operatorProfileFromSdk(
  snap: OwnerProfileSnapshot,
  source: string,
): OperatorProfileRecord {
  return Object.freeze({
    id: snap.ownerId,
    internalName: snap.name,
    displayName: snap.displayName,
    name: snap.displayName ?? snap.name,
    avatar: parseAvatar(snap.avatar),
    email: snap.email ?? "",
    shareEmailWithPeers: snap.shareEmailWithPeers,
    ownerProfileSupported: true,
    ownerProfileUpdatedAtMs: snap.updatedAtMs,
    revision: snap.revision,
    source,
  });
}

function rawErrorText(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === "string" && error.trim()) return error.trim();
  return "";
}

function authorityKeyOf(ui: NexusUi): string {
  const snap = ui.store?.getSnapshot?.();
  return [
    ui.store?.replacingPublishedAuthority ? "1" : "0",
    snap?.statusRetryPending ? "1" : "0",
    snap?.status?.connected ? "1" : "0",
    normalizeGatewayUrl(snap?.status?.gatewayUrl) ?? "",
    normalizeGatewayUrl(snap?.status?.offlineGatewayUrl) ?? "",
    normalizeGatewayUrl(snap?.status?.localGatewayUrl) ?? "",
    snap?.status?.recordingMode ?? "",
    normalizeGatewayUrl(snap?.bootGateway) ?? "",
    snap?.status?.nodeId ?? "",
    ui.bridgeAgents?.nodeId?.() ?? "",
    snap?.sourceEpoch ?? 0,
    snap?.status?.sourceGeneration?.trim() ?? "",
    snap?.status?.writeAuthenticated === true ? "1" : "0",
    snap?.gatewayOffline ? "1" : "0",
  ].join("\0");
}

function activeDevicesFromStore(ui: NexusUi): {
  devicesStatus: OperatorProfileSnapshot["devicesStatus"];
  passkeys: readonly OperatorProfilePasskey[];
  devices: readonly OperatorProfileDevice[];
  rawDevicesError: string | null;
} {
  const snap = getDevicesStore(ui).getSnapshot();
  const rawDevices = snap.overview?.devices ?? [];
  const active = rawDevices.filter((d) => d.status === "active");
  const passkeys: OperatorProfilePasskey[] = active
    .filter((d) => d.role === "owner")
    .sort((a, b) => (b.lastSeenAt ?? b.createdAt) - (a.lastSeenAt ?? a.createdAt))
    .map((d) =>
      Object.freeze({
        deviceId: d.deviceId,
        label: d.label,
        deviceKind: d.deviceKind,
        createdAt: d.createdAt,
        lastSeenAt: d.lastSeenAt,
      }),
    );
  const devices: OperatorProfileDevice[] = active
    .sort((a, b) => (b.lastSeenAt ?? b.approvedAt) - (a.lastSeenAt ?? a.approvedAt))
    .map((d) =>
      Object.freeze({
        deviceId: d.deviceId,
        label: d.label,
        role: (d.role === "owner" ? "owner" : "device") as "owner" | "device",
        deviceKind: d.deviceKind,
        createdAt: d.createdAt,
        approvedAt: d.approvedAt,
        lastSeenAt: d.lastSeenAt,
      }),
    );
  return {
    devicesStatus: snap.status,
    passkeys: Object.freeze(passkeys),
    devices: Object.freeze(devices),
    rawDevicesError: snap.error,
  };
}

export class OperatorProfileStore implements OperatorProfileProvider {
  private readonly ui: NexusUi;
  private readonly listeners = new Set<() => void>();
  private profileStatus: OperatorProfileSnapshot["status"] = "idle";
  private profile: OperatorProfileRecord | null = null;
  private profileError: string | null = null;
  private lastLoggedDevicesError: string | null = null;
  private inFlight: Promise<void> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private activeWrites = 0;
  private generation = 0;
  private lastAuthorityKey = "";
  private snapshot: OperatorProfileSnapshot;
  private unsubscribes: Array<() => void> = [];
  private attached = false;
  private deviceConsumers = 0;
  private unsubDevices: (() => void) | null = null;

  constructor(ui: NexusUi) {
    this.ui = ui;
    this.lastAuthorityKey = authorityKeyOf(ui);
    this.snapshot = this.buildSnapshot();
  }

  getSnapshot = (): OperatorProfileSnapshot => {
    this.syncAuthorityState();
    return this.snapshot;
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    this.attach();
    this.ensureLoaded();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.detach();
      }
    };
  };

  private syncAuthorityState(): boolean {
    const nextKey = authorityKeyOf(this.ui);
    if (nextKey === this.lastAuthorityKey) return false;
    this.lastAuthorityKey = nextKey;
    this.generation += 1;
    this.inFlight = null;
    this.profile = null;
    this.profileError = null;
    this.profileStatus = this.isConnected() ? "idle" : "unavailable";
    this.snapshot = this.buildSnapshot();
    return true;
  }

  attachDevices = (): (() => void) => {
    this.deviceConsumers += 1;
    this.syncDevicesSubscription();
    if (this.shouldTrackDevices()) {
      getDevicesStore(this.ui).ensureLoaded();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.deviceConsumers = Math.max(0, this.deviceConsumers - 1);
      this.syncDevicesSubscription();
    };
  };

  private isBridgeMode(): boolean {
    const snap = this.ui.store?.getSnapshot?.();
    const url = normalizeGatewayUrl(snap?.status?.gatewayUrl);
    return snap?.status?.recordingMode === "bridge" || url === "bridge://local";
  }

  private shouldTrackDevices(): boolean {
    if (!this.isBridgeMode()) return this.isGatewayConnected();
    const snap = this.ui.store.getSnapshot();
    return this.deviceConsumers > 0 && !this.ui.store.replacingPublishedAuthority &&
      !snap.statusRetryPending && !snap.gatewayOffline && Boolean(
        snap.status?.connected && normalizeGatewayUrl(snap.status.localGatewayUrl),
      );
  }

  private syncDevicesSubscription(): void {
    const want = this.attached && this.shouldTrackDevices();
    if (want && !this.unsubDevices) {
      this.unsubDevices = getDevicesStore(this.ui).subscribe(() => {
        this.publish();
      });
    } else if (!want && this.unsubDevices) {
      const off = this.unsubDevices;
      this.unsubDevices = null;
      try {
        off();
      } catch {
        // Ignore cleanup errors.
      }
    }
  }

  private attach(): void {
    if (this.attached) return;
    this.attached = true;
    this.syncAuthorityState();
    this.syncDevicesSubscription();

    if (typeof this.ui.store?.subscribe === "function") {
      const unsubStore = this.ui.store.subscribe(() => {
        this.syncDevicesSubscription();
        if (this.syncAuthorityState()) {
          if (!this.isConnected()) {
            this.profileStatus = "unavailable";
            this.publish();
          } else {
            this.profileStatus = "loading";
            this.publish();
            void this.refresh();
          }
          return;
        }
        this.publish();
      });
      this.unsubscribes.push(unsubStore);
    }

    if (typeof window !== "undefined") {
      const onChanged = (event: Event) => {
        const detail = (event as CustomEvent<{ source?: unknown }>).detail;
        if (detail?.source === this) return;
        if (this.isConnected() && this.activeWrites === 0) {
          void this.refreshProfileRecord();
        }
      };
      window.addEventListener(OPERATOR_PROFILE_CHANGED, onChanged);
      this.unsubscribes.push(() => {
        window.removeEventListener(OPERATOR_PROFILE_CHANGED, onChanged);
      });
    }
  }

  private detach(): void {
    if (!this.attached) return;
    this.attached = false;
    this.syncDevicesSubscription();
    for (const off of this.unsubscribes) {
      try {
        off();
      } catch {
        // Ignore cleanup errors.
      }
    }
    this.unsubscribes = [];
  }

  private hasLocalSdk(): boolean {
    return typeof this.ui.ctx?.nexus?.connect === "function";
  }

  private isLocalTarget(): boolean {
    const snap = this.ui.store?.getSnapshot?.();
    const status = snap?.status;
    if (!status || snap.statusRetryPending || this.ui.store.replacingPublishedAuthority) return false;
    const url = normalizeGatewayUrl(status.gatewayUrl)
      ?? normalizeGatewayUrl(status.offlineGatewayUrl)
      ?? normalizeGatewayUrl(snap.bootGateway);
    if (url === "bridge://local") return true;
    // No Gateway configured is a local-only session. A disconnected tunnel
    // retains its offline URL and must never fall through to this case.
    if (!url) return !status.connected && !status.nodeId && !status.configured;
    const localNode = this.ui.bridgeAgents?.nodeId?.();
    return isLocalOrBridgeGatewayUrl(url) && Boolean(localNode && localNode === status.nodeId);
  }

  private canUseLocalSdk(): boolean {
    return this.hasLocalSdk() && this.isLocalTarget();
  }

  private isGatewayConnected(): boolean {
    return this.currentGatewayUrl() !== null;
  }

  private isConnected(): boolean {
    return this.canUseLocalSdk() || this.isGatewayConnected();
  }

  private currentGatewayUrl(): string | null {
    const snap = this.ui.store?.getSnapshot?.();
    if (!snap?.status?.connected || snap.gatewayOffline ||
        snap.statusRetryPending || this.ui.store.replacingPublishedAuthority) return null;
    const url = normalizeGatewayUrl(snap.status.gatewayUrl);
    if (this.isBridgeMode()) {
      // A saved address keeps chat state stable across restarts. Only live
      // discovery can authorize an HTTP write to that same address.
      const discovered = normalizeGatewayUrl(snap.status.localGatewayUrl);
      if (!discovered || discovered !== url || !this.isLocalTarget()) return null;
    }
    return url && url !== "bridge://local" ? url : null;
  }

  private currentSourceUrl(): string | null {
    if (this.canUseLocalSdk()) {
      const snap = this.ui.store?.getSnapshot?.();
      return normalizeGatewayUrl(snap?.status?.gatewayUrl) ?? "bridge://local";
    }
    return this.currentGatewayUrl();
  }

  private buildSnapshot(): OperatorProfileSnapshot {
    const uiSnap = this.ui.store?.getSnapshot?.();
    const connected = this.isConnected();
    const devicesConnected = this.isGatewayConnected() || this.shouldTrackDevices();
    const fallbackName =
      !this.ui.store?.replacingPublishedAuthority && !uiSnap?.statusRetryPending &&
      typeof uiSnap?.status?.localOperatorName === "string" &&
      uiSnap.status.localOperatorName.trim()
        ? uiSnap.status.localOperatorName.trim()
        : null;
    const dev = activeDevicesFromStore(this.ui);
    if (devicesConnected && dev.rawDevicesError) {
      if (dev.rawDevicesError !== this.lastLoggedDevicesError) {
        this.lastLoggedDevicesError = dev.rawDevicesError;
        logSanitizedError("devices load failed", dev.rawDevicesError);
      }
    } else if (!dev.rawDevicesError) {
      this.lastLoggedDevicesError = null;
    }
    const devicesFailed =
      devicesConnected && (Boolean(dev.rawDevicesError) || dev.devicesStatus === "unavailable");
    return Object.freeze({
      status: connected ? this.profileStatus : "unavailable",
      connected,
      canEdit: this.isGatewayConnected(),
      profile: connected ? this.profile : null,
      fallbackName,
      devicesStatus: devicesConnected ? dev.devicesStatus : "unavailable",
      passkeys: devicesConnected ? dev.passkeys : [],
      devices: devicesConnected ? dev.devices : [],
      error: connected ? this.profileError : null,
      devicesError: devicesFailed ? DEVICES_LOAD_ERROR : null,
    });
  }

  private publish(): void {
    this.snapshot = this.buildSnapshot();
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Keep listener notifications isolated.
      }
    }
  }

  ensureLoaded(): void {
    const changed = this.syncAuthorityState();
    if (!this.isConnected()) {
      if (changed) this.publish();
      return;
    }
    if (this.shouldTrackDevices()) {
      getDevicesStore(this.ui).ensureLoaded();
    }
    if (this.profileStatus === "idle" || this.profileStatus === "unavailable") {
      void this.refreshProfileRecord();
    } else if (changed) {
      this.publish();
    }
  }

  refresh = async (): Promise<void> => {
    this.syncAuthorityState();
    if (!this.isConnected()) {
      this.profileStatus = "unavailable";
      this.publish();
      return;
    }
    if (this.shouldTrackDevices()) {
      getDevicesStore(this.ui).refreshNow();
    }
    await this.refreshProfileRecord();
  };

  private refreshProfileRecord = async (): Promise<void> => {
    if (this.inFlight) return this.inFlight;
    const useLocalSdk = this.canUseLocalSdk();
    const backend = this.ui.ctx?.backend;
    const sourceUrl = this.currentSourceUrl();
    if (!sourceUrl || (!useLocalSdk && !backend)) {
      this.profileStatus = "unavailable";
      this.publish();
      return;
    }
    const gen = this.generation;
    const startAuthorityKey = authorityKeyOf(this.ui);
    if (this.profileStatus !== "ready") {
      this.profileStatus = "loading";
      this.publish();
    }
    let run!: Promise<void>;
    run = (async () => {
      try {
        let parsed: OperatorProfileRecord | null;
        if (useLocalSdk) {
          const binding = await this.ui.ctx!.nexus!.connect();
          if (gen !== this.generation || authorityKeyOf(this.ui) !== startAuthorityKey) return;
          const selectedNode = this.ui.store.getSnapshot().status?.nodeId;
          if (selectedNode && (!("nodeId" in binding) || selectedNode !== binding.nodeId)) {
            throw new Error("Profile source changed.");
          }
          const answer = await Me.read(binding);
          if (gen !== this.generation || authorityKeyOf(this.ui) !== startAuthorityKey) return;
          if (answer.state !== "done") {
            throw new Error(
              answer.state === "refused" && answer.reason
                ? answer.reason
                : "Local Nexus could not read operator profile.",
            );
          }
          parsed = operatorProfileFromSdk(answer.value, sourceUrl);
        } else {
          const raw = await backend!.invoke<unknown>("operator_profile_get", {
            expectedGatewayUrl: sourceUrl,
          });
          if (gen !== this.generation || authorityKeyOf(this.ui) !== startAuthorityKey) return;
          parsed = parseProfileResult(raw, sourceUrl);
        }
        if (!parsed) {
          throw new Error("Nexus returned an unreadable profile response.");
        }
        if (
          this.profile &&
          this.profile.source === parsed.source &&
          this.profile.id === parsed.id &&
          (this.profile.revision > parsed.revision ||
            (typeof this.profile.ownerProfileUpdatedAtMs === "number" &&
              typeof parsed.ownerProfileUpdatedAtMs === "number" &&
              this.profile.ownerProfileUpdatedAtMs > parsed.ownerProfileUpdatedAtMs))
        ) {
          return;
        }
        this.profile = parsed;
        this.profileStatus = "ready";
        this.profileError = null;
        this.publish();
      } catch (error) {
        if (gen !== this.generation) return;
        logSanitizedError("profile load failed", error);
        this.profileError = PROFILE_LOAD_ERROR;
        if (!this.profile) {
          this.profileStatus = "unavailable";
        }
        this.publish();
      } finally {
        if (this.inFlight === run) {
          this.inFlight = null;
        }
      }
    })();
    this.inFlight = run;
    return run;
  };

  updateProfile = async (
    patch: OperatorProfilePatch,
    scope?: OperatorProfileWriteScope,
  ): Promise<OperatorProfileRecord> => {
    this.syncAuthorityState();
    const gen = this.generation;
    const startAuthorityKey = authorityKeyOf(this.ui);
    const assertExpectedScope = (gatewayUrl: string | null): void => {
      if (!scope) return;
      if (normalizeGatewayUrl(scope.source) !== gatewayUrl) {
        logSanitizedError("profile save cancelled by source mismatch", "source changed");
        throw new Error(PROFILE_SAVE_ERROR);
      }
      if (!this.profile || this.profile.id !== scope.ownerId) {
        logSanitizedError("profile save cancelled by identity mismatch", "source changed");
        throw new Error(PROFILE_SAVE_ERROR);
      }
    };
    assertExpectedScope(this.currentGatewayUrl());
    const prev = this.writeChain;
    let release!: () => void;
    this.writeChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.activeWrites += 1;
    try {
      await prev;
      if (gen !== this.generation || authorityKeyOf(this.ui) !== startAuthorityKey) {
        logSanitizedError("profile save cancelled by source change", "source changed");
        throw new Error(PROFILE_SAVE_ERROR);
      }
      const backend = this.ui.ctx?.backend;
      const gatewayUrl = this.currentGatewayUrl();
      if (!backend || !gatewayUrl || !this.isGatewayConnected()) {
        logSanitizedError("profile save unavailable", "not connected");
        throw new Error(PROFILE_SAVE_ERROR);
      }
      assertExpectedScope(gatewayUrl);
      const args: Record<string, unknown> = {
        expectedGatewayUrl: gatewayUrl,
      };
      const expectedOwnerId =
        scope?.ownerId?.trim() ||
        (this.profile && this.profile.source === gatewayUrl ? this.profile.id.trim() : "");
      if (expectedOwnerId) {
        args.expectedOwnerId = expectedOwnerId;
      }
      if ("name" in patch) args.name = patch.name;
      if ("displayName" in patch) args.displayName = patch.displayName ?? null;
      if ("avatar" in patch) args.avatar = patch.avatar ?? null;
      if ("email" in patch) args.email = patch.email ?? null;
      if ("shareEmailWithPeers" in patch) {
        args.shareEmailWithPeers = Boolean(patch.shareEmailWithPeers);
      }
      const touchesMetadata =
        "avatar" in patch || !this.profile?.ownerProfileSupported;
      if (touchesMetadata && this.profile && this.profile.source === gatewayUrl) {
        args.expectedRevision = this.profile.revision;
      }

      let raw: unknown;
      try {
        raw = await backend.invoke<unknown>("operator_profile_update", args);
      } catch (error) {
        const rawMsg = rawErrorText(error);
        logSanitizedError("profile save failed", error);
        if (/revision|precondition|412|mismatch|stale|identity changed/i.test(rawMsg) && gen === this.generation) {
          await this.refreshProfileRecord();
        }
        throw new Error(PROFILE_SAVE_ERROR);
      }
      if (gen !== this.generation || authorityKeyOf(this.ui) !== startAuthorityKey) {
        logSanitizedError("profile save discarded after source change", "source changed");
        throw new Error(PROFILE_SAVE_ERROR);
      }
      const parsed = parseProfileResult(raw, gatewayUrl);
      if (!parsed) {
        logSanitizedError("profile save returned unreadable payload", "unreadable profile response");
        throw new Error(PROFILE_SAVE_ERROR);
      }
      this.profile = parsed;
      this.profileStatus = "ready";
      this.profileError = null;
      this.publish();
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent(OPERATOR_PROFILE_CHANGED, { detail: { source: this } }),
        );
      }
      return parsed;
    } finally {
      this.activeWrites = Math.max(0, this.activeWrites - 1);
      release();
    }
  };

  revokeDevice = async (deviceId: string): Promise<void> => {
    try {
      await revokeDeviceCommand(this.ui, deviceId);
    } catch (error) {
      logSanitizedError("device sign out failed", error);
      throw new Error(PROFILE_SAVE_ERROR);
    }
  };

  revokePasskey = async (deviceId?: string): Promise<void> => {
    try {
      await revokeOwnerPasskeyCommand(this.ui, deviceId);
    } catch (error) {
      logSanitizedError("passkey removal failed", error);
      throw new Error(PROFILE_SAVE_ERROR);
    }
  };

  openMachinesAndDevices = (): void => {
    openSettingsLink({ pageId: NEXUS_MACHINES_SETTINGS_PAGE_ID });
  };

  dispose(): void {
    this.detach();
    this.listeners.clear();
  }
}

const storesByUi = new WeakMap<NexusUi, OperatorProfileStore>();

export function getOperatorProfileStore(ui: NexusUi): OperatorProfileStore {
  let store = storesByUi.get(ui);
  if (!store) {
    store = new OperatorProfileStore(ui);
    storesByUi.set(ui, store);
  }
  return store;
}
