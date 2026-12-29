/** Typed client + React hooks for owner devices & remote access (`/api/v1/devices`, `/api/v1/admin/settings/remote-access`). */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isBridgeOnlyAuthority } from "./bridgeAgents";
import { DEFAULT_REVOKE_SCOPE } from "./ownerAuthPolicy";

export type RemoteAccessCarrierMode = "none" | "direct" | "proxy" | "relay";
export type DeviceKind = "phone" | "browser" | "desktop";
export type DeviceAuthKind = "ed25519" | "webauthn_es256";
export type DeviceScope = "read" | "message" | "operate";
export type OwnerDeviceRole = "owner" | "device";
export type RevokeScope = "everywhere" | "local";
export type OwnerDeviceStatus = "active" | "revoked";
export type DeviceEnrollmentStatus =
  | "issued"
  | "claimed"
  | "approved"
  | "refused"
  | "expired";

export type TunnelConnectionState =
  | "disabled"
  | "connecting"
  | "connected"
  | "error";

export type TunnelStatus = {
  state: TunnelConnectionState;
  publicUrl: string | null;
  relayUrl: string | null;
  lastError: string | null;
  connectedAt: string | null;
};

/** Phone pairing capability (batch6). Omitted by Gateways that can't pair phones yet. */
export type RemoteAccessPairing = {
  sharedPasskeyDomain: string | null;
  relayBlind: boolean;
  ready: boolean;
};

export type RemoteAccessPolicy = {
  enabled: boolean;
  carrierMode: RemoteAccessCarrierMode;
  publicUrl: string | null;
  relayUrl: string | null;
  policyRevision: number;
  updatedAt: number;
  /** Relay the Gateway uses when none is set. Older Gateways omit it. */
  defaultRelayUrl?: string | null;
  /** Address phones and browsers use, worked out by the Gateway. */
  effectivePublicUrl?: string | null;
  tunnelStatus?: TunnelStatus | null;
  pairing?: RemoteAccessPairing | null;
  relayConsentAt?: number | null;
  relayConsentHost?: string | null;
};

/**
 * Pairing issues a code and enrols a passkey only when the Gateway says it is
 * ready and pairs through the relay-blind tunnel. The Gateway's `ready` owns the
 * relay-domain rule (it requires the shared passkey domain in relay mode);
 * sharedPasskeyDomain is null for an own domain, which is fine.
 */
export const REMOTE_ACCESS_POLL_INTERVAL_MS = 2_000;
export const REMOTE_ACCESS_POLL_MAX_ATTEMPTS = 15;

export function shouldPollRemoteAccessReadiness(
  overview: Pick<DevicesOverview, "remoteAccess"> | null | undefined,
): boolean {
  const ra = overview?.remoteAccess;
  if (!ra?.enabled) return false;
  const tunnelState = ra.tunnelStatus?.state ?? null;
  if (tunnelState === "connecting") return true;
  if (
    ra.carrierMode === "relay" &&
    tunnelState === "connected" &&
    ra.pairing != null &&
    ra.pairing.ready === false
  ) {
    return true;
  }
  return false;
}

export function pairingSupported(
  overview: { remoteAccess?: Pick<RemoteAccessPolicy, "pairing"> | null } | null | undefined,
): boolean {
  const pairing = overview?.remoteAccess?.pairing;
  return pairing?.ready === true && pairing?.relayBlind === true;
}

export function prefillRelayUrl(
  policy: Pick<RemoteAccessPolicy, "relayUrl" | "defaultRelayUrl"> | null | undefined,
): string {
  return (
    policy?.relayUrl?.trim() ||
    policy?.defaultRelayUrl?.trim() ||
    ""
  );
}

export function reachableAddress(
  policy: Pick<RemoteAccessPolicy, "effectivePublicUrl" | "publicUrl"> | null | undefined,
): string | null {
  return policy?.effectivePublicUrl?.trim() || policy?.publicUrl?.trim() || null;
}

/** Host part of a URL for display ("https://node.egregorelabs.io" -> "node.egregorelabs.io"). */
export function displayHost(url: string | null | undefined): string {
  const raw = url?.trim() ?? "";
  if (!raw) return "";
  if (isBridgeOnlyAuthority(raw)) return "this computer";
  try {
    return new URL(raw).host || raw;
  } catch {
    return raw.replace(/^[a-z]+:\/\//i, "").replace(/\/+$/, "");
  }
}

export type OwnerDevice = {
  deviceId: string;
  label: string;
  deviceKind: DeviceKind;
  authKind: DeviceAuthKind;
  publicKeySpkiB64: string;
  publicKeyFingerprint: string;
  credentialId: string | null;
  keyEpoch: number;
  role?: OwnerDeviceRole | null;
  ownerName?: string | null;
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

/** Result of revoking owner passkeys: "Revoke everywhere" revokes all of them (the Gateway's
 *  POST /api/v1/devices/owner/revoke); removing one passkey is reported the same way. */
export type OwnerPasskeyRevokeResult = {
  ok: boolean;
  status: "revoked";
  scope: RevokeScope;
  revokedDeviceIds: string[];
  revokedCount: number;
  revokedSessions: number;
  policyRevision: number;
};

export type RemoteAccessSettingsResult = RemoteAccessPolicy & {
  nodeId: string;
  keyEpoch: number;
  signingFingerprint: string;
};

export type OwnerAuthState = {
  ownerEnrolled: boolean;
  ownerName: string | null;
  webAuthnRpId: string | null;
  remoteAccessEnabled: boolean;
  directLoopback: boolean;
  principalType: string | null;
  nodeId: string;
  keyEpoch: number;
  localOperatorName: string | null;
};

export type OwnerSignupChallengeResult = {
  challengeId: string;
  challengeB64: string;
  rpId: string;
  nodeId: string;
  keyEpoch: number;
};

export type OwnerPasskeyAssertion = {
  authenticatorDataB64: string;
  clientDataJSONB64: string;
  signatureB64: string;
  type?: "webauthn.create" | "webauthn.get";
};

export type OwnerSignupRegisterResult = {
  ok: boolean;
  ownerEnrolled: boolean;
  ownerName: string | null;
  device: OwnerDevice;
};

export type DevicesBackend = {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
};

const PLAIN_DEVICE_ERRORS: Record<string, string> = {
  invalid_carrier_mode: "That way of reaching this machine isn't supported.",
  invalid_device_scope: "That access level isn't supported.",
  invalid_pairing_code: "That pairing code isn't valid.",
  pairing_code_already_used: "That pairing code was already used. Start again for a new one.",
  pairing_code_expired: "The code expired. Start again for a new one.",
  enrollment_expired: "The code expired. Start again for a new one.",
  enrollment_not_found: "This pairing request is gone. Start again.",
  enrollment_not_claimed: "This request changed while you were looking. Check it again.",
  confirmation_code_required: "The match code is missing. Start again.",
  confirmation_code_mismatch: "The codes don't match. Don't approve this device.",
  device_not_found: "This device is no longer known to Nexus.",
  device_revoked: "This device was already removed.",
  device_not_active: "This device was already removed.",
  device_authority_sync_failed:
    "Saved here, but Nexus didn't confirm the change. Try again.",
  remote_access_disabled: "Remote access is off.",
  forbidden: "Lens isn't allowed to manage devices on this Gateway.",
  unauthorized: "Lens isn't signed in to this Gateway.",
  not_found: "This Gateway doesn't support devices yet.",
  internal_error: "The Gateway hit a problem. Try again.",
};

function remoteAccessUrlError(message: string): string {
  const relay = /relayUrl/i.test(message);
  if (/must use one of/i.test(message)) {
    return relay
      ? "Start the relay address with https:// or wss://"
      : "Start the address with https://";
  }
  if (/credentials/i.test(message)) {
    return "Leave the user name and password out of the address.";
  }
  return "That isn't a web address.";
}

function sentenceCase(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return trimmed;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/** Turn a device/remote-access failure into plain words, never a raw "[code] ..." string. */
export function formatDeviceError(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const cleaned = raw
    .replace(/^Error invoking remote method\s+['"][^'"]+['"]:\s*/i, "")
    .replace(/^(?:Error|PluginCommandError):\s*/i, "")
    .replace(/^nexus\.[a-z_]+(?:\([^)]*\))?:\s*/i, "")
    .trim();
  if (!cleaned) return "Something went wrong. Try again.";
  if (/^Devices scope (?:changed|is not ready)/i.test(cleaned)) {
    return "The Gateway changed while this was running. Try again.";
  }
  const coded = /^\[([a-z0-9_]+)\]\s*(.*)$/i.exec(cleaned);
  if (!coded) return sentenceCase(cleaned);
  const code = coded[1]!.toLowerCase();
  const message = coded[2] ?? "";
  if (code === "invalid_remote_access_url") return remoteAccessUrlError(message);
  return PLAIN_DEVICE_ERRORS[code] ?? (sentenceCase(message) || "Something went wrong. Try again.");
}

/** Plain words for a relay tunnel's lastError. */
export function formatTunnelError(lastError: string | null | undefined): string {
  const raw = lastError?.trim() ?? "";
  if (!raw) return "Couldn't reach the relay.";
  if (/mismatched publicUrl/i.test(raw)) {
    return "Couldn't reach the relay: it answered with a different address.";
  }
  if (/^tunnel closed/i.test(raw)) return "Couldn't reach the relay: it closed the connection.";
  return `Couldn't reach the relay: ${raw}`;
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
    approveEnrollment: (
      enrollmentId: string,
      confirmationCode: string,
      opts?: { role?: OwnerDeviceRole; ownerName?: string },
    ) =>
      backend.invoke<ApproveEnrollmentResult>("device_approve_enrollment", {
        ...scope,
        enrollmentId,
        confirmationCode,
        ...(opts?.role !== undefined ? { role: opts.role } : {}),
        ...(opts?.ownerName !== undefined ? { ownerName: opts.ownerName } : {}),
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
      relayConsentAccepted?: boolean;
    }) =>
      backend.invoke<RemoteAccessSettingsResult>("remote_access_update", {
        ...scope,
        ...input,
      }),
    getOwnerAuthState: () =>
      backend.invoke<OwnerAuthState>("owner_auth_state", scope),
    ownerSignupChallenge: (input?: { ownerName?: string }) =>
      backend.invoke<OwnerSignupChallengeResult>("owner_signup_challenge", {
        ...scope,
        ...(input?.ownerName !== undefined ? { ownerName: input.ownerName } : {}),
      }),
    ownerSignupRegister: (input: {
      challengeId: string;
      ownerName: string;
      label: string;
      deviceKind: DeviceKind;
      authKind: DeviceAuthKind;
      publicKeySpkiB64: string;
      credentialId: string;
      proofAssertion: OwnerPasskeyAssertion;
    }) =>
      backend.invoke<OwnerSignupRegisterResult>("owner_signup_register", {
        ...scope,
        ...input,
      }),
    revokeOwnerPasskey: (input: {
      deviceId?: string;
      scope?: RevokeScope;
      reason?: string;
    }) =>
      backend.invoke<OwnerPasskeyRevokeResult>("owner_passkey_revoke", {
        ...scope,
        scope: input.scope ?? DEFAULT_REVOKE_SCOPE,
        ...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      }),
  };
}

export type DevicesApi = ReturnType<typeof createDevicesApi>;

export type DevicesOverviewState = {
  scopeId: string;
  overview: DevicesOverview | null;
  ownerAuth: OwnerAuthState | null;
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
    ownerAuth: null,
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
    getOwnerAuthState: guardRead(rawApi.getOwnerAuthState),
    ownerSignupChallenge: guardMutation(rawApi.ownerSignupChallenge),
    ownerSignupRegister: guardMutation(rawApi.ownerSignupRegister),
    revokeOwnerPasskey: guardMutation(rawApi.revokeOwnerPasskey),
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

  const pollAttemptsRef = useRef<{ key: string; count: number }>({ key: "", count: 0 });
  const activeManualEpochRef = useRef<number | null>(null);

  const refresh = useCallback(async (opts?: { silent?: boolean }): Promise<DevicesOverview | null> => {
    const silent = opts?.silent === true;
    const requestScopeId = currentScopeId;
    if (!cleanGateway) {
      activeManualEpochRef.current = null;
      readyScopeRef.current = null;
      setState(emptyDevicesState(requestScopeId, false, null));
      return null;
    }
    if (silent && activeManualEpochRef.current !== null && activeManualEpochRef.current === epochRef.current) {
      return null;
    }
    const requestEpoch = ++epochRef.current;
    if (!silent) {
      pollAttemptsRef.current.count = 0;
      activeManualEpochRef.current = requestEpoch;
    }
    if (!silent) {
      setState((prev) =>
        prev.scopeId === requestScopeId
          ? { ...prev, loading: true, error: null }
          : emptyDevicesState(requestScopeId, true),
      );
    }
    const rawApi = createDevicesApi(backend, cleanGateway);
    try {
      const [overviewRes, ownerAuthRes] = await Promise.allSettled([
        rawApi.getOverview(),
        rawApi.getOwnerAuthState(),
      ]);
      if (overviewRes.status === "rejected") {
        throw overviewRes.reason;
      }
      const overview = overviewRes.value;
      const ownerAuth =
        ownerAuthRes.status === "fulfilled" &&
        ownerAuthRes.value &&
        typeof ownerAuthRes.value.ownerEnrolled === "boolean"
          ? ownerAuthRes.value
          : null;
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
        ownerAuth,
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
      if (silent) {
        return null;
      }
      readyScopeRef.current = null;
      setState({
        scopeId: requestScopeId,
        overview: null,
        ownerAuth: null,
        loading: false,
        error: formatDeviceError(error),
        ready: false,
      });
      return null;
    } finally {
      if (!silent && activeManualEpochRef.current === requestEpoch) {
        activeManualEpochRef.current = null;
      }
    }
  }, [backend, cleanGateway, currentScopeId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const pollKey = `${currentScopeId}\x1f${visibleState.overview?.remoteAccess.policyRevision ?? ""}\x1f${visibleState.overview?.remoteAccess.carrierMode ?? ""}\x1f${visibleState.overview?.remoteAccess.relayUrl ?? ""}`;
  const readinessPending = shouldPollRemoteAccessReadiness(visibleState.overview);
  const needsReadinessPoll =
    Boolean(cleanGateway) &&
    visibleState.ready &&
    !visibleState.loading &&
    readinessPending;

  useEffect(() => {
    if (pollAttemptsRef.current.key !== pollKey) {
      pollAttemptsRef.current = { key: pollKey, count: 0 };
    }
    if (!readinessPending) {
      pollAttemptsRef.current.count = 0;
      return;
    }
    if (!needsReadinessPoll) {
      return;
    }
    if (pollAttemptsRef.current.count >= REMOTE_ACCESS_POLL_MAX_ATTEMPTS) {
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      if (
        cancelled ||
        (activeManualEpochRef.current !== null && activeManualEpochRef.current === epochRef.current)
      ) {
        return;
      }
      pollAttemptsRef.current.count += 1;
      void refresh({ silent: true });
    }, REMOTE_ACCESS_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [needsReadinessPoll, readinessPending, pollKey, visibleState.overview, refresh]);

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
