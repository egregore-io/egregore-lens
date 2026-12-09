import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronRight,
  Clock,
  Copy,
  Eye,
  Globe,
  Info,
  KeyRound,
  Laptop,
  Link2,
  MessageSquare,
  Monitor,
  MoreHorizontal,
  Network,
  Plus,
  RadioTower,
  RefreshCw,
  Server,
  Shield,
  Smartphone,
  X,
} from "lucide-react";
import { Button, IconButton } from "@/ui/design/primitives/controls";
import { Spinner } from "@/ui/design/primitives/display";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Tooltip,
  TooltipProvider,
} from "@/ui/design/primitives/overlays";
import { EmptyState, SectionHeader } from "@/ui/design/patterns";
import { useNexusSnapshot } from "../hooks";
import type { NexusUi } from "../runtime";
import {
  displayHost,
  formatDeviceError,
  formatDeviceKindLabel,
  formatRelativeTimestamp,
  formatTunnelError,
  pairingSupported,
  prefillRelayUrl,
  reachableAddress,
  useDevicesOverview,
  type DeviceScope,
  type DevicesOverview,
  type OwnerDevice,
  type RemoteAccessCarrierMode,
  type RemoteAccessPolicy,
  type RemoteAccessSettingsResult,
} from "../devicesApi";
import {
  DEFAULT_REVOKE_SCOPE,
  MULTI_PASSKEY_OWNER,
  OPT_IN_EGREGORE_RELAY_URL,
  RELAY_CONSENT_DETAIL,
  RELAY_CONSENT_WORDING,
  REQUIRE_SIGNUP_BEFORE_PAIRING,
} from "../ownerAuthPolicy";
import { usePeerLinks } from "../linksApi";
import { DeviceIcon } from "./DeviceIcon";
import { OwnerSignupModal, type PasskeyStepState } from "./OwnerSignupModal";
import { PairDeviceModal } from "./PairDeviceModal";
import { GatewayOfflineMark } from "./StatusBanner";

/** Access shown per device. Operate exists on the wire but is not offered here yet. */
const SHOWN_SCOPES: ReadonlyArray<{ scope: DeviceScope; label: string; Icon: typeof Eye }> = [
  { scope: "read", label: "See agents", Icon: Eye },
  { scope: "message", label: "Message agents", Icon: MessageSquare },
];
const SCOPE_ORDER: DeviceScope[] = ["read", "message", "operate"];

type ReachOptionKind = "none" | "egregore_relay" | "self_hosted_relay" | "proxy" | "direct";
type ThroughKind = "none" | "relay" | "proxy" | "direct";

const REACH_OPTIONS: ReadonlyArray<{
  value: ReachOptionKind;
  label: string;
  hint: string;
  Icon: typeof Globe;
}> = [
  {
    value: "none",
    label: "None",
    hint: "Your network only. Nothing leaves it.",
    Icon: Globe,
  },
  {
    value: "egregore_relay",
    label: "Egregore relay",
    hint: `${displayHost(OPT_IN_EGREGORE_RELAY_URL)} · reach this machine from anywhere`,
    Icon: RadioTower,
  },
  {
    value: "self_hosted_relay",
    label: "Self-hosted relay",
    hint: "Yours or your company's",
    Icon: Server,
  },
  {
    value: "proxy",
    label: "Tunnel",
    hint: "Tailscale, Cloudflare Tunnel, ngrok…",
    Icon: Network,
  },
  {
    value: "direct",
    label: "Your own domain",
    hint: "A reverse proxy you run in front of this machine.",
    Icon: Globe,
  },
];

const EGREGORE_RELAY_HOST = displayHost(OPT_IN_EGREGORE_RELAY_URL);

function shortKey(key: string): string {
  const clean = key.replace(/\s+/g, "");
  return clean.length > 12 ? `${clean.slice(0, 4)}…${clean.slice(-4)}` : clean;
}

function ownerInitial(name: string): string {
  const clean = name.trim();
  return clean ? clean.charAt(0).toUpperCase() : "O";
}

function bufferToBase64(input: ArrayBuffer | Uint8Array): string {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function bufferToBase64Url(input: ArrayBuffer | Uint8Array): string {
  return bufferToBase64(input).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function bufferSourceOf(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function base64UrlToUint8Array(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function reachOptionOf(policy: RemoteAccessPolicy | null | undefined): ReachOptionKind {
  if (!policy) return "none";
  if (policy.carrierMode === "proxy") return "proxy";
  if (policy.carrierMode === "direct" && policy.publicUrl?.trim()) return "direct";
  if (policy.carrierMode === "relay") {
    const url = policy.relayUrl?.trim() || "";
    if (url === OPT_IN_EGREGORE_RELAY_URL) return "egregore_relay";
    if (url) return "self_hosted_relay";
  }
  return "none";
}

function checkAddress(choice: ReachOptionKind, value: string): string | null {
  if (choice === "none" || choice === "egregore_relay") return null;
  const trimmed = value.trim();
  if (!trimmed) {
    return choice === "self_hosted_relay" ? "Enter the relay address." : "Enter the address.";
  }
  if (choice === "self_hosted_relay") {
    return /^(https?|wss?):\/\/\S+$/i.test(trimmed)
      ? null
      : "Start the relay address with https:// or wss://";
  }
  return /^https?:\/\/\S+$/i.test(trimmed) ? null : "Start the address with https://";
}

/** What to send to turn remote access on: default is local-network direct (`relayUrl: null`); preserve explicit opt-ins. */
export function turnOnPayload(policy: RemoteAccessPolicy | null | undefined): {
  enabled: true;
  carrierMode?: RemoteAccessCarrierMode;
  relayUrl?: string | null;
} {
  if (
    policy &&
    (policy.carrierMode === "proxy" || policy.carrierMode === "direct") &&
    policy.publicUrl?.trim()
  ) {
    return { enabled: true };
  }
  if (policy && policy.carrierMode === "relay" && policy.relayUrl?.trim()) {
    return { enabled: true, carrierMode: "relay", relayUrl: policy.relayUrl.trim() };
  }
  return { enabled: true, carrierMode: "direct", relayUrl: null };
}

/**
 * Where phones reach this machine through, as the saved policy says.
 * Defaults to local network ("Your network only", `host: null`) with no hardcoded relay.
 */
export function throughLabel(policy: RemoteAccessPolicy | null | undefined): {
  kind: ThroughKind;
  name: string;
  host: string | null;
  isLocalOnly: boolean;
} {
  const mode = policy?.carrierMode;
  if (mode === "proxy" || (mode === "direct" && policy?.publicUrl?.trim())) {
    const url = policy?.publicUrl?.trim();
    return {
      kind: mode,
      name: mode === "proxy" ? "Tunnel" : "Your own domain",
      host: url ? displayHost(url) : null,
      isLocalOnly: false,
    };
  }
  if (mode === "relay") {
    const url = policy?.relayUrl?.trim() || policy?.defaultRelayUrl?.trim() || "";
    const host = displayHost(url);
    if (host) {
      return {
        kind: "relay",
        name: host === EGREGORE_RELAY_HOST ? "Egregore relay" : "Relay",
        host,
        isLocalOnly: false,
      };
    }
  }
  return {
    kind: "direct",
    name: "Your network only",
    host: null,
    isLocalOnly: true,
  };
}

export type DevicesRemoteAccessViewProps = {
  ui: NexusUi;
  embedded?: boolean;
  onBack: () => void;
  onOpenPeerLinks?: () => void;
};

export function DevicesRemoteAccessView({
  ui,
  embedded = false,
  onBack,
  onOpenPeerLinks,
}: DevicesRemoteAccessViewProps) {
  const snapshot = useNexusSnapshot(ui.store);
  const gatewayUrl = snapshot.status?.connected
    ? snapshot.status.gatewayUrl ?? null
    : null;
  const scopeKey = [
    gatewayUrl ?? "",
    snapshot.sourceEpoch ?? 0,
    snapshot.status?.sourceGeneration?.trim() ?? "",
    snapshot.status?.writeAuthenticated === true ? "1" : "0",
    snapshot.status?.localOperatorName?.trim() ?? "",
    ui.store.cacheAuthority ?? "",
  ].join("\0");

  const { scopeId, overview, ownerAuth, loading, error, ready, api, refresh } =
    useDevicesOverview(ui.ctx.backend, gatewayUrl, scopeKey);
  const peerState = usePeerLinks(ui.ctx.backend, gatewayUrl, scopeKey);

  const expectedScopeId = `${gatewayUrl ?? ""}\x1f${scopeKey}`;
  const scopeReady = Boolean(gatewayUrl) && ready && scopeId === expectedScopeId;

  // Last good overview for this scope: a failed refresh keeps the page on screen
  // (read-only, actions disabled) and says so next to Refresh.
  const [lastGood, setLastGood] = useState<{
    scopeId: string;
    overview: DevicesOverview;
  } | null>(null);
  useEffect(() => {
    if (scopeReady && overview) setLastGood({ scopeId: expectedScopeId, overview });
  }, [scopeReady, overview, expectedScopeId]);
  const shown: DevicesOverview | null =
    scopeReady && overview
      ? overview
      : lastGood?.scopeId === expectedScopeId
        ? lastGood.overview
        : null;

  const [pairModalOpen, setPairModalOpen] = useState(false);
  const [pairReturnFocusTo, setPairReturnFocusTo] = useState<HTMLElement | null>(null);
  const [signupModalOpen, setSignupModalOpen] = useState(false);
  const [signupStep, setSignupStep] = useState<PasskeyStepState>({ kind: "intro" });
  const [signupReturnFocusTo, setSignupReturnFocusTo] = useState<HTMLElement | null>(null);
  const [signupFromPairing, setSignupFromPairing] = useState(false);
  const [confirmRevokeNode, setConfirmRevokeNode] = useState<string | null>(null);
  const [confirmedRemoteAccess, setConfirmedRemoteAccess] = useState<{
    scopeId: string;
    policy: RemoteAccessSettingsResult;
  } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [reachOpen, setReachOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const mountedScopeRef = useRef(expectedScopeId);
  const latestScopeRef = useRef(expectedScopeId);
  latestScopeRef.current = expectedScopeId;

  useEffect(() => {
    if (mountedScopeRef.current === expectedScopeId) return;
    mountedScopeRef.current = expectedScopeId;
    setPairModalOpen(false);
    setPairReturnFocusTo(null);
    setSignupModalOpen(false);
    setSignupReturnFocusTo(null);
    setSignupFromPairing(false);
    setConfirmRevokeNode(null);
    setConfirmedRemoteAccess(null);
    setBusyKey(null);
    setSwitchError(null);
    setRowErrors({});
    setReachOpen(false);
  }, [expectedScopeId]);

  useEffect(() => {
    if (!scopeReady || !overview) return;
    setConfirmedRemoteAccess((prev) =>
      prev?.scopeId === expectedScopeId ? null : prev,
    );
  }, [scopeReady, overview, expectedScopeId]);

  const confirmedPolicy =
    confirmedRemoteAccess?.scopeId === expectedScopeId
      ? confirmedRemoteAccess.policy
      : null;
  const remoteAccess: RemoteAccessPolicy | null =
    scopeReady && overview
      ? overview.remoteAccess
      : confirmedPolicy ?? shown?.remoteAccess ?? null;
  const remoteAccessState: "on" | "off" | "unknown" = remoteAccess
    ? remoteAccess.enabled
      ? "on"
      : "off"
    : "unknown";
  const nodeId = shown?.nodeId ?? confirmedPolicy?.nodeId ?? "";
  const signingFingerprint =
    shown?.signingFingerprint ?? confirmedPolicy?.signingFingerprint ?? "";
  const machineName = peerState.localNode?.trim() || "This computer";

  const activeDevices = useMemo(
    () => (shown ? shown.devices.filter((d) => d.status === "active") : []),
    [shown],
  );
  const ownerPasskeys = useMemo(
    () => activeDevices.filter((d) => d.role === "owner"),
    [activeDevices],
  );
  const nonOwnerDevices = useMemo(
    () => activeDevices.filter((d) => d.role !== "owner"),
    [activeDevices],
  );
  const ownerEnrolled = ownerAuth ? ownerAuth.ownerEnrolled : ownerPasskeys.length > 0;
  const ownerDisplayName =
    ownerAuth?.ownerName?.trim() ||
    snapshot.status?.localOperatorName?.trim() ||
    "Owner";
  const ownerMachines = useMemo(
    () =>
      peerState.ready
        ? peerState.links.filter((link) => link.mode === "owner")
        : [],
    [peerState.ready, peerState.links],
  );
  const revokedDevices = useMemo(
    () => (shown ? shown.devices.filter((d) => d.status === "revoked") : []),
    [shown],
  );
  const claimedEnrollments = useMemo(
    () => (shown ? shown.enrollments.filter((e) => e.status === "claimed") : []),
    [shown],
  );
  const connectedPeerCount = useMemo(
    () =>
      peerState.ready
        ? peerState.links.filter((link) => link.status === "connected").length
        : 0,
    [peerState.ready, peerState.links],
  );

  const actionsDisabled = !scopeReady || busyKey !== null;

  const setRowError = (key: string, message: string | null) => {
    setRowErrors((prev) => {
      const next = { ...prev };
      if (message) next[key] = message;
      else delete next[key];
      return next;
    });
  };

  /** Run one mutation; its failure goes to `onError`, next to what failed. */
  const runAction = async (
    key: string,
    fn: () => Promise<void>,
    onError: (message: string) => void,
  ): Promise<boolean> => {
    if (!scopeReady) return false;
    const capturedScope = expectedScopeId;
    setBusyKey(key);
    try {
      await fn();
      return true;
    } catch (err) {
      if (latestScopeRef.current === capturedScope) onError(formatDeviceError(err));
      return false;
    } finally {
      if (latestScopeRef.current === capturedScope) setBusyKey(null);
    }
  };

  const applyPolicy = (updated: RemoteAccessSettingsResult, capturedScope: string) => {
    if (latestScopeRef.current === capturedScope) {
      setConfirmedRemoteAccess({ scopeId: capturedScope, policy: updated });
    }
  };

  const handleToggleRemoteAccess = async () => {
    if (!remoteAccess) return;
    const capturedScope = expectedScopeId;
    setSwitchError(null);
    await runAction(
      "toggle-ra",
      async () => {
        const updated = await api.updateRemoteAccess(
          remoteAccess.enabled ? { enabled: false } : turnOnPayload(remoteAccess),
        );
        applyPolicy(updated, capturedScope);
        await refresh();
      },
      (message) => setSwitchError(message),
    );
  };

  const handleSaveReach = async (input: {
    enabled?: boolean;
    carrierMode: RemoteAccessCarrierMode;
    publicUrl?: string | null;
    relayUrl?: string | null;
    relayConsentAccepted?: boolean;
  }): Promise<string | null> => {
    if (!remoteAccess) return null;
    const capturedScope = expectedScopeId;
    let failure: string | null = null;
    const ok = await runAction(
      "save-ra",
      async () => {
        const updated = await api.updateRemoteAccess({
          ...input,
          enabled: input.enabled ?? remoteAccess.enabled,
        });
        applyPolicy(updated, capturedScope);
        await refresh();
      },
      (message) => {
        failure = message;
      },
    );
    if (ok) setReachOpen(false);
    return ok ? null : failure ?? "Couldn't save. Try again.";
  };

  const handleApproveEnrollment = async (
    enrollmentId: string,
    confirmationCode: string,
  ) => {
    const result = await api.approveEnrollment(enrollmentId, confirmationCode);
    await refresh();
    return result;
  };

  const handleRefuseEnrollment = async (enrollmentId: string) => {
    await api.refuseEnrollment(enrollmentId);
    await refresh();
  };

  const handlePendingAction = (
    enrollmentId: string,
    action: "approve" | "refuse",
    confirmationCode: string,
  ) => {
    const key = `pending:${enrollmentId}`;
    setRowError(key, null);
    void runAction(
      `${action}:${enrollmentId}`,
      async () => {
        if (action === "approve") {
          await handleApproveEnrollment(enrollmentId, confirmationCode);
        } else {
          await handleRefuseEnrollment(enrollmentId);
        }
      },
      (message) => setRowError(key, message),
    );
  };

  const handleToggleScope = (device: OwnerDevice, target: DeviceScope) => {
    const next = new Set<DeviceScope>(device.scopes);
    if (next.has(target)) next.delete(target);
    else next.add(target);
    const ordered: DeviceScope[] = [
      ...SCOPE_ORDER.filter((scope) => next.has(scope)),
      ...[...next].filter((scope) => !SCOPE_ORDER.includes(scope)),
    ];
    const key = `device:${device.deviceId}`;
    setRowError(key, null);
    void runAction(
      `grants:${device.deviceId}`,
      async () => {
        await api.updateDeviceGrants(device.deviceId, ordered);
        await refresh();
      },
      (message) => setRowError(key, message),
    );
  };

  const handleRemoveDevice = (device: OwnerDevice) => {
    const key = `device:${device.deviceId}`;
    setRowError(key, null);
    void runAction(
      `revoke:${device.deviceId}`,
      async () => {
        await api.revokeDevice(device.deviceId);
        await refresh();
      },
      (message) => setRowError(key, message),
    );
  };

  const handleEnableRemoteAccessFromModal = async () => {
    const capturedScope = expectedScopeId;
    const updated = await api.updateRemoteAccess(turnOnPayload(remoteAccess));
    applyPolicy(updated, capturedScope);
    const overview = await refresh();
    return { policy: updated, overview };
  };

  const handleIssueEnrollmentFromModal = async () => {
    const issued = await api.issueEnrollment();
    await refresh();
    return issued;
  };

  const openOwnerSignup = (
    step: PasskeyStepState,
    trigger: HTMLElement | null,
    fromPairing = false,
  ) => {
    setSignupReturnFocusTo(
      trigger ??
        (document.activeElement instanceof HTMLElement &&
        document.activeElement !== document.body
          ? document.activeElement
          : null),
    );
    setSignupStep(step);
    setSignupFromPairing(fromPairing);
    setSignupModalOpen(true);
  };

  const waitingQrEnrollmentId =
    signupModalOpen && signupStep.kind === "waiting-qr" ? signupStep.enrollmentId ?? null : null;
  const waitingQrConfirmationCode =
    signupModalOpen && signupStep.kind === "waiting-qr" ? signupStep.confirmationCode ?? "" : "";
  const waitingQrExpiresAt =
    signupModalOpen && signupStep.kind === "waiting-qr" ? signupStep.expiresAt ?? 0 : 0;

  useEffect(() => {
    if (!waitingQrEnrollmentId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      if (cancelled) return;
      try {
        const nextOverview = await api.getOverview();
        if (cancelled) return;
        const enrollment = nextOverview.enrollments.find(
          (item) => item.enrollmentId === waitingQrEnrollmentId,
        );
        const status = enrollment?.status as string | undefined;
        if (status === "claimed" || status === "pending_approval") {
          const code = enrollment?.confirmationCode || waitingQrConfirmationCode;
          const approved = await api.approveEnrollment(waitingQrEnrollmentId, code, {
            role: "owner",
            ownerName: ownerDisplayName,
          });
          if (cancelled) return;
          await refresh();
          if (cancelled) return;
          setSignupStep({
            kind: "success",
            label: approved.device?.label || enrollment?.label || "Phone passkey",
          });
          return;
        }
        if (status === "approved") {
          await refresh();
          if (cancelled) return;
          setSignupStep({
            kind: "success",
            label: enrollment?.label || "Phone passkey",
          });
          return;
        }
        if (status === "refused" || status === "rejected") {
          setSignupStep({
            kind: "error",
            message: "The phone passkey request was refused. Try again.",
          });
          return;
        }
        if (
          status === "expired" ||
          (waitingQrExpiresAt > 0 && Date.now() >= waitingQrExpiresAt)
        ) {
          setSignupStep({
            kind: "error",
            message: "The code expired. Start again for a new one.",
          });
          return;
        }
      } catch (err) {
        if (cancelled) return;
        setSignupStep({ kind: "error", message: formatDeviceError(err) });
        return;
      }
      if (!cancelled) {
        timer = setTimeout(() => void tick(), 1_500);
      }
    };

    timer = setTimeout(() => void tick(), 1_500);
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [
    waitingQrEnrollmentId,
    waitingQrConfirmationCode,
    waitingQrExpiresAt,
    ownerDisplayName,
    api,
    refresh,
  ]);

  const handleStartPhoneQr = async () => {
    const candidateBase = remoteAccess?.enabled ? reachableAddress(remoteAccess) : null;
    const reachableBase =
      candidateBase && /^https:\/\//i.test(candidateBase) ? candidateBase : null;
    if (!reachableBase) {
      setSignupStep({ kind: "qr-unreachable" });
      return;
    }
    try {
      const issued = await api.issueEnrollment();
      const payloadPublicUrl = issued.qrPayload.publicUrl?.trim();
      const effectiveBase =
        payloadPublicUrl && /^https:\/\//i.test(payloadPublicUrl)
          ? payloadPublicUrl
          : reachableBase;
      const qrUrl = `${effectiveBase.replace(/\/+$/, "")}/login?mode=device&pair=${encodeURIComponent(issued.pairingCode)}&intent=owner`;
      setSignupStep({
        kind: "waiting-qr",
        enrollmentId: issued.enrollmentId,
        confirmationCode: issued.confirmationCode,
        qrUrl,
        webUrl: qrUrl,
        expiresAt: issued.expiresAt,
      });
    } catch (err) {
      setSignupStep({ kind: "error", message: formatDeviceError(err) });
    }
  };

  const handleStartMachinePasskey = async () => {
    setSignupStep({ kind: "waiting-machine" });
    try {
      const ch = await api.ownerSignupChallenge({ ownerName: ownerDisplayName });
      const credsApi = typeof navigator !== "undefined" ? navigator.credentials : undefined;
      if (
        !credsApi ||
        typeof credsApi.create !== "function" ||
        typeof credsApi.get !== "function"
      ) {
        setSignupStep({
          kind: "error",
          message: "This window can't create hardware passkeys directly. Scan the QR code with your phone instead.",
        });
        return;
      }
      const rpId =
        ch.rpId?.trim() ||
        (typeof window !== "undefined" ? window.location.hostname : "") ||
        "localhost";
      const challengeBytes = base64UrlToUint8Array(ch.challengeB64);
      const userId =
        typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function"
          ? crypto.getRandomValues(new Uint8Array(16))
          : new TextEncoder().encode(ownerDisplayName);
      const created = (await credsApi.create({
        publicKey: {
          challenge: bufferSourceOf(challengeBytes),
          rp: { name: "Nexus Gateway", id: rpId },
          user: {
            id: bufferSourceOf(userId),
            name: ownerDisplayName,
            displayName: ownerDisplayName,
          },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          authenticatorSelection: {
            residentKey: "required",
            userVerification: "required",
          },
          timeout: 60_000,
        },
      })) as PublicKeyCredential | null;
      if (!created) {
        setSignupStep({ kind: "cancelled" });
        return;
      }
      const attest = created.response as AuthenticatorAttestationResponse | undefined;
      const spki =
        attest && typeof attest.getPublicKey === "function" ? attest.getPublicKey() : null;
      if (!spki) {
        setSignupStep({
          kind: "error",
          message: "Could not read passkey public key from this browser.",
        });
        return;
      }
      const publicKeySpkiB64 = bufferToBase64(new Uint8Array(spki));
      const credentialId = created.rawId
        ? bufferToBase64Url(new Uint8Array(created.rawId))
        : created.id;

      const assertion = (await credsApi.get({
        publicKey: {
          challenge: bufferSourceOf(challengeBytes),
          rpId,
          allowCredentials: [{ id: created.rawId, type: "public-key" }],
          userVerification: "required",
          timeout: 60_000,
        },
      })) as PublicKeyCredential | null;
      if (!assertion) {
        setSignupStep({ kind: "cancelled" });
        return;
      }
      const assertionResp = assertion.response as AuthenticatorAssertionResponse | undefined;
      if (
        !assertionResp ||
        !assertionResp.authenticatorData ||
        !assertionResp.clientDataJSON ||
        !assertionResp.signature
      ) {
        setSignupStep({
          kind: "error",
          message: "Could not read passkey confirmation from this browser.",
        });
        return;
      }
      const registered = await api.ownerSignupRegister({
        challengeId: ch.challengeId,
        ownerName: ownerDisplayName,
        label: "Security key",
        deviceKind: "browser",
        authKind: "webauthn_es256",
        publicKeySpkiB64,
        credentialId,
        proofAssertion: {
          authenticatorDataB64: bufferToBase64Url(new Uint8Array(assertionResp.authenticatorData)),
          clientDataJSONB64: bufferToBase64Url(new Uint8Array(assertionResp.clientDataJSON)),
          signatureB64: bufferToBase64Url(new Uint8Array(assertionResp.signature)),
          type: "webauthn.get",
        },
      });
      await refresh();
      setSignupStep({
        kind: "success",
        label: registered.device?.label || "Security key",
      });
    } catch (err) {
      if (
        err instanceof DOMException &&
        (err.name === "NotAllowedError" || err.name === "AbortError")
      ) {
        setSignupStep({ kind: "cancelled" });
        return;
      }
      setSignupStep({ kind: "error", message: formatDeviceError(err) });
    }
  };

  const handleRemovePasskey = (device: OwnerDevice) => {
    setRowError("owner", null);
    void runAction(
      `owner-revoke:${device.deviceId}`,
      async () => {
        await api.revokeOwnerPasskey({
          deviceId: device.deviceId,
          scope: DEFAULT_REVOKE_SCOPE,
        });
        await refresh();
      },
      (message) => setRowError("owner", message),
    );
  };

  const handleRevokeOwnerEverywhere = () => {
    setRowError("owner", null);
    void runAction(
      "owner-revoke-all",
      async () => {
        await api.revokeOwnerPasskey({ scope: "everywhere" });
        await refresh();
      },
      (message) => setRowError("owner", message),
    );
  };

  const handleRevokeMachine = (node: string) => {
    setRowError(`machine:${node}`, null);
    void runAction(
      `machine-revoke:${node}`,
      async () => {
        await peerState.api.removeLink(node);
        setConfirmRevokeNode(null);
        await Promise.all([refresh(), peerState.refresh()]);
      },
      (message) => setRowError(`machine:${node}`, message),
    );
  };

  const openPair = (trigger: HTMLElement | null) => {
    if (REQUIRE_SIGNUP_BEFORE_PAIRING && !ownerEnrolled) {
      openOwnerSignup({ kind: "intro", fromPairing: true }, trigger, true);
      return;
    }
    setPairReturnFocusTo(
      trigger ??
        (document.activeElement instanceof HTMLElement &&
        document.activeElement !== document.body
          ? document.activeElement
          : null),
    );
    setPairModalOpen(true);
  };

  const copyAddress = async (address: string) => {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1_600);
    } catch {
      setSwitchError("Couldn't copy the address.");
    }
  };

  const address = remoteAccess?.enabled ? reachableAddress(remoteAccess) : null;
  const reachState: "off" | "unreachable" | "reachable" | "unknown" = !remoteAccess
    ? "unknown"
    : !remoteAccess.enabled
      ? "off"
      : address
        ? "reachable"
        : "unreachable";
  const through = throughLabel(remoteAccess);
  const tunnel = remoteAccess?.enabled ? remoteAccess.tunnelStatus ?? null : null;
  const tunnelState = tunnel && tunnel.state !== "disabled" ? tunnel.state : null;
  const refreshFailed = Boolean(error && shown);

  const pairButton = (testId: string) => (
    <Button
      variant="primary"
      size="sm"
      data-testid={testId}
      disabled={actionsDisabled}
      onClick={(event) => openPair(event.currentTarget)}
    >
      <Plus size={14} aria-hidden="true" />
      Pair a device
    </Button>
  );

  return (
    <TooltipProvider>
      <div
        className={embedded ? "nx-dev-embedded" : "nx-dash nx-links-page"}
        data-testid="nexus-devices-view"
      >
        {snapshot.gatewayOffline ? (
          <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />
        ) : null}

        <div className="nx-dev-page">
          {!embedded ? (
            <div className="nx-crumb">
              <button type="button" className="nx-ghostbtn" onClick={onBack}>
                Nexus
              </button>
              <span>/</span>
              <span>Devices &amp; remote access</span>
            </div>
          ) : null}

          <SectionHeader as="header" className="nx-dev-head">
            <h2>Devices &amp; remote access</h2>
            <Tooltip label="Refresh">
              <IconButton
                variant="ghost"
                size="icon-sm"
                aria-label="Refresh"
                disabled={loading || busyKey !== null || !gatewayUrl}
                onClick={() => void refresh()}
              >
                <RefreshCw
                  size={14}
                  aria-hidden="true"
                  className={loading ? "nx-dev-spin" : undefined}
                />
              </IconButton>
            </Tooltip>
          </SectionHeader>
          {refreshFailed ? (
            <p className="nx-dev-err" role="alert" data-testid="devices-refresh-error">
              <AlertCircle size={14} aria-hidden="true" />
              <span>Couldn't refresh. {error}</span>
            </p>
          ) : null}

          {/* Owner */}
          {shown ? (
            <section className="nx-dev-sec" data-testid="devices-owner-group">
              <h3 className="nx-dev-sec-h">
                <span className="nx-su-av" aria-hidden="true">
                  {ownerInitial(ownerDisplayName)}
                </span>
                <span>{ownerDisplayName}</span>
                <span className="nx-dev-tag">Owner</span>
                <span className="nx-dev-spacer" />
                <span
                  className={`nx-su-reach${ownerEnrolled ? " is-on" : ""}`}
                  title="Phone · Web console · Your other machines"
                >
                  <Smartphone size={13} aria-hidden="true" />
                  <Globe size={13} aria-hidden="true" />
                  <Laptop size={13} aria-hidden="true" />
                </span>
                {ownerEnrolled ? (
                  <>
                    <span className="nx-su-auth">
                      <Check size={13} aria-hidden="true" />
                      Signed up
                    </span>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <IconButton
                          variant="ghost"
                          size="icon-sm"
                          aria-label="Owner options"
                          disabled={actionsDisabled}
                        >
                          <MoreHorizontal size={15} aria-hidden="true" />
                        </IconButton>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem
                          variant="destructive"
                          onSelect={handleRevokeOwnerEverywhere}
                        >
                          <X size={14} aria-hidden="true" />
                          Revoke everywhere
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </>
                ) : (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={actionsDisabled}
                    onClick={(event) => openOwnerSignup({ kind: "intro" }, event.currentTarget)}
                  >
                    <KeyRound size={14} aria-hidden="true" />
                    Sign up
                  </Button>
                )}
              </h3>
              <div className="nx-dev-card nx-dev-list">
                {!ownerEnrolled ? (
                  <div className="nx-dev-row">
                    <div className="nx-dev-row-main">
                      <span className="nx-su-ic" aria-hidden="true">
                        <Monitor size={15} />
                      </span>
                      <div className="nx-dev-grow">
                        <div className="nx-dev-name">Signed in on this machine</div>
                        <div className="nx-dev-sub">Automatic. Nothing to sign in to here.</div>
                      </div>
                      <span className="nx-su-auth">
                        <Check size={13} aria-hidden="true" />
                        Signed in
                      </span>
                    </div>
                  </div>
                ) : (
                  <>
                    {ownerPasskeys.map((pk) => {
                      const added = formatRelativeTimestamp(pk.createdAt) ?? "today";
                      const used = formatRelativeTimestamp(pk.lastSeenAt);
                      return (
                        <div
                          key={pk.deviceId}
                          className="nx-dev-row"
                          data-testid={`owner-passkey-${pk.deviceId}`}
                        >
                          <div className="nx-dev-row-main">
                            <span className="nx-su-ic" aria-hidden="true">
                              {pk.deviceKind === "phone" ? (
                                <Smartphone size={15} />
                              ) : (
                                <KeyRound size={15} />
                              )}
                            </span>
                            <div className="nx-dev-grow">
                              <div className="nx-dev-name">
                                <span className="nx-dev-ellipsis">{pk.label}</span>
                              </div>
                              <div className="nx-dev-sub">
                                Passkey · added {added} · {used ? `used ${used}` : "not used yet"}
                              </div>
                            </div>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={actionsDisabled}
                              onClick={() => handleRemovePasskey(pk)}
                            >
                              Remove
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                    {ownerPasskeys.length === 0 ? (
                      <div className="nx-dev-row">
                        <div className="nx-dev-row-main">
                          <span className="nx-su-ic" aria-hidden="true">
                            <KeyRound size={15} />
                          </span>
                          <div className="nx-dev-grow">
                            <div className="nx-dev-name">Signed up with passkey</div>
                            <div className="nx-dev-sub">Your devices sign in with it.</div>
                          </div>
                        </div>
                      </div>
                    ) : null}
                    {MULTI_PASSKEY_OWNER ? (
                      <div className="nx-su-foot">
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={actionsDisabled}
                          onClick={(event) =>
                            openOwnerSignup({ kind: "intro" }, event.currentTarget)
                          }
                        >
                          <Plus size={14} aria-hidden="true" />
                          Add a passkey
                        </Button>
                      </div>
                    ) : null}
                  </>
                )}
              </div>
              {rowErrors.owner ? (
                <p className="nx-dev-err" role="alert">
                  {rowErrors.owner}
                </p>
              ) : null}
            </section>
          ) : null}

          {/* Your machines */}
          {shown && ownerEnrolled ? (
            <section className="nx-dev-sec" data-testid="devices-machines-group">
              <h3 className="nx-dev-sec-h">
                <Laptop size={15} aria-hidden="true" className="nx-dev-muted" />
                <span>Your machines</span>
                <span className="nx-dev-count">{1 + ownerMachines.length}</span>
                <span className="nx-dev-spacer" />
                <Tooltip
                  className="nx-dev-tip"
                  side="bottom"
                  label="Your identity copies itself to every machine you own. You sign in on any of them with the same passkey."
                >
                  <button
                    type="button"
                    className="nx-dev-info"
                    aria-label="About your machines"
                  >
                    <Info size={13} aria-hidden="true" />
                  </button>
                </Tooltip>
              </h3>
              <div className="nx-dev-card nx-dev-list">
                <div className="nx-dev-row" data-testid={`machine-row-${machineName}`}>
                  <div className="nx-dev-row-main">
                    <span className="nx-su-ic" aria-hidden="true">
                      <Monitor size={15} />
                    </span>
                    <div className="nx-dev-grow">
                      <div className="nx-dev-name">
                        <span className="nx-dev-ellipsis">{machineName}</span>
                      </div>
                      <div className="nx-dev-sub">This machine · signed up here</div>
                    </div>
                    <span className="nx-su-auth">
                      <Check size={13} aria-hidden="true" />
                      Has it
                    </span>
                  </div>
                </div>
                {ownerMachines.map((link) => {
                  const confirming = confirmRevokeNode === link.node;
                  const connected = link.status === "connected";
                  return (
                    <div
                      key={link.node}
                      className={`nx-dev-row${confirming ? " is-confirm" : ""}`}
                      data-testid={`machine-row-${link.node}`}
                    >
                      <div className="nx-dev-row-main">
                        <span className="nx-su-ic" aria-hidden="true">
                          <Laptop size={15} />
                        </span>
                        <div className="nx-dev-grow">
                          <div className="nx-dev-name">
                            <span className="nx-dev-ellipsis">{link.node}</span>
                          </div>
                          <div className="nx-dev-sub">
                            {confirming
                              ? "Stops knowing you at once"
                              : connected
                                ? "Copied · synced"
                                : "Offline · waiting to sync"}
                          </div>
                        </div>
                        {confirming ? (
                          <div className="nx-dev-actions">
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={actionsDisabled}
                              onClick={() => setConfirmRevokeNode(null)}
                            >
                              Keep
                            </Button>
                            <Button
                              variant="destructive"
                              size="sm"
                              disabled={actionsDisabled}
                              onClick={() => handleRevokeMachine(link.node)}
                            >
                              Revoke
                            </Button>
                          </div>
                        ) : (
                          <>
                            <span className={`nx-su-auth${connected ? "" : " is-bad"}`}>
                              {connected ? (
                                <>
                                  <Check size={13} aria-hidden="true" />
                                  Has it
                                </>
                              ) : (
                                <>
                                  <Clock size={13} aria-hidden="true" />
                                  Waiting
                                </>
                              )}
                            </span>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={actionsDisabled}
                              onClick={() => setConfirmRevokeNode(link.node)}
                            >
                              Revoke
                            </Button>
                          </>
                        )}
                      </div>
                      {rowErrors[`machine:${link.node}`] ? (
                        <p className="nx-dev-err" role="alert">
                          {rowErrors[`machine:${link.node}`]}
                        </p>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </section>
          ) : null}

          {/* This machine */}
          {shown && remoteAccess ? (
            <section className="nx-dev-card" data-testid="devices-machine-card">
              <div className="nx-dev-machine">
                <span className="nx-dev-avatar nx-dev-avatar-lg" aria-hidden="true">
                  <Monitor size={20} />
                  <span
                    className="nx-dev-dot"
                    data-state={remoteAccess.enabled ? "on" : "off"}
                  />
                </span>
                <div className="nx-dev-grow">
                  <div className="nx-dev-name" data-testid="devices-machine-name">
                    <span className="nx-dev-ellipsis">{machineName}</span>
                    <span className="nx-dev-tag">This machine</span>
                    <Tooltip
                      className="nx-dev-tip"
                      side="bottom"
                      label={
                        <dl className="nx-dev-facts">
                          <dt>Node ID</dt>
                          <dd>{nodeId}</dd>
                          <dt>Node key</dt>
                          <dd>{shortKey(signingFingerprint)}</dd>
                          <dt>Setting rev.</dt>
                          <dd>{remoteAccess.policyRevision}</dd>
                        </dl>
                      }
                    >
                      <button
                        type="button"
                        className="nx-dev-info"
                        aria-label="About this machine"
                      >
                        <Info size={13} aria-hidden="true" />
                      </button>
                    </Tooltip>
                  </div>
                  <div className="nx-dev-sub">
                    {remoteAccess.enabled ? (
                      address ? (
                        <>
                          <span className="nx-dev-ellipsis">
                            Reachable at{" "}
                            <span className="nx-dev-mono">{address}</span>
                          </span>
                          <Tooltip label={copied ? "Copied" : "Copy address"}>
                            <IconButton
                              variant="ghost"
                              size="icon-xs"
                              aria-label="Copy address"
                              onClick={() => void copyAddress(address)}
                            >
                              {copied ? (
                                <Check size={12} aria-hidden="true" />
                              ) : (
                                <Copy size={12} aria-hidden="true" />
                              )}
                            </IconButton>
                          </Tooltip>
                        </>
                      ) : (
                        <span>
                          {through.host === null
                            ? "Not reachable yet. Add its address under Change."
                            : "Not reachable yet"}
                        </span>
                      )
                    ) : (
                      <span>Only reachable from this machine</span>
                    )}
                  </div>
                </div>
                <div className="nx-dev-switch-box">
                  <span className="nx-dev-switch-label" id="devices-ra-label">
                    Remote access
                  </span>
                  <Tooltip
                    className="nx-dev-tip"
                    label={
                      <span>
                        <b>On:</b> your paired phones and browsers can reach this
                        machine's agents.
                        <br />
                        <b>Off:</b> they are cut off at once. Agent links between
                        your machines keep working.
                      </span>
                    }
                  >
                    <button
                      type="button"
                      role="switch"
                      aria-checked={remoteAccess.enabled}
                      aria-label="Remote access"
                      data-testid="ra-switch"
                      data-on={remoteAccess.enabled ? "true" : undefined}
                      className="nx-switch"
                      disabled={actionsDisabled}
                      onClick={() => void handleToggleRemoteAccess()}
                    />
                  </Tooltip>
                </div>
              </div>
              {switchError ? (
                <p className="nx-dev-err" role="alert" data-testid="ra-switch-error">
                  <AlertCircle size={14} aria-hidden="true" />
                  <span>{switchError}</span>
                </p>
              ) : null}

              {reachOpen ? (
                <ReachPanel
                  policy={remoteAccess}
                  busy={busyKey === "save-ra"}
                  disabled={actionsDisabled && busyKey !== "save-ra"}
                  onCancel={() => setReachOpen(false)}
                  onSave={handleSaveReach}
                />
              ) : (
                <div className="nx-dev-reach" data-testid="devices-machine-reach">
                  <span className="nx-dev-muted">Through</span>
                  <span className="nx-dev-via">
                    <ReachIcon kind={through.kind} />
                    <span className="nx-dev-ellipsis">
                      {through.name}
                      {through.host !== null ? (
                        <>
                          {" "}
                          <span className="nx-dev-mono nx-dev-muted">{through.host}</span>
                        </>
                      ) : null}
                    </span>
                  </span>
                  {through.isLocalOnly ? (
                    <Tooltip label="No relay is on. Nothing leaves your network.">
                      <span className="nx-dev-tag" data-testid="devices-no-relay-tag">
                        No relay
                      </span>
                    </Tooltip>
                  ) : through.host === null ? (
                    <span
                      className="nx-dev-tag"
                      data-tone="wait"
                      data-testid="devices-reach-missing"
                    >
                      No address yet
                    </span>
                  ) : null}
                  {tunnelState ? (
                    <span
                      className="nx-dev-tag"
                      data-tone={
                        tunnelState === "connected"
                          ? "good"
                          : tunnelState === "error"
                            ? "bad"
                            : "wait"
                      }
                      data-testid="devices-tunnel-state"
                    >
                      {tunnelState === "connected"
                        ? "Connected"
                        : tunnelState === "connecting"
                          ? "Connecting…"
                          : "Not connected"}
                    </span>
                  ) : null}
                  <span className="nx-dev-spacer" />
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={actionsDisabled}
                    onClick={() => setReachOpen(true)}
                  >
                    Change
                  </Button>
                </div>
              )}
              {tunnelState === "error" && !reachOpen ? (
                <p className="nx-dev-err" role="alert" data-testid="devices-tunnel-error">
                  <AlertCircle size={14} aria-hidden="true" />
                  <span>{formatTunnelError(tunnel?.lastError)}</span>
                </p>
              ) : null}
            </section>
          ) : error ? (
            <section
              className="nx-dev-card nx-dev-load-error"
              data-testid="devices-load-error"
              role="alert"
            >
              <AlertCircle size={16} aria-hidden="true" />
              <span className="nx-dev-grow">
                Couldn't load devices. {error}
              </span>
              <Button variant="default" size="sm" onClick={() => void refresh()}>
                Try again
              </Button>
            </section>
          ) : (
            <section className="nx-dev-card nx-dev-loading" aria-busy="true">
              <Spinner size="sm" />
              <span>Loading…</span>
            </section>
          )}

          {/* Waiting for you */}
          {claimedEnrollments.length > 0 ? (
            <section className="nx-dev-sec" aria-labelledby="devices-waiting-h">
              <h3 className="nx-dev-sec-h" id="devices-waiting-h">
                Waiting for you <span className="nx-dev-count">{claimedEnrollments.length}</span>
              </h3>
              <div className="nx-dev-card nx-dev-list">
                {claimedEnrollments.map((claim) => {
                  const asked = formatRelativeTimestamp(claim.claimedAt);
                  const key = `pending:${claim.enrollmentId}`;
                  return (
                    <div
                      key={claim.enrollmentId}
                      className="nx-dev-row"
                      data-testid={`pending-claim-${claim.enrollmentId}`}
                    >
                      <div className="nx-dev-row-main">
                        <span className="nx-dev-avatar" aria-hidden="true">
                          <DeviceIcon kind={claim.deviceKind} />
                          <span className="nx-dev-dot" data-state="wait" />
                        </span>
                        <div className="nx-dev-grow">
                          <div className="nx-dev-name">
                            <span className="nx-dev-ellipsis">
                              {claim.label ?? "New device"}
                            </span>
                          </div>
                          <div className="nx-dev-sub">
                            {asked ? `Asked ${asked}` : "Asking now"}
                          </div>
                        </div>
                        <div className="nx-dev-actions">
                          <Tooltip label="Approve only if the device shows the same code">
                            <span className="nx-dev-code">{claim.confirmationCode}</span>
                          </Tooltip>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={actionsDisabled}
                            onClick={() =>
                              handlePendingAction(claim.enrollmentId, "refuse", claim.confirmationCode)
                            }
                          >
                            Refuse
                          </Button>
                          <Button
                            variant="primary"
                            size="sm"
                            disabled={actionsDisabled}
                            onClick={() =>
                              handlePendingAction(claim.enrollmentId, "approve", claim.confirmationCode)
                            }
                          >
                            <Check size={14} aria-hidden="true" />
                            Approve
                          </Button>
                        </div>
                      </div>
                      {rowErrors[key] ? (
                        <p
                          className="nx-dev-err"
                          role="alert"
                          data-testid={`pending-error-${claim.enrollmentId}`}
                        >
                          {rowErrors[key]}
                        </p>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </section>
          ) : null}

          {/* Your devices */}
          {shown ? (
            <section className="nx-dev-sec" aria-labelledby="devices-yours-h">
              <h3 className="nx-dev-sec-h" id="devices-yours-h">
                Your devices
                {nonOwnerDevices.length > 0 ? (
                  <span className="nx-dev-count">{nonOwnerDevices.length}</span>
                ) : null}
                {nonOwnerDevices.length > 0 ? (
                  <>
                    <span className="nx-dev-spacer" />
                    {pairButton("devices-pair-btn")}
                  </>
                ) : null}
              </h3>
              {nonOwnerDevices.length === 0 ? (
                <EmptyState
                  className="nx-dev-card nx-dev-empty"
                  data-testid="devices-empty"
                  title="No devices yet"
                  body="Pair your phone or a browser to check on your agents from anywhere."
                >
                  <span className="nx-dev-avatar nx-dev-avatar-lg" aria-hidden="true">
                    <Smartphone size={20} />
                  </span>
                  {pairButton("devices-pair-btn")}
                </EmptyState>
              ) : (
                <div className="nx-dev-card nx-dev-list">
                  {nonOwnerDevices.map((device) => (
                    <DeviceRow
                      key={device.deviceId}
                      device={device}
                      remoteOn={remoteAccessState === "on"}
                      disabled={actionsDisabled}
                      error={rowErrors[`device:${device.deviceId}`] ?? null}
                      onToggleScope={handleToggleScope}
                      onRemove={handleRemoveDevice}
                    />
                  ))}
                </div>
              )}

              {revokedDevices.length > 0 ? (
                <details className="nx-dev-fold" data-testid="devices-removed">
                  <summary>
                    <ChevronRight size={13} aria-hidden="true" className="nx-dev-chev" />
                    <span>Removed</span>
                    <span className="nx-dev-muted">{revokedDevices.length}</span>
                  </summary>
                  <div className="nx-dev-card nx-dev-list">
                    {revokedDevices.map((device) => {
                      const removed = formatRelativeTimestamp(device.revokedAt);
                      return (
                        <div
                          key={device.deviceId}
                          className="nx-dev-row nx-dev-row-removed"
                          data-testid={`revoked-device-${device.deviceId}`}
                        >
                          <div className="nx-dev-row-main">
                            <span className="nx-dev-avatar" aria-hidden="true">
                              <DeviceIcon kind={device.deviceKind} />
                            </span>
                            <div className="nx-dev-grow">
                              <div className="nx-dev-name">
                                <span className="nx-dev-ellipsis">{device.label}</span>
                              </div>
                              <div className="nx-dev-sub">
                                {removed ? `Removed ${removed}` : "Removed"}
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </details>
              ) : null}
            </section>
          ) : null}

          {/* Agent links */}
          <section className="nx-dev-sec">
            <div className="nx-dev-card nx-dev-links" data-testid="devices-links-row">
              <Link2 size={15} aria-hidden="true" className="nx-dev-muted" />
              <span className="nx-dev-grow nx-dev-ellipsis">
                Agent links to your other machines
              </span>
              <Tooltip label="Not affected by remote access">
                <span
                  className="nx-dev-tag"
                  data-tone={connectedPeerCount > 0 ? "good" : undefined}
                >
                  {connectedPeerCount} connected
                </span>
              </Tooltip>
              {onOpenPeerLinks ? (
                <IconButton
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Open agent links"
                  data-testid="devices-open-peer-links"
                  onClick={onOpenPeerLinks}
                >
                  <ChevronRight size={14} aria-hidden="true" />
                </IconButton>
              ) : null}
            </div>
          </section>
        </div>

        <OwnerSignupModal
          open={signupModalOpen}
          ownerName={ownerDisplayName}
          machineName={machineName}
          step={signupStep}
          returnFocusTo={signupReturnFocusTo}
          onClose={() => {
            setSignupModalOpen(false);
            setSignupFromPairing(false);
          }}
          onDone={() => {
            if (signupFromPairing) {
              setSignupFromPairing(false);
              setPairModalOpen(true);
            }
          }}
          onStartPhoneQr={handleStartPhoneQr}
          onStartMachinePasskey={handleStartMachinePasskey}
          onOpenReachSettings={() => {
            setSignupModalOpen(false);
            setSignupFromPairing(false);
            setReachOpen(true);
          }}
        />

        <PairDeviceModal
          open={pairModalOpen}
          machineName={machineName}
          throughHost={through.host ?? (displayHost(prefillRelayUrl(remoteAccess)) || null)}
          reachState={reachState}
          pairingSupported={pairingSupported({ remoteAccess })}
          publicUrl={remoteAccess ? reachableAddress(remoteAccess) : null}
          overviewError={error}
          enrollments={shown?.enrollments ?? []}
          returnFocusTo={pairReturnFocusTo}
          onClose={() => setPairModalOpen(false)}
          onEnableRemoteAccess={handleEnableRemoteAccessFromModal}
          onChooseAnotherWay={() => {
            setPairModalOpen(false);
            setReachOpen(true);
          }}
          onIssueEnrollment={handleIssueEnrollmentFromModal}
          onRefreshOverview={refresh}
          onApproveEnrollment={handleApproveEnrollment}
          onRefuseEnrollment={handleRefuseEnrollment}
          onUpdateGrants={async (deviceId, scopes) => {
            await api.updateDeviceGrants(deviceId, scopes);
            await refresh();
          }}
        />
      </div>
    </TooltipProvider>
  );
}

function ReachIcon({ kind }: { kind: ThroughKind }) {
  const Icon =
    kind === "relay" ? RadioTower : kind === "proxy" ? Network : Globe;
  return <Icon size={15} aria-hidden="true" className="nx-dev-muted" />;
}

function DeviceRow({
  device,
  remoteOn,
  disabled,
  error,
  onToggleScope,
  onRemove,
}: {
  device: OwnerDevice;
  remoteOn: boolean;
  disabled: boolean;
  error: string | null;
  onToggleScope: (device: OwnerDevice, scope: DeviceScope) => void;
  onRemove: (device: OwnerDevice) => void;
}) {
  const seen = formatRelativeTimestamp(device.lastSeenAt);
  const paired = formatRelativeTimestamp(device.approvedAt);
  const when = seen ? `active ${seen}` : paired ? `paired ${paired}` : "paired";
  return (
    <div className="nx-dev-row" data-testid={`paired-device-${device.deviceId}`}>
      <div className="nx-dev-row-main">
        <Tooltip
          label={remoteOn ? "Can connect (remote access is on)" : "Cut off (remote access is off)"}
        >
          <span className="nx-dev-avatar" tabIndex={-1}>
            <DeviceIcon kind={device.deviceKind} />
            <span className="nx-dev-dot" data-state={remoteOn ? "on" : "off"} />
          </span>
        </Tooltip>
        <div className="nx-dev-grow">
          <div className="nx-dev-name">
            <span className="nx-dev-ellipsis">{device.label}</span>
          </div>
          <div className="nx-dev-sub">
            {formatDeviceKindLabel(device.deviceKind)} · {when}
          </div>
        </div>
        <div className="nx-dev-access" role="group" aria-label="Access">
          {SHOWN_SCOPES.map(({ scope, label, Icon }) => {
            const on = device.scopes.includes(scope);
            return (
              <Tooltip key={scope} label={on ? label : `${label} (off)`}>
                <button
                  type="button"
                  className="nx-dev-access-btn"
                  aria-label={label}
                  aria-pressed={on}
                  data-on={on ? "true" : undefined}
                  disabled={disabled}
                  onClick={() => onToggleScope(device, scope)}
                >
                  <Icon size={14} aria-hidden="true" />
                </button>
              </Tooltip>
            );
          })}
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton
              variant="ghost"
              size="icon-sm"
              aria-label={`More for ${device.label}`}
              disabled={disabled}
            >
              <MoreHorizontal size={15} aria-hidden="true" />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem variant="destructive" onSelect={() => onRemove(device)}>
              <X size={14} aria-hidden="true" />
              Remove this device
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {error ? (
        <p
          className="nx-dev-err"
          role="alert"
          data-testid={`device-error-${device.deviceId}`}
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}

function ReachPanel({
  policy,
  busy,
  disabled,
  onCancel,
  onSave,
}: {
  policy: RemoteAccessPolicy;
  busy: boolean;
  disabled: boolean;
  onCancel: () => void;
  onSave: (input: {
    enabled?: boolean;
    carrierMode: RemoteAccessCarrierMode;
    publicUrl?: string | null;
    relayUrl?: string | null;
    relayConsentAccepted?: boolean;
  }) => Promise<string | null>;
}) {
  const [choice, setChoice] = useState<ReachOptionKind>(() => reachOptionOf(policy));
  const [relayUrl, setRelayUrl] = useState(() => {
    const existing = prefillRelayUrl(policy);
    return existing && existing !== OPT_IN_EGREGORE_RELAY_URL ? existing : "";
  });
  const [publicUrl, setPublicUrl] = useState(() => policy.publicUrl ?? "");
  const [touched, setTouched] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const value = choice === "self_hosted_relay" ? relayUrl : publicUrl;
  const needsInput =
    choice === "self_hosted_relay" || choice === "proxy" || choice === "direct";
  const localError = touched && needsInput ? checkAddress(choice, value) : null;
  const fieldError = localError ?? serverError;
  const canSave = !busy && !disabled && (!needsInput || checkAddress(choice, value) === null);

  const pick = (next: ReachOptionKind) => {
    setChoice(next);
    setServerError(null);
    setTouched(false);
  };

  const save = async () => {
    setTouched(true);
    if (needsInput && checkAddress(choice, value) !== null) return;
    setServerError(null);
    let payload: Parameters<typeof onSave>[0];
    if (choice === "none") {
      payload = { carrierMode: "direct", publicUrl: null, relayUrl: null };
    } else if (choice === "egregore_relay") {
      payload = {
        enabled: true,
        carrierMode: "relay",
        publicUrl: null,
        relayUrl: OPT_IN_EGREGORE_RELAY_URL,
        relayConsentAccepted: true,
      };
    } else if (choice === "self_hosted_relay") {
      payload = {
        enabled: true,
        carrierMode: "relay",
        publicUrl: null,
        relayUrl: relayUrl.trim(),
      };
    } else {
      payload = { carrierMode: choice, publicUrl: publicUrl.trim() };
    }
    const failure = await onSave(payload);
    if (failure) setServerError(failure);
  };

  const saveLabel = busy
    ? "Saving…"
    : choice === "egregore_relay"
      ? "Agree and turn on"
      : choice === "self_hosted_relay"
        ? "Use this relay"
        : "Save";

  return (
    <div className="nx-dev-reach-panel" data-testid="devices-reach-panel">
      <div className="nx-dev-reach">
        <span className="nx-dev-reach-title">How phones and browsers reach this machine</span>
        <span className="nx-dev-spacer" />
        <IconButton variant="ghost" size="icon-xs" aria-label="Close" onClick={onCancel}>
          <X size={13} aria-hidden="true" />
        </IconButton>
      </div>
      <div className="nx-dev-opts" role="radiogroup" aria-label="How phones and browsers reach this machine">
        {REACH_OPTIONS.map(({ value: optValue, label, hint, Icon }) => {
          const selected = choice === optValue;
          const fieldLabel =
            optValue === "self_hosted_relay" ? "Relay address" : "Public address";
          return (
            <div key={optValue} className="nx-dev-opt" data-selected={selected ? "true" : undefined}>
              <label className="nx-dev-opt-head">
                <input
                  type="radio"
                  name="nx-dev-reach"
                  value={optValue}
                  checked={selected}
                  aria-label={label}
                  onChange={() => pick(optValue)}
                />
                <Icon size={15} aria-hidden="true" className="nx-dev-muted" />
                <span className="nx-dev-grow">
                  <span className="nx-dev-opt-title">{label}</span>
                  <span className="nx-dev-sub">{hint}</span>
                </span>
              </label>
              {selected && optValue === "egregore_relay" ? (
                <div className="nx-su-line is-warn">
                  <Shield size={14} aria-hidden="true" />
                  <span>{RELAY_CONSENT_WORDING}</span>
                  <Tooltip className="nx-dev-tip" side="bottom" label={RELAY_CONSENT_DETAIL}>
                    <button
                      type="button"
                      className="nx-dev-info"
                      aria-label="What Egregore counts"
                    >
                      <Info size={13} aria-hidden="true" />
                    </button>
                  </Tooltip>
                </div>
              ) : null}
              {selected && (optValue === "self_hosted_relay" || optValue === "proxy" || optValue === "direct") ? (
                <div className="nx-dev-field">
                  <input
                    className="lens-input nx-dev-mono"
                    aria-label={fieldLabel}
                    aria-invalid={fieldError ? true : undefined}
                    value={value}
                    placeholder="https://"
                    spellCheck={false}
                    onChange={(event) => {
                      setTouched(true);
                      setServerError(null);
                      if (optValue === "self_hosted_relay") setRelayUrl(event.target.value);
                      else setPublicUrl(event.target.value);
                    }}
                  />
                  {fieldError ? (
                    <span className="nx-dev-field-err" role="alert" data-testid="reach-field-error">
                      {fieldError}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
        <div className="nx-dev-opt-foot">
          <Button variant="ghost" size="sm" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" disabled={!canSave} onClick={() => void save()}>
            {saveLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
