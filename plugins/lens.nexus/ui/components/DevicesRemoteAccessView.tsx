import "./nexusAccess.css";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ChevronRight,
  Clock4,
  Cloud,
  Eye,
  Fingerprint,
  Focus,
  Globe,
  Info,
  KeyRound,
  Laptop,
  MessageSquare,
  Monitor,
  Network,
  Plus,
  Radio,
  RadioTower,
  ScanLine,
  Server,
  Settings,
  Shield,
  SlidersHorizontal,
  Smartphone,
  Trash2,
  UserRound,
} from "lucide-react";
import { Button, Input } from "@/ui/design/primitives/controls";
import { Tooltip, TooltipProvider } from "@/ui/design/primitives/overlays";
import { useNexusSnapshot } from "../hooks";
import type { NexusUi } from "../runtime";
import {
  displayHost,
  formatDeviceError,
  formatDeviceKindLabel,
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
import { InnerHead, OneOf, OnOff, RowButton, RowGroup, SaveLine, SettingLine, StateWord, TextField, useSettingsLook } from "@/ui/design/patterns/settingRows";
import {
  OwnerSignupPage,
  PhonePasskeyPage,
  type PasskeyStepState,
} from "./OwnerSignupModal";
import {
  approveWithAccess,
  CompareCodeStep,
  DEVICE_SCOPE_CHOICES,
  PairDevicePage,
} from "./PairDeviceModal";
import { GatewayOfflineMark } from "./StatusBanner";
import {
  DetailPage,
  ListRow,
  PageHeader,
  Panel,
  StatePanel,
  StatusPill,
} from "./kit";
import {
  AccessLead,
  AccessTabs,
  BackButton,
  ConfirmCard,
  countWord,
  InsetBox,
  NodeDiagram,
  type AccessTab,
  ChoiceLine,
} from "./access/AccessKit";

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

/** The same ways in the words of the settings rows. */
const REACH_WORDS: Readonly<Record<ReachOptionKind, readonly [name: string, says: string]>> = {
  none: ["Your network only", "Nothing leaves your network."],
  egregore_relay: ["Egregore relay", "Reach this computer from anywhere."],
  self_hosted_relay: ["Your own relay", "Yours, or your company’s."],
  proxy: ["A tunnel", "One you already use."],
  direct: ["Your own address", "A web address you run in front of this computer."],
};

const EGREGORE_RELAY_HOST = displayHost(OPT_IN_EGREGORE_RELAY_URL);

function shortKey(key: string): string {
  const clean = key.replace(/\s+/g, "");
  return clean.length > 12 ? `${clean.slice(0, 4)}…${clean.slice(-4)}` : clean;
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
  const cleaned = value.trim().replace(/\s+/g, "");
  const normalized = cleaned.replace(/-/g, "+").replace(/_/g, "/");
  const rem = normalized.length % 4;
  if (rem === 1) {
    throw new Error("Invalid base64url credential payload.");
  }
  const padded = rem === 0 ? normalized : normalized + "=".repeat(4 - rem);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new Error("Invalid base64url credential payload.");
  }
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

/** The Access pages the Devices view can show (rows 82–86, 91–95, 97). */
export type DevicesPage =
  | { kind: "devices" }
  | { kind: "reach" }
  | { kind: "pair" }
  | { kind: "confirm"; enrollmentId: string }
  | { kind: "device"; deviceId: string }
  | { kind: "owner" }
  | { kind: "machine" }
  | { kind: "waiting" }
  | { kind: "signup"; fromPairing?: boolean }
  | { kind: "passkey" };

/** Read a page from surface params: page=device&device=<id>, page=confirm&enrollment=<id>… */
export function devicesPageFromParams(params: Record<string, unknown> | undefined): DevicesPage {
  const page = typeof params?.page === "string" ? params.page : "";
  const id = (key: string) =>
    typeof params?.[key] === "string" ? (params[key] as string).trim() : "";
  if (page === "reach" || params?.view === "reach") return { kind: "reach" };
  if (page === "pair") return { kind: "pair" };
  if (page === "confirm" && id("enrollment")) return { kind: "confirm", enrollmentId: id("enrollment") };
  if (page === "device" && id("device")) return { kind: "device", deviceId: id("device") };
  if (page === "owner") return { kind: "owner" };
  if (page === "machine") return { kind: "machine" };
  if (page === "waiting") return { kind: "waiting" };
  if (page === "signup") return { kind: "signup" };
  if (page === "passkey") return { kind: "passkey" };
  return { kind: "devices" };
}

export type DevicesRemoteAccessViewProps = {
  ui: NexusUi;
  embedded?: boolean;
  /** The page to open first (deep links from other Nexus pages). */
  initialPage?: DevicesPage;
  onBack: () => void;
  onOpenPeerLinks?: () => void;
  /** Open Nexus settings (All Nexus settings, Local connection). */
  onOpenSettings?: (section?: string) => void;
  /** Where only the passkey is set up: told when it is there, or not wanted. */
  onPasskeyDone?: () => void;
};

/** A paired device counts as online when it was seen in the last few minutes. */
const ONLINE_WINDOW_MS = 5 * 60_000;

function deviceOnline(device: OwnerDevice, remoteOn: boolean, now = Date.now()): boolean {
  return Boolean(
    remoteOn && device.lastSeenAt && now - device.lastSeenAt < ONLINE_WINDOW_MS,
  );
}

function lastActive(device: OwnerDevice): string {
  const seen = formatSeenWords(device.lastSeenAt);
  if (seen) return `Last active ${seen}`;
  const paired = formatSeenWords(device.approvedAt);
  return paired ? `Paired ${paired}` : "Paired";
}

/** "just now", "5 minutes ago", "yesterday at 18:25", "12 December". */
export function formatSeenWords(at: number | null | undefined, now = Date.now()): string | null {
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return null;
  const delta = Math.max(0, now - at);
  const mins = Math.floor(delta / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} minute${mins === 1 ? "" : "s"} ago`;
  const then = new Date(at);
  const today = new Date(now);
  const time = then.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (then.toDateString() === today.toDateString()) return `today at ${time}`;
  const yesterday = new Date(now - 86_400_000);
  if (then.toDateString() === yesterday.toDateString()) return `yesterday at ${time}`;
  return then.toLocaleDateString(undefined, { day: "numeric", month: "long" });
}

function formatDay(at: number | null | undefined): string | null {
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return null;
  return new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "long" });
}

function capitalize(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

export function DevicesRemoteAccessView({
  ui,
  embedded = false,
  initialPage,
  onBack: _onBack,
  onOpenPeerLinks,
  onOpenSettings,
  onPasskeyDone,
}: DevicesRemoteAccessViewProps) {
  const look = useSettingsLook();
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

  const { scopeId, overview, ownerAuth, error, ready, api, refresh } =
    useDevicesOverview(ui.ctx.backend, gatewayUrl, scopeKey);
  const peerState = usePeerLinks(ui.ctx.backend, gatewayUrl, scopeKey);

  const expectedScopeId = `${gatewayUrl ?? ""}\x1f${scopeKey}`;
  const scopeReady = Boolean(gatewayUrl) && ready && scopeId === expectedScopeId;

  // Last good overview for this scope: a failed refresh keeps the page on screen
  // (read-only, actions disabled) and says so.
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

  const [page, setPage] = useState<DevicesPage>(initialPage ?? { kind: "devices" });
  const initialPageKey = JSON.stringify(initialPage ?? { kind: "devices" });
  useEffect(() => {
    setPage(initialPage ?? { kind: "devices" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPageKey]);
  const [signupStep, setSignupStep] = useState<PasskeyStepState>({ kind: "intro" });
  const [signupFromPairing, setSignupFromPairing] = useState(false);
  const [confirmedRemoteAccess, setConfirmedRemoteAccess] = useState<{
    scopeId: string;
    policy: RemoteAccessSettingsResult;
  } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [declined, setDeclined] = useState<string | null>(null);

  const mountedScopeRef = useRef(expectedScopeId);
  const latestScopeRef = useRef(expectedScopeId);
  latestScopeRef.current = expectedScopeId;

  useEffect(() => {
    if (mountedScopeRef.current === expectedScopeId) return;
    mountedScopeRef.current = expectedScopeId;
    setPage({ kind: "devices" });
    setSignupFromPairing(false);
    setConfirmedRemoteAccess(null);
    setBusyKey(null);
    setRowErrors({});
    setDeclined(null);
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
  const revokedDevices = useMemo(
    () => (shown ? shown.devices.filter((d) => d.status === "revoked") : []),
    [shown],
  );
  const claimedEnrollments = useMemo(
    () => (shown ? shown.enrollments.filter((e) => e.status === "claimed") : []),
    [shown],
  );
  const linkCount = peerState.ready ? peerState.links.length : 0;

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

  const go = (next: DevicesPage) => {
    setRowErrors({});
    setDeclined(null);
    setPage(next);
  };

  const handleApplyReach = async (input: {
    enabled: boolean;
    carrierMode?: RemoteAccessCarrierMode;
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
        const updated = await api.updateRemoteAccess(input);
        applyPolicy(updated, capturedScope);
        await refresh();
      },
      (message) => {
        failure = message;
      },
    );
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

  const handleUpdateGrants = async (deviceId: string, scopes: DeviceScope[]) => {
    await api.updateDeviceGrants(deviceId, scopes);
    await refresh();
  };

  const handleDecline = (enrollmentId: string, label: string) => {
    const key = `pending:${enrollmentId}`;
    setRowError(key, null);
    setDeclined(null);
    void runAction(
      `refuse:${enrollmentId}`,
      async () => {
        await handleRefuseEnrollment(enrollmentId);
        setDeclined(label);
      },
      (message) => setRowError(key, message),
    );
  };

  const handleSaveGrants = async (device: OwnerDevice, wanted: DeviceScope[]) => {
    // Keep grants this page does not offer (Operate) exactly as they are.
    const kept = device.scopes.filter(
      (scope) => !SHOWN_SCOPES.some((shownScope) => shownScope.scope === scope),
    );
    const next = new Set<DeviceScope>([...wanted, ...kept]);
    const ordered: DeviceScope[] = [
      ...SCOPE_ORDER.filter((scope) => next.has(scope)),
      ...[...next].filter((scope) => !SCOPE_ORDER.includes(scope)),
    ];
    const key = `device:${device.deviceId}`;
    setRowError(key, null);
    await runAction(
      `grants:${device.deviceId}`,
      async () => {
        await api.updateDeviceGrants(device.deviceId, ordered);
        await refresh();
      },
      (message) => setRowError(key, message),
    );
  };

  const handleRemoveDevice = async (device: OwnerDevice) => {
    const key = `device:${device.deviceId}`;
    setRowError(key, null);
    const ok = await runAction(
      `revoke:${device.deviceId}`,
      async () => {
        await api.revokeDevice(device.deviceId);
        await refresh();
      },
      (message) => setRowError(key, message),
    );
    if (ok) go({ kind: "devices" });
  };

  const handleEnableRemoteAccessFromPairing = async () => {
    const capturedScope = expectedScopeId;
    const updated = await api.updateRemoteAccess(turnOnPayload(remoteAccess));
    applyPolicy(updated, capturedScope);
    const overview = await refresh();
    return { policy: updated, overview };
  };

  const handleIssueEnrollment = async () => {
    const issued = await api.issueEnrollment();
    await refresh();
    return issued;
  };

  const waitingQrEnrollmentId =
    page.kind === "passkey" && signupStep.kind === "waiting-qr"
      ? signupStep.enrollmentId ?? null
      : null;
  const waitingQrConfirmationCode =
    page.kind === "passkey" && signupStep.kind === "waiting-qr"
      ? signupStep.confirmationCode ?? ""
      : "";
  const waitingQrExpiresAt =
    page.kind === "passkey" && signupStep.kind === "waiting-qr"
      ? signupStep.expiresAt ?? 0
      : 0;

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
    setPage({ kind: "passkey" });
    const candidateBase = remoteAccess?.enabled ? reachableAddress(remoteAccess) : null;
    const reachableBase =
      candidateBase && /^https:\/\//i.test(candidateBase) ? candidateBase : null;
    if (!reachableBase) {
      setSignupStep({ kind: "qr-unreachable" });
      return;
    }
    setSignupStep({ kind: "waiting-qr" });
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
    setPage({ kind: "signup", fromPairing: signupFromPairing });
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

  const handleRemovePasskey = async (device: OwnerDevice): Promise<boolean> => {
    setRowError("owner", null);
    return runAction(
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

  const handleRevokeOwnerEverywhere = async (): Promise<boolean> => {
    setRowError("owner", null);
    return runAction(
      "owner-revoke-all",
      async () => {
        await api.revokeOwnerPasskey({ scope: "everywhere" });
        await refresh();
      },
      (message) => setRowError("owner", message),
    );
  };

  const openSignup = (fromPairing = false) => {
    setSignupFromPairing(fromPairing);
    setSignupStep({ kind: "intro", fromPairing });
    go({ kind: "signup", fromPairing });
  };

  const openPair = () => {
    if (REQUIRE_SIGNUP_BEFORE_PAIRING && !ownerEnrolled) {
      openSignup(true);
      return;
    }
    go({ kind: "pair" });
  };

  const finishSignup = () => {
    if (signupFromPairing) {
      setSignupFromPairing(false);
      go({ kind: "pair" });
      return;
    }
    if (onPasskeyDone) return onPasskeyDone();
    go({ kind: "devices" });
  };

  const cancelSignup = () => {
    setSignupFromPairing(false);
    setSignupStep({ kind: "intro" });
    if (onPasskeyDone) return onPasskeyDone();
    go({ kind: "devices" });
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
  const remoteOn = remoteAccess?.enabled === true;

  const route = routeSummary({
    remoteAccess,
    through,
    tunnelState,
    address,
    machineName,
  });

  const openTab = (tab: AccessTab) => {
    if (tab === "machines") {
      onOpenPeerLinks?.();
      return;
    }
    go({ kind: tab });
  };

  const frame = (
    body: ReactNode,
    opts: { testId?: string; width?: "wide" | "narrow" | "solo" } = {},
  ) => {
    const content = (
      <>
        {look && ["pair", "confirm", "signup", "passkey"].includes(page.kind) ? innerHead(null) : null}
        {snapshot.gatewayOffline ? (
          <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />
        ) : null}
        {refreshFailed ? (
          <p className="nx-ax-err" role="alert" data-testid="devices-refresh-error">
            Couldn't refresh. {error}{" "}
            <Button variant="ghost" size="sm" onClick={() => void refresh()}>
              Try again
            </Button>
          </p>
        ) : null}
        {body}
      </>
    );
    return (
      <TooltipProvider>
        {embedded ? (
          <div className="nx-home nx-ax-page nx-dev-embedded" data-testid="nexus-devices-view" data-page={page.kind}>
            {content}
          </div>
        ) : (
          <DetailPage
            width={opts.width}
            className="nx-ax-page"
            data-testid="nexus-devices-view"
            data-page={page.kind}
          >
            {content}
          </DetailPage>
        )}
      </TooltipProvider>
    );
  };

  const loadState = !shown ? (
    look && !error ? (
      gatewayUrl ? <div className="nx-memory-wait" aria-busy="true" /> : <p className="lens-rows-none">Devices show here once Nexus is connected.</p>
    ) : error ? (
      <StatePanel
        tone="error"
        data-testid="devices-load-error"
        title="Couldn't load devices"
        body={error}
        actions={
          <Button variant="default" onClick={() => void refresh()}>
            Try again
          </Button>
        }
      />
    ) : !gatewayUrl ? (
      <StatePanel
        tone="offline"
        title="Gateway offline"
        body="Devices and remote access show here once this machine's Gateway is connected."
      />
    ) : (
      <StatePanel tone="loading" aria-busy="true" title="Loading…" />
    )
  ) : null;

  // In the rows of Settings each page of this view has its own way back.
  const innerHead = (title: ReactNode, subtitle?: ReactNode) =>
    <InnerHead back="Devices" onBack={() => (onPasskeyDone ? onPasskeyDone() : go({ kind: "devices" }))} title={title} say={subtitle} />;
  const accessHeader = (
    title: ReactNode,
    subtitle: ReactNode,
    actions?: ReactNode,
  ) =>
    look ? innerHead(title, subtitle) : embedded ? null : (
      <PageHeader eyebrow="Access" title={title} subtitle={subtitle} actions={actions} />
    );

  const backHeader = (title: ReactNode, subtitle: ReactNode, label = "Devices") =>
    look ? innerHead(title, subtitle) : embedded ? (
      <BackButton label={label} onClick={() => go({ kind: "devices" })} />
    ) : (
      <PageHeader
        before={<BackButton label={label} onClick={() => go({ kind: "devices" })} />}
        title={title}
        subtitle={subtitle}
      />
    );

  // ── Pair a device (83) and Does the code match? (84) ──────────────────────
  if (page.kind === "pair") {
    return frame(
      <PairDevicePage
        machineName={machineName}
        throughHost={through.host ?? (displayHost(prefillRelayUrl(remoteAccess)) || null)}
        reachState={reachState}
        pairingSupported={pairingSupported({ remoteAccess })}
        publicUrl={remoteAccess ? reachableAddress(remoteAccess) : null}
        overviewError={error}
        enrollments={shown?.enrollments ?? []}
        onClose={() => go({ kind: "devices" })}
        onPaired={(deviceId) => go({ kind: "device", deviceId })}
        onEnableRemoteAccess={handleEnableRemoteAccessFromPairing}
        onChooseAnotherWay={() => go({ kind: "reach" })}
        onIssueEnrollment={handleIssueEnrollment}
        onRefreshOverview={refresh}
        onApproveEnrollment={handleApproveEnrollment}
        onRefuseEnrollment={handleRefuseEnrollment}
        onUpdateGrants={handleUpdateGrants}
      />,
      { width: "narrow" },
    );
  }

  if (page.kind === "confirm") {
    const enrollment = shown?.enrollments.find(
      (item) => item.enrollmentId === page.enrollmentId,
    );
    if (!shown) return frame(loadState, { width: "narrow" });
    if (!enrollment || enrollment.status !== "claimed") {
      return frame(
        <StatePanel
          data-testid="devices-request-gone"
          title="This request is no longer waiting"
          body="It was approved, declined or expired. Ask the device to pair again."
          actions={
            <Button variant="default" onClick={() => go({ kind: "devices" })}>
              Devices
            </Button>
          }
        />,
        { width: "narrow" },
      );
    }
    const key = `pending:${enrollment.enrollmentId}`;
    return frame(
      <CompareCodeStep
        enrollment={enrollment}
        busy={busyKey !== null}
        error={rowErrors[key] ?? null}
        onCancel={() => go({ kind: "devices" })}
        onCodesDiffer={() => {
          setRowError(key, null);
          void runAction(
            `refuse:${enrollment.enrollmentId}`,
            async () => {
              await handleRefuseEnrollment(enrollment.enrollmentId);
              go({ kind: "devices" });
            },
            (message) => setRowError(key, message),
          );
        }}
        onApprove={(picked) => {
          setRowError(key, null);
          void runAction(
            `approve:${enrollment.enrollmentId}`,
            async () => {
              const outcome = await approveWithAccess(
                handleApproveEnrollment,
                handleUpdateGrants,
                enrollment,
                picked,
              );
              go({ kind: "device", deviceId: outcome.deviceId });
              if (outcome.grantsError)
                setRowError(`device:${outcome.deviceId}`, outcome.grantsError);
            },
            (message) => setRowError(key, message),
          );
        }}
      />,
      { width: "narrow" },
    );
  }

  // ── Create your passkey (92) and Set up on your phone (93) ────────────────
  if (page.kind === "signup") {
    return frame(
      <OwnerSignupPage
        ownerName={ownerDisplayName}
        machineName={machineName}
        step={
          signupStep.kind === "waiting-qr" || signupStep.kind === "qr-unreachable"
            ? { kind: "intro", fromPairing: signupFromPairing }
            : signupStep
        }
        onCancel={cancelSignup}
        onDone={finishSignup}
        onStartMachinePasskey={handleStartMachinePasskey}
        onStartPhoneQr={handleStartPhoneQr}
      />,
      { width: "narrow" },
    );
  }

  if (page.kind === "passkey") {
    return frame(
      <PhonePasskeyPage
        ownerName={ownerDisplayName}
        machineName={machineName}
        step={signupStep}
        onCancel={cancelSignup}
        onDone={finishSignup}
        onUseThisMachine={() => void handleStartMachinePasskey()}
        onChangeRemoteAccess={() => (onPasskeyDone ? onPasskeyDone() : go({ kind: "reach" }))}
      />,
      { width: "narrow" },
    );
  }

  // ── Pixel · Phone (85) ────────────────────────────────────────────────────
  if (page.kind === "device") {
    const device = shown?.devices.find((item) => item.deviceId === page.deviceId);
    if (!shown) return frame(loadState);
    if (!device || device.status !== "active") {
      return frame(
        <>
          {accessHeader("Device", "This device is no longer paired.")}
          {embedded ? null : <AccessTabs value="devices" onChange={openTab} reselectable />}
          <StatePanel
            data-testid="devices-device-gone"
            title="This device is no longer paired"
            body="It was removed. Pair it again to give it access."
            actions={
              <Button variant="default" onClick={() => go({ kind: "devices" })}>
                Devices
              </Button>
            }
          />
        </>,
      );
    }
    return frame(
      <DeviceDetail
        key={device.deviceId}
        device={device}
        machineName={machineName}
        remoteOn={remoteOn}
        routeText={route.deviceRoute}
        busy={actionsDisabled}
        error={rowErrors[`device:${device.deviceId}`] ?? null}
        header={accessHeader(
          `${device.label} · ${formatDeviceKindLabel(device.deviceKind)}`,
          `Paired with ${machineName}${formatDay(device.approvedAt) ? ` on ${formatDay(device.approvedAt)}` : ""}.`,
        )}
        tabs={embedded ? null : <AccessTabs value="devices" onChange={openTab} reselectable />}
        onSave={(scopes) => void handleSaveGrants(device, scopes)}
        onRemove={() => void handleRemoveDevice(device)}
      />,
    );
  }

  // ── Owner identity (94) ───────────────────────────────────────────────────
  if (page.kind === "owner") {
    return frame(
      <>
        {backHeader("Owner identity", `Review the passkeys that can approve access to ${machineName}.`)}
        {loadState ?? (
          <OwnerIdentityPanel
            ownerName={ownerDisplayName}
            machineName={machineName}
            ownerEnrolled={ownerEnrolled}
            passkeys={ownerPasskeys}
            busy={actionsDisabled}
            error={rowErrors.owner ?? null}
            onAddPasskey={() => openSignup(false)}
            onRemove={handleRemovePasskey}
            onRevokeEverywhere={handleRevokeOwnerEverywhere}
          />
        )}
      </>,
      { width: "narrow" },
    );
  }

  // ── This machine (95) ─────────────────────────────────────────────────────
  if (page.kind === "machine") {
    const gatewayConnected = snapshot.status?.connected === true && !snapshot.gatewayOffline;
    return frame(
      <>
        {backHeader("This machine", `See where ${machineName} is reachable and manage its links.`)}
        <Panel
          data-testid="devices-machine-card"
          title={
            <>
              <span data-testid="devices-machine-name">{machineName}</span>
              {shown ? (
                <Tooltip
                  className="nx-dev-tip"
                  side="bottom"
                  label={
                    <dl className="nx-dev-facts">
                      <dt>Node key</dt>
                      <dd>{shortKey(signingFingerprint)}</dd>
                      <dt>Setting rev.</dt>
                      <dd>{remoteAccess?.policyRevision ?? "—"}</dd>
                    </dl>
                  }
                >
                  <button type="button" className="nx-dev-info" aria-label="About this machine">
                    <Info size={13} aria-hidden="true" />
                  </button>
                </Tooltip>
              ) : null}
            </>
          }
        >
          <ListRow
            testId="machine-local-connection"
            leading={<Monitor size={18} aria-hidden="true" />}
            title="Local connection"
            subtitle={`This machine · ${gatewayConnected ? "Connected" : "Not connected"}`}
            trailing={
              <StatusPill tone={gatewayConnected ? "good" : "default"}>
                {gatewayConnected ? "Online" : "Offline"}
              </StatusPill>
            }
            onClick={onOpenSettings ? () => onOpenSettings("gateway") : undefined}
          />
          <ListRow
            testId="machine-remote-access"
            leading={<Radio size={18} aria-hidden="true" />}
            title="Remote access"
            subtitle={remoteAccess ? route.machineLine : "Loading…"}
            chevron
            onClick={() => go({ kind: "reach" })}
          />
          <ListRow
            testId="machine-linked-machines"
            leading={<Network size={18} aria-hidden="true" />}
            title="Linked machines"
            subtitle="Review invitations and permissions"
            chevron
            onClick={() => onOpenPeerLinks?.()}
          />
          <ListRow
            testId="machine-owner-identity"
            leading={<KeyRound size={18} aria-hidden="true" />}
            title="Owner identity"
            subtitle={
              ownerEnrolled
                ? `${ownerDisplayName} · ${countWord(ownerPasskeys.length, true)} passkey${ownerPasskeys.length === 1 ? "" : "s"}`
                : `${ownerDisplayName} · No passkey yet`
            }
            chevron
            onClick={() => go({ kind: "owner" })}
          />
        </Panel>
      </>,
      { width: "narrow" },
    );
  }

  // ── Waiting devices (97) ──────────────────────────────────────────────────
  if (page.kind === "waiting") {
    return frame(
      <>
        {backHeader("Waiting devices", "Check each device before allowing it to connect.")}
        {loadState ?? (
          <div className="nx-stack">
            <Panel
              title={
                claimedEnrollments.length === 0
                  ? "No requests"
                  : `${countWord(claimedEnrollments.length, true)} request${claimedEnrollments.length === 1 ? "" : "s"}`
              }
              data-testid="devices-waiting"
            >
              {claimedEnrollments.length === 0 ? (
                <p className="nx-panel-note">
                  No device is waiting. A device asks to pair after it scans your code.
                </p>
              ) : null}
              {claimedEnrollments.map((claim) => {
                const key = `pending:${claim.enrollmentId}`;
                const asked = formatSeenWords(claim.claimedAt);
                const label = claim.label?.trim() || "New device";
                return (
                  <div key={claim.enrollmentId} data-testid={`pending-claim-${claim.enrollmentId}`}>
                    <ListRow
                      leading={<DeviceIcon kind={claim.deviceKind} size={18} />}
                      title={label}
                      subtitle={`${formatDeviceKindLabel(claim.deviceKind)} · ${asked ? `Requested ${asked}` : "Requested now"}`}
                      trailing={<StatusPill tone="warning">Waiting</StatusPill>}
                      onClick={() => go({ kind: "confirm", enrollmentId: claim.enrollmentId })}
                    />
                    <div className="nx-ax-actions nx-ax-pending-actions">
                      <Button
                        variant="default"
                        disabled={actionsDisabled}
                        onClick={() => handleDecline(claim.enrollmentId, label)}
                      >
                        Decline
                      </Button>
                      <Button
                        variant="primary"
                        disabled={actionsDisabled}
                        onClick={() => go({ kind: "confirm", enrollmentId: claim.enrollmentId })}
                      >
                        <Focus size={16} aria-hidden="true" />
                        Compare code
                      </Button>
                    </div>
                    {rowErrors[key] ? (
                      <p className="nx-ax-err" role="alert" data-testid={`pending-error-${claim.enrollmentId}`}>
                        {rowErrors[key]}
                      </p>
                    ) : null}
                  </div>
                );
              })}
              {declined ? (
                <InsetBox role="status" testId="devices-declined">
                  <p>Request from {declined} declined.</p>
                </InsetBox>
              ) : null}
            </Panel>
            <Panel title="Your devices">
              {nonOwnerDevices.length === 0 ? (
                <p className="nx-panel-note">No paired devices yet.</p>
              ) : (
                nonOwnerDevices.map((device) => (
                  <ListRow
                    key={device.deviceId}
                    leading={<DeviceIcon kind={device.deviceKind} size={18} />}
                    title={device.label}
                    subtitle={lastActive(device)}
                    chevron
                    onClick={() => go({ kind: "device", deviceId: device.deviceId })}
                  />
                ))
              )}
            </Panel>
          </div>
        )}
      </>,
      { width: "narrow" },
    );
  }

  // ── Remote access (86) ────────────────────────────────────────────────────
  if (page.kind === "reach") {
    return frame(
      <>
        {accessHeader("Remote access", `Control how phones and browsers reach ${machineName}.`)}
        {embedded ? null : <AccessTabs value="reach" onChange={openTab} />}
        {loadState ?? (
          <>
            <AccessLead
              testId="reach-lead"
              eyebrow="Current route"
              title={route.title}
              body={
                <>
                  {route.body}
                  {address ? (
                    <>
                      {" "}
                      Reachable at <span className="nx-dev-mono">{address}</span>.
                    </>
                  ) : null}
                </>
              }
              diagram={
                <NodeDiagram
                  live={route.live}
                  label={route.title}
                  nodes={[
                    <Monitor key="machine" size={24} />,
                    route.kind === "relay" ? (
                      <Cloud key="route" size={24} />
                    ) : (
                      <Globe key="route" size={24} />
                    ),
                    <Smartphone key="phone" size={24} />,
                  ]}
                />
              }
            />
            {tunnelState === "error" ? (
              <p className="nx-ax-err" role="alert" data-testid="devices-tunnel-error">
                {formatTunnelError(tunnel?.lastError)}
              </p>
            ) : null}
            {remoteAccess ? (
              <div className="nx-split">
                <ReachForm
                  key={`${remoteAccess.policyRevision}:${remoteAccess.enabled}`}
                  machineName={machineName}
                  policy={remoteAccess}
                  busy={busyKey === "save-ra"}
                  disabled={actionsDisabled && busyKey !== "save-ra"}
                  onCancel={() => go({ kind: "devices" })}
                  onApply={handleApplyReach}
                />
                <Panel title="Who can connect">
                  <ListRow
                    leading={<Smartphone size={18} aria-hidden="true" />}
                    title={
                      nonOwnerDevices.length === 1
                        ? "One paired device"
                        : `${nonOwnerDevices.length === 0 ? "No" : nonOwnerDevices.length} paired devices`
                    }
                    subtitle="Manage individual permissions"
                    chevron
                    onClick={() => go({ kind: "devices" })}
                  />
                  <ListRow
                    testId="devices-links-row"
                    leading={<Network size={18} aria-hidden="true" />}
                    title="Machine links"
                    subtitle="These keep working independently"
                    chevron
                    onClick={() => onOpenPeerLinks?.()}
                  />
                  <p className="nx-ax-note">
                    A relay forwards traffic between devices. Review the service and address
                    before enabling it.
                  </p>
                </Panel>
              </div>
            ) : null}
          </>
        )}
      </>,
    );
  }

  if (look) {
    const linked = linkCount === 0 ? "No other computer is linked." : `${countWord(linkCount, true)} linked.`;
    return frame(loadState ?? <>
      <RowGroup title="This computer">
        {remoteAccess ? <ReachForm key={`${remoteAccess.policyRevision}:${remoteAccess.enabled}`} machineName={machineName} policy={remoteAccess}
          busy={busyKey === "save-ra"} disabled={actionsDisabled && busyKey !== "save-ra"} onCancel={() => {}} onApply={handleApplyReach} /> : null}
        {address ? <SettingLine label="Reached at"><span className="nx-dev-mono">{address}</span></SettingLine> : null}
        {tunnelState === "error" ? <p role="alert" data-tone="bad">{formatTunnelError(tunnel?.lastError)}</p> : null}
        <SettingLine label={<span data-testid="devices-machine-name">{machineName}</span>} hint="How it is reached, and what it is linked to." lead={<Monitor />} onOpen={() => go({ kind: "machine" })} />
      </RowGroup>
      <RowGroup title="Your devices" rowId="your-devices" data-testid="devices-yours"
        action={<RowButton data-testid="devices-pair-btn" disabled={actionsDisabled} onClick={openPair}><Plus aria-hidden="true" />Add a device</RowButton>}>
        {nonOwnerDevices.map((device) => {
          const online = deviceOnline(device, remoteOn);
          const seen = formatSeenWords(device.lastSeenAt);
          return <SettingLine key={device.deviceId} data-testid={`paired-device-${device.deviceId}`} label={device.label} lead={<DeviceIcon kind={device.deviceKind} size={17} />}
            hint={`${formatDeviceKindLabel(device.deviceKind)}. ${seen ? `Used ${seen}.` : "Not used yet."}`} onOpen={() => go({ kind: "device", deviceId: device.deviceId })}>
            <StateWord tone={online ? "good" : undefined}>{online ? "Online" : "Offline"}</StateWord></SettingLine>;
        })}
        {claimedEnrollments.length ? <SettingLine label={claimedEnrollments.length === 1 ? "Somebody asks to connect" : `${countWord(claimedEnrollments.length, true)} ask to connect`}
          hint="Compare the codes before you let it in." lead={<ScanLine />} data-testid="devices-pending-requests"
          onOpen={() => go(claimedEnrollments.length === 1 ? { kind: "confirm", enrollmentId: claimedEnrollments[0]!.enrollmentId } : { kind: "waiting" })}>
          <StateWord tone="warn">Waiting</StateWord></SettingLine> : null}
        {!nonOwnerDevices.length && !claimedEnrollments.length ? <p className="lens-rows-none" data-testid="devices-empty">No devices yet. Add your phone or a browser to reach your agents from anywhere.</p> : null}
        {revokedDevices.length ? <details className="nx-removed-devices" data-testid="devices-removed">
          <summary>Removed devices <em>{revokedDevices.length}</em></summary>
          {revokedDevices.map((device) => {
            const removed = formatSeenWords(device.revokedAt);
            return <SettingLine key={device.deviceId} data-testid={`revoked-device-${device.deviceId}`} label={device.label} lead={<DeviceIcon kind={device.deviceKind} size={17} />}
              hint={removed ? `Removed ${removed}.` : "Removed."} />;
          })}
        </details> : null}
      </RowGroup>
      <RowGroup title="Owner" rowId="owner" data-testid="devices-owner-group">
        <SettingLine label={ownerDisplayName} hint="Signed in on this computer." lead={<UserRound />} data-testid="devices-owner-row" onOpen={() => go({ kind: "owner" })} />
        {MULTI_PASSKEY_OWNER || !ownerEnrolled ? <SettingLine label={ownerEnrolled ? "Add a passkey" : "Make your passkey"} hint="Your phone or a security key."
          lead={<Fingerprint />} data-testid="devices-add-passkey" onOpen={() => openSignup(false)} /> : null}
        <SettingLine label="Your computers" hint={linked} lead={<Network />} data-testid="devices-open-peer-links" onOpen={() => onOpenPeerLinks?.()} />
      </RowGroup>
    </>);
  }

  // ── Devices & remote access (82) ──────────────────────────────────────────
  const pendingRow =
    claimedEnrollments.length === 0 ? null : claimedEnrollments.length === 1 ? (
      <ListRow
        testId={`pending-claim-${claimedEnrollments[0]!.enrollmentId}`}
        leading={<ScanLine size={18} aria-hidden="true" />}
        title="Pending request"
        subtitle="Compare codes before approving"
        chevron
        onClick={() =>
          go({ kind: "confirm", enrollmentId: claimedEnrollments[0]!.enrollmentId })
        }
      />
    ) : (
      <ListRow
        testId="devices-pending-requests"
        leading={<ScanLine size={18} aria-hidden="true" />}
        title={`${countWord(claimedEnrollments.length, true)} pending requests`}
        subtitle="Compare codes before approving"
        chevron
        onClick={() => go({ kind: "waiting" })}
      />
    );

  return frame(
    <>
      {accessHeader(
        "Devices & remote access",
        "Manage who can reach this machine and what they can do.",
        <Button
          variant="primary"
          data-testid="devices-pair-btn"
          disabled={actionsDisabled}
          onClick={openPair}
        >
          <Plus size={16} aria-hidden="true" />
          Pair a device
        </Button>,
      )}
      {embedded ? null : <AccessTabs value="devices" onChange={openTab} />}
      {loadState ?? (
        <>
          <AccessLead
            testId="devices-lead"
            eyebrow="This machine"
            title={<span data-testid="devices-machine-name">{machineName}</span>}
            body={route.leadBody}
            action={
              <Button
                variant="default"
                data-testid="devices-manage-access"
                onClick={() => go({ kind: "reach" })}
              >
                <SlidersHorizontal size={16} aria-hidden="true" />
                Manage access
              </Button>
            }
            diagram={
              <NodeDiagram
                live={route.live}
                label={route.title}
                nodes={[
                  <Monitor key="machine" size={24} />,
                  route.kind === "relay" ? (
                    <Radio key="route" size={24} />
                  ) : (
                    <Globe key="route" size={24} />
                  ),
                  <Smartphone key="phone" size={24} />,
                ]}
              />
            }
          />
          <div className="nx-split">
            <Panel title="Your devices" data-testid="devices-yours">
              {nonOwnerDevices.length === 0 && !pendingRow ? (
                <StatePanel
                  data-testid="devices-empty"
                  title="No devices yet"
                  body="Pair your phone or a browser to check on your agents from anywhere."
                />
              ) : null}
              {nonOwnerDevices.map((device) => {
                const online = deviceOnline(device, remoteOn);
                return (
                  <ListRow
                    key={device.deviceId}
                    testId={`paired-device-${device.deviceId}`}
                    leading={<DeviceIcon kind={device.deviceKind} size={18} />}
                    title={`${device.label} · ${formatDeviceKindLabel(device.deviceKind)}`}
                    subtitle={lastActive(device)}
                    trailing={
                      <StatusPill tone={online ? "good" : "default"}>
                        {online ? "Online" : "Offline"}
                      </StatusPill>
                    }
                    onClick={() => go({ kind: "device", deviceId: device.deviceId })}
                  />
                );
              })}
              {pendingRow}
              {revokedDevices.length > 0 ? (
                <details className="nx-dev-fold" data-testid="devices-removed">
                  <summary>
                    <ChevronRight size={13} aria-hidden="true" className="nx-dev-chev" />
                    <span>Removed</span>
                    <span className="nx-dev-muted">{revokedDevices.length}</span>
                  </summary>
                  {revokedDevices.map((device) => {
                    const removed = formatSeenWords(device.revokedAt);
                    return (
                      <ListRow
                        key={device.deviceId}
                        className="nx-dev-row-removed"
                        testId={`revoked-device-${device.deviceId}`}
                        leading={<DeviceIcon kind={device.deviceKind} size={18} />}
                        title={device.label}
                        subtitle={removed ? `Removed ${removed}` : "Removed"}
                      />
                    );
                  })}
                </details>
              ) : null}
            </Panel>
            <Panel title="Owner" data-testid="devices-owner-group">
              <ListRow
                testId="devices-owner-row"
                leading={<UserRound size={18} aria-hidden="true" />}
                title={ownerDisplayName}
                subtitle={`Signed in on ${machineName}`}
                trailing={<StatusPill>Owner</StatusPill>}
                onClick={() => go({ kind: "owner" })}
              />
              {MULTI_PASSKEY_OWNER || !ownerEnrolled ? (
                <ListRow
                  testId="devices-add-passkey"
                  leading={<Fingerprint size={18} aria-hidden="true" />}
                  title={ownerEnrolled ? "Add a passkey" : "Create your passkey"}
                  subtitle="Phone or security key"
                  chevron
                  disabled={actionsDisabled}
                  onClick={() => openSignup(false)}
                />
              ) : null}
              <ListRow
                testId="devices-open-peer-links"
                leading={<Network size={18} aria-hidden="true" />}
                title="Your machines"
                subtitle={
                  linkCount === 0
                    ? "No linked machines"
                    : `${countWord(linkCount, true)} linked machine${linkCount === 1 ? "" : "s"}`
                }
                chevron
                onClick={() => onOpenPeerLinks?.()}
              />
              {onOpenSettings ? (
                <ListRow
                  testId="devices-all-settings"
                  leading={<Settings size={18} aria-hidden="true" />}
                  title="All Nexus settings"
                  subtitle="Memory, voice and Gateway"
                  chevron
                  onClick={() => onOpenSettings()}
                />
              ) : null}
            </Panel>
          </div>
        </>
      )}
    </>,
  );
}

/** What the route says on the lead cards, the device page and This machine. */
function routeSummary({
  remoteAccess,
  through,
  tunnelState,
  address,
  machineName,
}: {
  remoteAccess: RemoteAccessPolicy | null;
  through: ReturnType<typeof throughLabel>;
  tunnelState: string | null;
  address: string | null;
  machineName: string;
}): {
  kind: ThroughKind;
  live: boolean;
  title: string;
  body: string;
  leadBody: string;
  deviceRoute: string;
  machineLine: string;
} {
  const on = remoteAccess?.enabled === true;
  const relay = through.kind === "relay";
  const via = relay
    ? "through a relay"
    : through.isLocalOnly
      ? "on your network only"
      : `through ${through.host ?? "your address"}`;
  if (!on) {
    return {
      kind: through.kind,
      live: false,
      title: "Remote access is off",
      body: `Paired devices can't reach ${machineName} until you turn remote access on.`,
      leadBody: "Remote access is off, so paired devices can't connect. You can turn it on here.",
      deviceRoute: "Remote access is off",
      machineLine: "Off",
    };
  }
  const title = relay
    ? tunnelState === "connected"
      ? "Relay connected"
      : tunnelState === "connecting"
        ? "Relay connecting"
        : tunnelState === "error"
          ? "Relay not connected"
          : "Relay"
    : through.isLocalOnly
      ? "Your network only"
      : address
        ? `${through.name} connected`
        : `${through.name}: no address yet`;
  const live = Boolean(address) || through.isLocalOnly;
  return {
    kind: through.kind,
    live,
    title,
    body: through.isLocalOnly
      ? `Only devices on your network can reach ${machineName}.`
      : address
        ? `Paired devices can reach ${machineName} while this machine is online.`
        : `${machineName} has no address phones can use yet.`,
    leadBody: `Your paired devices connect ${via}. You can turn access off here.`,
    deviceRoute: relay
      ? "Through your relay"
      : through.isLocalOnly
        ? "On your network"
        : `Through ${through.host ?? through.name}`,
    machineLine: `${relay ? "Relay" : through.name} · Enrolled devices only`,
  };
}

/** device page: what it can do (staged), device information, remove. */
function DeviceDetail({
  device,
  machineName,
  remoteOn,
  routeText,
  busy,
  error,
  header,
  tabs,
  onSave,
  onRemove,
}: {
  device: OwnerDevice;
  machineName: string;
  remoteOn: boolean;
  routeText: string;
  busy: boolean;
  error: string | null;
  header: ReactNode;
  tabs: ReactNode;
  onSave: (scopes: DeviceScope[]) => void;
  onRemove: () => void;
}) {
  const shownScopes = (scopes: readonly DeviceScope[]) =>
    SHOWN_SCOPES.map(({ scope }) => scope).filter((scope) => scopes.includes(scope));
  const [picked, setPicked] = useState<DeviceScope[]>(() => shownScopes(device.scopes));
  const savedKey = shownScopes(device.scopes).join(",");
  useEffect(() => {
    setPicked(shownScopes(device.scopes));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedKey]);
  const [confirming, setConfirming] = useState(false);
  const changed = shownScopes(picked).join(",") !== savedKey;
  const online = deviceOnline(device, remoteOn);
  const seen = formatSeenWords(device.lastSeenAt);
  return (
    <>
      {header}
      {tabs}
      <div className="nx-split" data-testid={`device-detail-${device.deviceId}`}>
        <Panel title="What it can do">
          <div role="group" aria-label="What it can do">
            {DEVICE_SCOPE_CHOICES.map(({ scope, label, description }) => (
              <ChoiceLine
                key={scope}
                type="checkbox"
                title={label}
                description={description}
                checked={picked.includes(scope)}
                disabled={busy}
                testId={`device-scope-${scope}`}
                onChange={(on) =>
                  setPicked((prev) =>
                    on ? [...prev.filter((s) => s !== scope), scope] : prev.filter((s) => s !== scope),
                  )
                }
              />
            ))}
          </div>
          <Button
            variant="primary"
            className="nx-ax-panel-action"
            disabled={busy || !changed}
            data-testid="device-save-access"
            onClick={() => onSave(shownScopes(picked))}
          >
            Save access
          </Button>
        </Panel>
        <Panel title="Device information">
          <ListRow
            leading={<Radio size={18} aria-hidden="true" />}
            title={online ? "Connected" : "Not connected"}
            subtitle={routeText}
            trailing={
              <StatusPill tone={online ? "good" : "default"}>
                {online ? "Online" : "Offline"}
              </StatusPill>
            }
          />
          <ListRow
            leading={<Clock4 size={18} aria-hidden="true" />}
            title="Last seen"
            subtitle={seen ? capitalize(seen) : "Not seen yet"}
          />
          <Button
            variant="default"
            className="nx-ax-panel-action"
            disabled={busy}
            aria-expanded={confirming}
            data-testid="device-remove"
            onClick={() => setConfirming((open) => !open)}
          >
            <Trash2 size={16} aria-hidden="true" />
            Remove this device
          </Button>
          {confirming ? (
            <InsetBox testId="device-remove-confirm">
              <p>
                Disconnect this {formatDeviceKindLabel(device.deviceKind).toLowerCase()} from{" "}
                {machineName}?
              </p>
              <Button
                variant="default"
                disabled={busy}
                data-testid="device-confirm-removal"
                onClick={onRemove}
              >
                Confirm removal
              </Button>
            </InsetBox>
          ) : null}
        </Panel>
      </div>
      {error ? (
        <p className="nx-ax-err" role="alert" data-testid={`device-error-${device.deviceId}`}>
          {error}
        </p>
      ) : null}
    </>
  );
}

/** owner identity: the owner's passkeys, each removable after a confirm. */
function OwnerIdentityPanel({
  ownerName,
  machineName,
  ownerEnrolled,
  passkeys,
  busy,
  error,
  onAddPasskey,
  onRemove,
  onRevokeEverywhere,
}: {
  ownerName: string;
  machineName: string;
  ownerEnrolled: boolean;
  passkeys: OwnerDevice[];
  busy: boolean;
  error: string | null;
  onAddPasskey: () => void;
  onRemove: (device: OwnerDevice) => Promise<boolean>;
  onRevokeEverywhere: () => Promise<boolean>;
}) {
  const [confirm, setConfirm] = useState<string | "everywhere" | null>(null);
  const target = passkeys.find((pk) => pk.deviceId === confirm) ?? null;
  return (
    <div className="nx-stack">
      <Panel
        title={ownerName}
        data-testid="devices-owner-passkeys"
        action={
          MULTI_PASSKEY_OWNER || !ownerEnrolled ? (
            <Button variant="default" size="sm" disabled={busy} onClick={onAddPasskey}>
              <Plus size={16} aria-hidden="true" />
              Add passkey
            </Button>
          ) : null
        }
      >
        {!ownerEnrolled ? (
          <ListRow
            leading={<Monitor size={18} aria-hidden="true" />}
            title="Signed in on this machine"
            subtitle="Automatic. Nothing to sign in to here."
          />
        ) : passkeys.length === 0 ? (
          <ListRow
            leading={<KeyRound size={18} aria-hidden="true" />}
            title="Signed up with passkey"
            subtitle="Your devices sign in with it."
          />
        ) : (
          passkeys.map((pk) => {
            const created = formatDay(pk.createdAt);
            const used = formatSeenWords(pk.lastSeenAt);
            return (
              <ListRow
                key={pk.deviceId}
                testId={`owner-passkey-${pk.deviceId}`}
                leading={
                  pk.deviceKind === "phone" ? (
                    <Smartphone size={18} aria-hidden="true" />
                  ) : (
                    <Laptop size={18} aria-hidden="true" />
                  )
                }
                title={pk.label}
                subtitle={`${created ? `Created ${created}` : "Created"} · ${used ? `Last used ${used}` : "Not used yet"}`}
                chevron
                disabled={busy}
                onClick={() => setConfirm(pk.deviceId)}
              />
            );
          })
        )}
        {ownerEnrolled ? (
          <Button
            variant="ghost"
            className="nx-ax-panel-action"
            disabled={busy}
            data-testid="owner-revoke-everywhere"
            onClick={() => setConfirm("everywhere")}
          >
            Revoke everywhere
          </Button>
        ) : null}
      </Panel>
      {target ? (
        <ConfirmCard
          testId="owner-remove-confirm"
          icon={<KeyRound size={24} />}
          title={`Remove ${target.label}?`}
          body="This passkey will no longer approve a connection. Your other passkeys will still work."
          actions={
            <>
              <Button variant="default" disabled={busy} onClick={() => setConfirm(null)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={busy}
                data-testid="owner-confirm-remove"
                onClick={() =>
                  void onRemove(target).then((ok) => {
                    if (ok) setConfirm(null);
                  })
                }
              >
                Remove
              </Button>
            </>
          }
        />
      ) : confirm === "everywhere" ? (
        <ConfirmCard
          testId="owner-revoke-everywhere-confirm"
          icon={<KeyRound size={24} />}
          title="Revoke every passkey?"
          body={`No passkey will approve a connection to ${machineName} or your other machines until you sign up again.`}
          actions={
            <>
              <Button variant="default" disabled={busy} onClick={() => setConfirm(null)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={busy}
                data-testid="owner-confirm-revoke-everywhere"
                onClick={() =>
                  void onRevokeEverywhere().then((ok) => {
                    if (ok) setConfirm(null);
                  })
                }
              >
                Revoke everywhere
              </Button>
            </>
          }
        />
      ) : null}
      {error ? (
        <p className="nx-ax-err" role="alert" data-testid="owner-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** Reach panel: remote access on/off and the route, applied together. */
function ReachForm({
  machineName,
  policy,
  busy,
  disabled,
  onCancel,
  onApply,
}: {
  machineName: string;
  policy: RemoteAccessPolicy;
  busy: boolean;
  disabled: boolean;
  onCancel: () => void;
  onApply: (input: {
    enabled: boolean;
    carrierMode?: RemoteAccessCarrierMode;
    publicUrl?: string | null;
    relayUrl?: string | null;
    relayConsentAccepted?: boolean;
  }) => Promise<string | null>;
}) {
  const look = useSettingsLook();
  const savedChoice = reachOptionOf(policy);
  const [enabled, setEnabled] = useState(policy.enabled);
  const [choice, setChoice] = useState<ReachOptionKind>(savedChoice);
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
  const savedValue =
    savedChoice === "self_hosted_relay" ? prefillRelayUrl(policy) ?? "" : policy.publicUrl ?? "";
  const changed =
    enabled !== policy.enabled ||
    choice !== savedChoice ||
    (needsInput && value.trim() !== savedValue.trim());
  const canApply =
    !busy && !disabled && changed && (!needsInput || checkAddress(choice, value) === null);

  const apply = async () => {
    setTouched(true);
    if (needsInput && checkAddress(choice, value) !== null) return;
    setServerError(null);
    let payload: Parameters<typeof onApply>[0];
    if (choice === "none") {
      payload = { enabled, carrierMode: "direct", publicUrl: null, relayUrl: null };
    } else if (choice === "egregore_relay") {
      payload = {
        enabled,
        carrierMode: "relay",
        publicUrl: null,
        relayUrl: OPT_IN_EGREGORE_RELAY_URL,
        relayConsentAccepted: true,
      };
    } else if (choice === "self_hosted_relay") {
      payload = { enabled, carrierMode: "relay", publicUrl: null, relayUrl: relayUrl.trim() };
    } else {
      payload = { enabled, carrierMode: choice, publicUrl: publicUrl.trim() };
    }
    if (choice === savedChoice && !needsInput && enabled !== policy.enabled && choice !== "egregore_relay") {
      // Only the switch changed: keep the saved route exactly as it is.
      payload = enabled ? turnOnPayload(policy) : { enabled: false };
    }
    const failure = await onApply(payload);
    if (failure) setServerError(failure);
  };

  if (look) {
    const waits = choice !== savedChoice || (needsInput && value.trim() !== savedValue.trim());
    const way = REACH_OPTIONS.find((option) => option.value === choice)!;
    const turn = async (on: boolean) => {
      setServerError(null);
      // The way they connect stays exactly as it was saved.
      const failure = await onApply(on ? turnOnPayload(policy) : { enabled: false });
      if (failure) setServerError(failure);
    };
    return <>
      <SettingLine label="Remote access" lead={<Radio />} rowId="remote-access"
        hint={policy.enabled ? "Your devices can connect." : "Your devices can’t connect until you turn it on."}>
        <OnOff label="Remote access" value={policy.enabled} disabled={busy || disabled} data-testid="ra-switch" onChange={(on) => void turn(on)} />
      </SettingLine>
      <SettingLine label="How they connect" rowId="how-they-connect" hint={REACH_WORDS[choice][1]} lead={<way.Icon />} stacked>
        <OneOf label="How they connect" value={choice} disabled={busy || disabled} testid="reach-option"
          options={REACH_OPTIONS.map((option) => ({ value: option.value, label: REACH_WORDS[option.value][0] }))}
          onChange={(next) => { setChoice(next); setServerError(null); setTouched(false); }} />
      </SettingLine>
      {needsInput ? <SettingLine label="Its address" stacked>
        <TextField aria-label="Address" aria-invalid={fieldError ? true : undefined} value={value} placeholder="https://" onChange={(event) => {
          setTouched(true);
          setServerError(null);
          if (choice === "self_hosted_relay") setRelayUrl(event.target.value);
          else setPublicUrl(event.target.value);
        }} />
      </SettingLine> : null}
      {choice === "egregore_relay" && waits ? <p className="lens-rows-after">{RELAY_CONSENT_WORDING} {RELAY_CONSENT_DETAIL}</p> : null}
      <SaveLine changed={waits} saving={busy} canSave={canApply} error={fieldError} onSave={() => void apply()} onUndo={() => {
        setChoice(savedChoice);
        setTouched(false);
        setServerError(null);
        setPublicUrl(policy.publicUrl ?? "");
        setRelayUrl(savedChoice === "self_hosted_relay" ? prefillRelayUrl(policy) ?? "" : "");
      }} />
    </>;
  }
  return (
    <Panel title={`Reach ${machineName}`} data-testid="devices-reach-panel">
      <ChoiceLine
        type="checkbox"
        title="Remote access"
        description="Turn off to disconnect phones and browsers immediately."
        checked={enabled}
        disabled={busy || disabled}
        testId="ra-switch"
        onChange={setEnabled}
      />
      <div role="radiogroup" aria-label="How phones and browsers reach this machine">
        {REACH_OPTIONS.map(({ value: optValue, label, hint }) => (
          <ChoiceLine
            key={optValue}
            type="radio"
            name="nx-reach-route"
            title={label}
            description={hint}
            checked={choice === optValue}
            disabled={busy || disabled}
            testId={`reach-option-${optValue}`}
            onChange={() => {
              setChoice(optValue);
              setServerError(null);
              setTouched(false);
            }}
          />
        ))}
      </div>
      {choice === "egregore_relay" ? (
        <InsetBox>
          <Shield size={14} aria-hidden="true" />
          <p>{RELAY_CONSENT_WORDING}</p>
          <Tooltip className="nx-dev-tip" side="bottom" label={RELAY_CONSENT_DETAIL}>
            <button type="button" className="nx-dev-info" aria-label="What Egregore counts">
              <Info size={13} aria-hidden="true" />
            </button>
          </Tooltip>
        </InsetBox>
      ) : null}
      {needsInput ? (
        <label className="nx-ax-field">
          HTTPS address
          <Input
            className="nx-dev-mono"
            aria-invalid={fieldError ? true : undefined}
            value={value}
            placeholder="https://"
            spellCheck={false}
            onChange={(event) => {
              setTouched(true);
              setServerError(null);
              if (choice === "self_hosted_relay") setRelayUrl(event.target.value);
              else setPublicUrl(event.target.value);
            }}
          />
        </label>
      ) : null}
      {fieldError ? (
        <p className="nx-ax-err" role="alert" data-testid="reach-field-error">
          {fieldError}
        </p>
      ) : null}
      <div className="nx-ax-actions">
        <Button variant="default" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          variant="primary"
          disabled={!canApply}
          data-testid="reach-apply"
          onClick={() => void apply()}
        >
          {busy ? "Applying…" : "Apply changes"}
        </Button>
      </div>
    </Panel>
  );
}
