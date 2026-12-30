/**
 * Separated side-effect commands for Settings > Machines and Devices.
 *
 * Every mutation routes through the typed `createDevicesApi` /
 * `createPeerLinksApi` clients and signals the per-kind stores via
 * `notifyDevicesChanged` / `notifyPeerLinksChanged` so all mounted views update
 * immediately without polling.
 *
 * Security invariants:
 * - Approving a pending device that requires narrower grants revokes the device
 *   immediately if setting grants fails; if rollback also fails, throws a
 *   structured `DeviceApprovalRollbackError` naming the active device and its
 *   current scopes so the UI offers immediate removal.
 * - Turning on the Egregore relay requires an explicit `relayConsentAccepted: true`
 *   passed from the operator's confirmation.
 * - Error messages returned to the UI are always sanitized via `withoutSecrets` /
 *   `accountErrorText` so invite codes, tokens, and query strings never leak.
 */

import { accountErrorText, withoutSecrets } from "./accountSignIn";
import {
  createDevicesApi,
  type ApproveEnrollmentResult,
  type DeviceScope,
  type IssuedEnrollment,
  type RemoteAccessCarrierMode,
} from "./devicesApi";
import { notifyDevicesChanged } from "./devicesStore";
import {
  createPeerLinksApi,
  notifyPeerLinksChanged,
  type PeerInviteCreateResult,
  type PeerInvitePreviewResult,
  type PeerLinkMode,
} from "./linksApi";
import type { NexusMember } from "./model";
import { OPT_IN_EGREGORE_RELAY_URL } from "./ownerAuthPolicy";
import type { ReachWayKind } from "./machinesDevicesModel";
import type { NexusUi } from "./runtime";

export class DeviceApprovalRollbackError extends Error {
  readonly kind: "rolled_back" | "left_active_wider_rights" | "missing_device_id";
  readonly deviceId: string;
  readonly grantedScopes: readonly DeviceScope[];

  constructor(
    kind: "rolled_back" | "left_active_wider_rights" | "missing_device_id",
    deviceId: string,
    grantedScopes: readonly DeviceScope[],
    message: string,
  ) {
    super(message);
    this.name = "DeviceApprovalRollbackError";
    this.kind = kind;
    this.deviceId = deviceId;
    this.grantedScopes = grantedScopes;
  }
}

export const LOCAL_GATEWAY_NEEDED_MESSAGE =
  "Start the local Gateway to manage paired devices and link other computers or phones.";

const REACH_AUTH_OR_SOURCE_PATTERN =
  /\b40[13]\b|not logged in|unauthorized|forbidden|operator key|local human admin|permission denied|no longer matches|scope changed|authority changed|operator changed|source changed|gateway changed|captured gateway/i;

const LOCAL_GATEWAY_UNAVAILABLE_PATTERN =
  /start the local gateway to use this feature|nexus gateway not configured|no healthy nexus gateway|local gateway is unavailable/i;

function rawReachErrorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    try {
      return JSON.stringify(error);
    } catch {
      return "";
    }
  }
  return "";
}

/** True only when the local Gateway itself is not running/configured — never for auth or wrong-source errors. */
export function isLocalGatewayUnavailableError(error: unknown): boolean {
  const raw = rawReachErrorText(error);
  if (!raw || REACH_AUTH_OR_SOURCE_PATTERN.test(raw)) return false;
  return LOCAL_GATEWAY_UNAVAILABLE_PATTERN.test(raw);
}

export function isRelayConsentRequiredError(error: unknown): boolean {
  return /relay_consent_required|relayConsentAccepted/i.test(rawReachErrorText(error));
}

const RAW_CODE_OR_FIELD_PATTERNS: readonly RegExp[] = [
  /validation error|input_type=|Traceback|pydantic/i,
  /\[[A-Za-z][A-Za-z0-9_.:-]*\]/,
  /\b(?:relayConsentAccepted|relayConsentAt|relayConsentHost|carrierMode|relayUrl|publicUrl|effectivePublicUrl|policyRevision|enrollmentId|deviceId|ownerName|confirmationCode|inviteCode|inviteId|peerNode|sharedThreads)\b/,
  /\b[a-z]+[A-Z][A-Za-z0-9]*\s*=/,
  /\b[a-z]+_[a-z0-9]+_[a-z0-9_]+\b/,
];

export function sanitizeReachError(
  error: unknown,
  fallback = "Could not complete that action. Try again.",
): string {
  if (isRelayConsentRequiredError(error)) {
    return "Confirm that you want to use the Egregore relay before turning it on.";
  }
  if (isLocalGatewayUnavailableError(error)) {
    return LOCAL_GATEWAY_NEEDED_MESSAGE;
  }
  const cleaned = accountErrorText(error, fallback);
  if (/relay_url_required|\brelayUrl\b/i.test(cleaned)) {
    return "Enter a relay address before turning on relay mode.";
  }
  if (/public_url_required|\bpublicUrl\b/i.test(cleaned)) {
    return "Enter an address before turning on remote access.";
  }
  // Never expose raw error codes, protocol field names, or stack traces on the page.
  const withoutHidden = cleaned.replace(/\[hidden\]/gi, "");
  if (RAW_CODE_OR_FIELD_PATTERNS.some((pattern) => pattern.test(withoutHidden))) {
    return fallback;
  }
  return withoutSecrets(
    cleaned.replace(
      /\b(?:inv|nxs|enr|tok|pair)_[A-Za-z0-9_-]{6,}\b/gi,
      "[hidden]",
    ),
  );
}

function activeGatewayUrl(ui: NexusUi): string {
  const snap = ui.store.getSnapshot();
  if (!snap.status?.connected || snap.gatewayOffline) {
    throw new Error("Nexus is offline.");
  }
  const url = snap.status.gatewayUrl?.trim() ?? "";
  if (snap.status.recordingMode === "bridge" || url === "bridge://local") {
    const proven = snap.status.localGatewayUrl?.trim() ?? "";
    if (!proven || proven === "bridge://local") {
      throw new Error(LOCAL_GATEWAY_NEEDED_MESSAGE);
    }
    return proven;
  }
  if (!url) {
    throw new Error("Nexus is offline.");
  }
  return url;
}

function devicesApiFor(ui: NexusUi) {
  return createDevicesApi(ui.ctx.backend, activeGatewayUrl(ui));
}

function linksApiFor(ui: NexusUi) {
  return createPeerLinksApi(ui.ctx.backend, activeGatewayUrl(ui));
}

export async function toggleRemoteAccessCommand(
  ui: NexusUi,
  enabled: boolean,
): Promise<void> {
  await devicesApiFor(ui).updateRemoteAccess({ enabled });
  notifyDevicesChanged();
}

export type SaveRemoteAccessWayInput = Readonly<{
  way: ReachWayKind;
  address: string;
  /** Whether the way in should remain enabled; matches today's remote-access policy editor. */
  enabled?: boolean;
  /** Must be explicitly true from the operator's confirmation when choosing the Egregore relay. */
  relayConsentAccepted?: boolean;
}>;

export async function saveRemoteAccessWayCommand(
  ui: NexusUi,
  input: SaveRemoteAccessWayInput,
): Promise<void> {
  const { way, address, enabled = true, relayConsentAccepted = false } = input;
  const trimmed = address.trim();
  let payload: {
    enabled: boolean;
    carrierMode: RemoteAccessCarrierMode;
    publicUrl?: string | null;
    relayUrl?: string | null;
    relayConsentAccepted?: boolean;
  };
  if (way === "none") {
    // Matches today's remote access policy editor: clears public/relay URLs
    // while keeping the operator's chosen enabled state.
    payload = { enabled, carrierMode: "direct", publicUrl: null, relayUrl: null };
  } else if (way === "egregore_relay") {
    if (relayConsentAccepted !== true) {
      throw new Error(
        "Confirm that you understand what the Egregore relay sees before turning it on.",
      );
    }
    payload = {
      enabled,
      carrierMode: "relay",
      publicUrl: null,
      relayUrl: OPT_IN_EGREGORE_RELAY_URL,
      relayConsentAccepted: true,
    };
  } else if (way === "self_hosted_relay") {
    if (!/^(https?|wss?):\/\/\S+$/i.test(trimmed)) {
      throw new Error("Start the relay address with https:// or wss://");
    }
    payload = {
      enabled,
      carrierMode: "relay",
      publicUrl: null,
      relayUrl: trimmed,
      ...(relayConsentAccepted ? { relayConsentAccepted: true } : {}),
    };
  } else if (way === "proxy") {
    if (!/^https?:\/\/\S+$/i.test(trimmed)) {
      throw new Error("Start the address with https://");
    }
    payload = { enabled, carrierMode: "proxy", publicUrl: trimmed };
  } else {
    if (!/^https?:\/\/\S+$/i.test(trimmed)) {
      throw new Error("Start the address with https://");
    }
    payload = { enabled, carrierMode: "direct", publicUrl: trimmed };
  }
  await devicesApiFor(ui).updateRemoteAccess(payload);
  notifyDevicesChanged();
}

export async function updateDeviceScopesCommand(
  ui: NexusUi,
  deviceId: string,
  scopes: DeviceScope[],
): Promise<void> {
  await devicesApiFor(ui).updateDeviceGrants(deviceId, scopes);
  notifyDevicesChanged();
}

export async function revokeDeviceCommand(
  ui: NexusUi,
  deviceId: string,
): Promise<void> {
  await devicesApiFor(ui).revokeDevice(deviceId);
  notifyDevicesChanged();
}

function formatScopesList(scopes: readonly DeviceScope[]): string {
  if (scopes.length === 0) return "default access";
  return scopes.join(", ");
}

export async function approvePendingDeviceCommand(
  ui: NexusUi,
  enrollmentId: string,
  confirmationCode: string,
  scopes: DeviceScope[],
): Promise<void> {
  const api = devicesApiFor(ui);
  const approved = await api.approveEnrollment(enrollmentId, confirmationCode);
  const deviceId = approved.device?.deviceId?.trim();
  if (!deviceId) {
    notifyDevicesChanged();
    throw new DeviceApprovalRollbackError(
      "missing_device_id",
      "",
      approved.device?.scopes ?? [],
      "Could not set the device's rights because Nexus did not return its ID. The device may be connected with wider rights — check the Devices list to narrow or remove it.",
    );
  }
  try {
    await api.updateDeviceGrants(deviceId, scopes);
  } catch {
    const grantedScopes = approved.device?.scopes ?? [];
    try {
      await api.revokeDevice(deviceId);
      notifyDevicesChanged();
    } catch {
      notifyDevicesChanged();
      throw new DeviceApprovalRollbackError(
        "left_active_wider_rights",
        deviceId,
        grantedScopes,
        `This device IS connected with wider rights (${formatScopesList(grantedScopes)}), and could not be removed automatically. Remove it now.`,
      );
    }
    throw new DeviceApprovalRollbackError(
      "rolled_back",
      deviceId,
      [],
      "Could not set the device's rights, so it was not let in. The device has to ask again.",
    );
  }
  notifyDevicesChanged();
}

/**
 * Carries over phone passkey owner sign-up (approves the claimed enrollment
 * with `role: "owner"` and the operator's name).
 */
export async function approveOwnerPhoneEnrollmentCommand(
  ui: NexusUi,
  enrollmentId: string,
  confirmationCode: string,
  ownerName: string,
): Promise<ApproveEnrollmentResult> {
  const trimmedName = ownerName.trim() || "Owner";
  const approved = await devicesApiFor(ui).approveEnrollment(
    enrollmentId,
    confirmationCode,
    { role: "owner", ownerName: trimmedName },
  );
  notifyDevicesChanged();
  return approved;
}

export async function declinePendingDeviceCommand(
  ui: NexusUi,
  enrollmentId: string,
): Promise<void> {
  await devicesApiFor(ui).refuseEnrollment(enrollmentId);
  notifyDevicesChanged();
}

export async function issueDeviceEnrollmentCommand(
  ui: NexusUi,
): Promise<IssuedEnrollment> {
  const issued = await devicesApiFor(ui).issueEnrollment();
  notifyDevicesChanged();
  return issued;
}

export async function revokeOwnerPasskeyCommand(
  ui: NexusUi,
  deviceId?: string,
): Promise<void> {
  await devicesApiFor(ui).revokeOwnerPasskey(
    deviceId ? { deviceId, scope: "local" } : { scope: "everywhere" },
  );
  notifyDevicesChanged();
}

/** The other computer has no way to reach this one, so there is nothing to send. */
export class InviteWithoutCodeError extends Error {
  /** The invitation that could not be taken back and may still be active. */
  constructor(readonly leftInviteId: string | null) {
    super(leftInviteId
      ? "The invitation has no code, because the other computer has no address to reach this one. It could not be taken back and may still be active."
      : "No invitation was made: the other computer has no address to reach this one. Enter one below, or open the way in first.");
    this.name = "InviteWithoutCodeError";
  }
}

export async function createPeerInviteCommand(
  ui: NexusUi,
  input: {
    node?: string;
    mode: PeerLinkMode;
    expiresInMs: number;
    publicUrl?: string;
    ownerName?: string;
    visibility?: string;
  },
): Promise<PeerInviteCreateResult> {
  const api = linksApiFor(ui);
  const created = await api.createInvite(input);
  if (!created.inviteCode) {
    // Without an address others can reach there is no code to hand over, and it cannot be asked for later.
    const inviteId = created.invite?.inviteId ?? null;
    const takenBack = inviteId !== null && await api.revokeInvite(inviteId).then(() => true, () => false);
    notifyPeerLinksChanged();
    throw new InviteWithoutCodeError(takenBack ? null : inviteId);
  }
  notifyPeerLinksChanged();
  return created;
}

export async function revokePeerInviteCommand(
  ui: NexusUi,
  inviteId: string,
): Promise<void> {
  await linksApiFor(ui).revokeInvite(inviteId);
  notifyPeerLinksChanged();
}

export async function previewPeerInviteCommand(
  ui: NexusUi,
  inviteCode: string,
): Promise<PeerInvitePreviewResult> {
  return linksApiFor(ui).previewInvite({ inviteCode, probeRemote: true });
}

/** `visibility`: which agents of this computer the other one sees; absent for one's own computer. */
export async function acceptPeerInviteCommand(
  ui: NexusUi,
  inviteCode: string,
  visibility?: string,
): Promise<void> {
  // "all" is what a Nexus without the choice does anyway. Any other choice is never dropped in silence.
  const chosen = visibility && visibility !== "all" ? { visibility } : {};
  // What comes back can repeat the code: only words of our own go further.
  await linksApiFor(ui).acceptInvite({ inviteCode, ...chosen }).catch((error: unknown) => {
    throw new Error("visibility" in chosen && /unrecognized|visibility/i.test(String(error instanceof Error ? error.message : error))
      ? "The computer was not linked: this Nexus cannot limit who is seen yet. Update Nexus, or show all your agents."
      : "The computer was not linked. The code may be used, expired or incomplete, or the other computer cannot be reached.");
  });
  notifyPeerLinksChanged();
}

export async function setPeerVisibilityCommand(ui: NexusUi, node: string, visibility: string): Promise<void> {
  await linksApiFor(ui).setVisibility(node, visibility);
  notifyPeerLinksChanged();
}

export async function linkPeerByTokenCommand(
  ui: NexusUi,
  input: { node: string; url: string; token: string; mode?: PeerLinkMode },
): Promise<void> {
  await linksApiFor(ui).upsertLink(input).catch(() => {
    throw new Error("The computer was not linked. Check the address and the token, and whether the other computer can be reached.");
  });
  notifyPeerLinksChanged();
}

export async function removePeerLinkCommand(
  ui: NexusUi,
  node: string,
): Promise<void> {
  await linksApiFor(ui).removeLink(node);
  notifyPeerLinksChanged();
}

export async function toggleSharedThreadCommand(
  ui: NexusUi,
  node: string,
  thread: string,
  share: boolean,
): Promise<void> {
  const api = linksApiFor(ui);
  if (share) await api.shareThread(node, thread);
  else await api.unshareThread(node, thread);
  notifyPeerLinksChanged();
}

export function openRemoteAgentChatCommand(
  ui: NexusUi,
  member: NexusMember,
): void {
  const node = member.node?.trim();
  const mode = !node || ui.isOwnerRemoteNode?.(node) ? "session" : "dm";
  ui.openConversation(
    mode,
    member.name,
    member.agentId && member.sessionId
      ? {
          agentId: member.agentId,
          sessionId: member.sessionId,
          ...(node ? { node } : {}),
        }
      : undefined,
  );
}
