/** Typed client + React hooks for owner devices & remote access (`/api/v1/devices`, `/api/v1/admin/settings/remote-access`). */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type RemoteAccessCarrierMode = "none" | "direct" | "proxy" | "relay";
export type DeviceKind = "phone" | "browser" | "desktop";
export type DeviceAuthKind = "ed25519" | "webauthn_es256";
export type DeviceScope = "read" | "message" | "operate";
export type OwnerDeviceStatus = "active" | "revoked";
export type DeviceEnrollmentStatus =
  | "issued"
  | "claimed"
  | "approved"
  | "refused"
  | "expired";

export type RemoteAccessPolicy = {
  enabled: boolean;
  carrierMode: RemoteAccessCarrierMode;
  publicUrl: string | null;
  relayUrl: string | null;
  policyRevision: number;
  updatedAt: number;
};

export type OwnerDevice = {
  deviceId: string;
  label: string;
  deviceKind: DeviceKind;
  authKind: DeviceAuthKind;
  publicKeySpkiB64: string;
  publicKeyFingerprint: string;
  credentialId: string | null;
  keyEpoch: number;
  status: OwnerDeviceStatus;
  scopes: DeviceScope[];
  createdAt: number;
  approvedAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
  revokedReason: string | null;
};

export type DeviceEnrollment = {
  enrollmentId: string;
  confirmationCode: string;
  label: string | null;
  deviceKind: DeviceKind | null;
  authKind: DeviceAuthKind | null;
  publicKeyFingerprint: string | null;
  credentialId: string | null;
  status: DeviceEnrollmentStatus;
  expiresAt: number;
  createdAt: number;
  claimedAt: number | null;
  resolvedAt: number | null;
  approvedDeviceId: string | null;
};

export type EnrollmentQrPayload = {
  version: number;
  nodeId: string;
  keyEpoch: number;
  signingFingerprint: string;
  publicKeySpkiB64: string;
  enrollmentId: string;
  pairingCode: string;
  confirmationCode: string;
  expiresAt: number;
  publicUrl: string | null;
  nodeSignature: string;
};

export type DevicesOverview = {
  nodeId: string;
  keyEpoch: number;
  signingFingerprint: string;
  publicKeySpkiB64: string;
  remoteAccess: RemoteAccessPolicy;
  devices: OwnerDevice[];
  enrollments: DeviceEnrollment[];
};

export type IssuedEnrollment = {
  enrollmentId: string;
  pairingCode: string;
  confirmationCode: string;
  expiresAt: number;
  createdAt: number;
  qrPayload: EnrollmentQrPayload;
};

export type ApproveEnrollmentResult = {
  ok: boolean;
  device: OwnerDevice;
  grants: DeviceScope[];
};

export type RefuseEnrollmentResult = {
  ok: boolean;
  enrollmentId: string;
  status: "refused";
};

export type UpdateDeviceGrantsResult = {
  ok: boolean;
  deviceId: string;
  scopes: DeviceScope[];
};

export type RevokeDeviceResult = {
  ok: boolean;
  deviceId: string;
  status: "revoked";
  revokedSessions: number;
  policyRevision: number;
};

export type RemoteAccessSettingsResult = RemoteAccessPolicy & {
  nodeId: string;
  keyEpoch: number;
  signingFingerprint: string;
};

export type DevicesBackend = {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
};

export function formatDeviceError(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Could not complete device request.";
  const cleaned = raw
    .replace(/^Error invoking remote method\s+['"][^'"]+['"]:\s*/i, "")
    .replace(/^(?:Error|PluginCommandError):\s*/i, "")
    .replace(/^nexus\.[a-z_]+(?:\([^)]*\))?:\s*/i, "")
    .trim();
  return cleaned || "Could not complete device request.";
}

export function formatAuthKindLabel(authKind: DeviceAuthKind | null | undefined): string {
  if (authKind === "webauthn_es256") return "WebAuthn ES256";
  if (authKind === "ed25519") return "Ed25519";
  return "Device key";
}

export function formatDeviceKindLabel(deviceKind: DeviceKind | null | undefined): string {
  if (deviceKind === "phone") return "Phone";
  if (deviceKind === "browser") return "Browser";
  if (deviceKind === "desktop") return "Desktop";
  return "Device";
}

export function formatRelativeTimestamp(
  timestamp: number | null | undefined,
  now = Date.now(),
): string | null {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) {
    return null;
  }
  const deltaSec = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (deltaSec < 10) return "just now";
  if (deltaSec < 60) return `${deltaSec}s ago`;
  const mins = Math.floor(deltaSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  try {
    return new Date(timestamp).toLocaleDateString(undefined, {
      day: "numeric",
      month: "short",
    });
  } catch {
    return `${days}d ago`;
  }
}

export function formatCountdownMmSs(expiresAt: number, now = Date.now()): string {
  const remainingSec = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function gatewayScope(gatewayUrl?: string | null): Record<string, unknown> {
  const clean = gatewayUrl?.trim();
  return clean ? { expectedGatewayUrl: clean } : {};
}

export function createDevicesApi(
  backend: DevicesBackend,
  gatewayUrl?: string | null,
) {
  const scope = gatewayScope(gatewayUrl);
  return {
    getOverview: () =>
      backend.invoke<DevicesOverview>("devices_overview", scope),
    issueEnrollment: (input?: { ttlMs?: number }) =>
      backend.invoke<IssuedEnrollment>("device_issue_enrollment", {
        ...scope,
        ...(input?.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      }),
    approveEnrollment: (enrollmentId: string, confirmationCode: string) =>
      backend.invoke<ApproveEnrollmentResult>("device_approve_enrollment", {
        ...scope,
        enrollmentId,
        confirmationCode,
      }),
    refuseEnrollment: (enrollmentId: string, reason?: string) =>
      backend.invoke<RefuseEnrollmentResult>("device_refuse_enrollment", {
        ...scope,
        enrollmentId,
        ...(reason !== undefined ? { reason } : {}),
      }),
    updateDeviceGrants: (deviceId: string, scopes: DeviceScope[]) =>
      backend.invoke<UpdateDeviceGrantsResult>("device_update_grants", {
        ...scope,
        deviceId,
        scopes,
      }),
    revokeDevice: (deviceId: string, reason?: string) =>
      backend.invoke<RevokeDeviceResult>("device_revoke", {
        ...scope,
        deviceId,
        ...(reason !== undefined ? { reason } : {}),
      }),
    getRemoteAccess: () =>
      backend.invoke<RemoteAccessSettingsResult>("remote_access_get", scope),
    updateRemoteAccess: (input: {
      enabled: boolean;
      carrierMode?: RemoteAccessCarrierMode;
      publicUrl?: string | null;
      relayUrl?: string | null;
    }) =>
      backend.invoke<RemoteAccessSettingsResult>("remote_access_update", {
        ...scope,
        ...input,
      }),
  };
}

export type DevicesApi = ReturnType<typeof createDevicesApi>;

export type DevicesOverviewState = {
  scopeId: string;
  overview: DevicesOverview | null;
  loading: boolean;
  error: string | null;
  ready: boolean;
};

function emptyDevicesState(
  scopeId: string,
  loading: boolean,
  error: string | null = null,
): DevicesOverviewState {
  return {
    scopeId,
    overview: null,
    loading,
    error,
    ready: false,
  };
}

function fenceDevicesApi(
  rawApi: DevicesApi,
  isCurrent: () => boolean,
  isReady: () => boolean,
): DevicesApi {
  const guardRead = <Args extends unknown[], Result>(
    fn: (...args: Args) => Promise<Result>,
  ): ((...args: Args) => Promise<Result>) => {
    return async (...args: Args): Promise<Result> => {
      if (!isCurrent()) {
        throw new Error("Devices scope changed; request cancelled");
      }
      const result = await fn(...args);
      if (!isCurrent()) {
        throw new Error("Devices scope changed; discard stale result");
      }
      return result;
    };
  };
  const guardMutation = <Args extends unknown[], Result>(
    fn: (...args: Args) => Promise<Result>,
  ): ((...args: Args) => Promise<Result>) => {
    return async (...args: Args): Promise<Result> => {
      if (!isCurrent()) {
        throw new Error("Devices scope changed; request cancelled");
      }
      if (!isReady()) {
        throw new Error("Devices scope is not ready; mutation refused");
      }
      const result = await fn(...args);
      if (!isCurrent()) {
        throw new Error("Devices scope changed; discard stale result");
      }
      return result;
    };
  };
  return {
    getOverview: guardRead(rawApi.getOverview),
    issueEnrollment: guardMutation(rawApi.issueEnrollment),
    approveEnrollment: guardMutation(rawApi.approveEnrollment),
    refuseEnrollment: guardMutation(rawApi.refuseEnrollment),
    updateDeviceGrants: guardMutation(rawApi.updateDeviceGrants),
    revokeDevice: guardMutation(rawApi.revokeDevice),
    getRemoteAccess: guardRead(rawApi.getRemoteAccess),
    updateRemoteAccess: guardMutation(rawApi.updateRemoteAccess),
  };
}

export function useDevicesOverview(
  backend: DevicesBackend,
  gatewayUrl?: string | null,
  scopeKey?: string | null,
) {
  const cleanGateway = gatewayUrl?.trim() || null;
  const cleanScope = scopeKey?.trim() || "";
  const currentScopeId = `${cleanGateway ?? ""}\x1f${cleanScope}`;
  const [state, setState] = useState<DevicesOverviewState>(() =>
    emptyDevicesState(currentScopeId, Boolean(cleanGateway)),
  );
  const visibleState =
    state.scopeId === currentScopeId
      ? state
      : emptyDevicesState(currentScopeId, Boolean(cleanGateway));

  const epochRef = useRef(0);
  const mountedRef = useRef(true);
  const activeScopeRef = useRef(currentScopeId);
  activeScopeRef.current = currentScopeId;
  const readyScopeRef = useRef<string | null>(
    visibleState.ready ? visibleState.scopeId : null,
  );
  readyScopeRef.current = visibleState.ready ? visibleState.scopeId : null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async (): Promise<DevicesOverview | null> => {
    const requestScopeId = currentScopeId;
    if (!cleanGateway) {
      readyScopeRef.current = null;
      setState(emptyDevicesState(requestScopeId, false, null));
      return null;
    }
    const requestEpoch = ++epochRef.current;
    setState((prev) =>
      prev.scopeId === requestScopeId
        ? { ...prev, loading: true, error: null }
        : emptyDevicesState(requestScopeId, true),
    );
    const rawApi = createDevicesApi(backend, cleanGateway);
    try {
      const overview = await rawApi.getOverview();
      if (
        !mountedRef.current ||
        epochRef.current !== requestEpoch ||
        activeScopeRef.current !== requestScopeId
      ) {
        return null;
      }
      readyScopeRef.current = requestScopeId;
      setState({
        scopeId: requestScopeId,
        overview,
        loading: false,
        error: null,
        ready: true,
      });
      return overview;
    } catch (error) {
      if (
        !mountedRef.current ||
        epochRef.current !== requestEpoch ||
        activeScopeRef.current !== requestScopeId
      ) {
        return null;
      }
      readyScopeRef.current = null;
      setState({
        scopeId: requestScopeId,
        overview: null,
        loading: false,
        error: formatDeviceError(error),
        ready: false,
      });
      return null;
    }
  }, [backend, cleanGateway, currentScopeId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const api = useMemo(() => {
    const rawApi = createDevicesApi(backend, cleanGateway);
    return fenceDevicesApi(
      rawApi,
      () => mountedRef.current && activeScopeRef.current === currentScopeId,
      () => readyScopeRef.current === currentScopeId,
    );
  }, [backend, cleanGateway, currentScopeId]);

  return {
    ...visibleState,
    api,
    refresh,
  };
}
