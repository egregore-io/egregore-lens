import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
} from "react";
import {
  ChevronDown,
  ChevronRight,
  Globe,
  Monitor,
  Smartphone,
  Upload,
} from "lucide-react";
import { Input } from "@/ui/design/primitives/controls";
import { OperatorFace, type OperatorAvatar } from "@/ui/design/primitives/display";
import {
  PROFILE_CLEANUP_WARNING,
  useOperatorProfile,
  type OperatorProfileDevice,
  type OperatorProfileRecord,
} from "@/stores/extensions/operatorProfile";
import type { NativeSettingsRenderProps } from "./nativeSettingsTypes";
import { useProfileSections } from "./profileSectionRegistry";
import "./yourProfile.css";

const MAX_SHOWN_DEVICES = 3;
const MAX_SHOWN_PASSKEYS = 3;
const MAX_DISPLAY_NAME_LENGTH = 40;
const MAX_AVATAR_BYTES = 65_536;
const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

const PROFILE_LOAD_ERROR = "Your profile can't be read right now.";
const DEVICES_LOAD_ERROR = "Your devices can't be read right now.";
const PROFILE_SAVE_ERROR = "That could not be saved. Try again.";

class ProfileValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileValidationError";
  }
}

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

function formatError(error: unknown, fallback: string, action: string): string {
  if (error instanceof ProfileValidationError) {
    return error.message;
  }
  console.warn(`[YourProfile] ${action} (${buildDiagnosticSummary(error)})`);
  return fallback;
}

function validateDisplayName(trimmed: string, allowEmpty = true): string | null {
  if (!trimmed) return allowEmpty ? null : "Enter your name.";
  if (trimmed.length > MAX_DISPLAY_NAME_LENGTH) {
    return `Name must be ${MAX_DISPLAY_NAME_LENGTH} characters or fewer.`;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return "Name can't contain control characters.";
    }
  }
  return null;
}

function validateEmail(trimmed: string): string | null {
  if (!trimmed) return null;
  if (trimmed.length > 254) {
    return "Enter a valid email address.";
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return "Enter a valid email address.";
    }
  }
  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf("@")) {
    return "Enter a valid email address.";
  }
  const domain = trimmed.slice(atIndex + 1);
  if (!domain || !domain.includes(".") || domain.startsWith(".") || domain.endsWith(".")) {
    return "Enter a valid email address.";
  }
  return null;
}

function buildHeroWavePaths(): string[] {
  const count = 26;
  const w = 600;
  const h = 180;
  const amp = 62;
  const paths: string[] = [];
  for (let i = 0; i < count; i += 1) {
    let d = "";
    for (let x = 0; x <= w; x += 10) {
      const t = x / w;
      const env = Math.sin(Math.PI * t);
      const y = h / 2 + Math.sin(t * 5 + i * 0.11) * amp * env * (0.35 + i / count);
      d += `${d ? "L" : "M"}${x} ${y.toFixed(1)}`;
    }
    paths.push(d);
  }
  return paths;
}

const HERO_WAVE_PATHS = buildHeroWavePaths();

function randomIdenticonSeed(): string {
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const bytes = new Uint8Array(8);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function formatDeviceTimestamp(ts: number | null, nowMs: number): string {
  if (!ts || !Number.isFinite(ts)) return "Signed in";
  const diffMs = Math.max(0, nowMs - ts);
  if (diffMs < 2 * 60_000) return "Just now";
  const date = new Date(ts);
  const today = new Date(nowMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const isSameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate();
  if (isSameDay) return `Today, ${hh}:${mm}`;
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();
  if (isYesterday) return `Yesterday, ${hh}:${mm}`;
  const days = Math.floor(diffMs / 86_400_000);
  if (days < 7) {
    const weekday = date.toLocaleDateString(undefined, { weekday: "long" });
    return `${weekday}, ${hh}:${mm}`;
  }
  return date.toLocaleDateString(undefined, { day: "numeric", month: "long" });
}

function DeviceKindIcon({ kind }: { kind: OperatorProfileDevice["deviceKind"] }) {
  if (kind === "phone") return <Smartphone size={17} aria-hidden="true" />;
  if (kind === "browser") return <Globe size={17} aria-hidden="true" />;
  return <Monitor size={17} aria-hidden="true" />;
}

function arrayBufferToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function dataUrlToAvatar(dataUrl: string): OperatorAvatar | null {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) return null;
  const mime = match[1] as "image/png" | "image/jpeg" | "image/webp";
  const data = match[2]!;
  const approxBytes = Math.floor((data.length * 3) / 4);
  if (approxBytes <= 0 || approxBytes > MAX_AVATAR_BYTES) return null;
  return { kind: "image", mime, data };
}

async function encodeImageFileForAvatar(file: File): Promise<OperatorAvatar> {
  if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
    throw new ProfileValidationError("Choose a PNG, JPEG, or WebP picture.");
  }
  if (file.size > 0 && file.size <= MAX_AVATAR_BYTES) {
    const buf = new Uint8Array(await file.arrayBuffer());
    if (buf.byteLength <= MAX_AVATAR_BYTES) {
      return {
        kind: "image",
        mime: file.type as "image/png" | "image/jpeg" | "image/webp",
        data: arrayBufferToBase64(buf),
      };
    }
  }
  if (typeof document === "undefined" || typeof URL === "undefined") {
    throw new ProfileValidationError("Picture must be 64 KB or smaller.");
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new ProfileValidationError("Could not read that picture."));
      el.src = objectUrl;
    });
    for (const side of [192, 128, 96]) {
      const canvas = document.createElement("canvas");
      canvas.width = side;
      canvas.height = side;
      const ctx = canvas.getContext("2d");
      if (!ctx) break;
      const srcSide = Math.min(img.naturalWidth || side, img.naturalHeight || side);
      const sx = Math.max(0, ((img.naturalWidth || side) - srcSide) / 2);
      const sy = Math.max(0, ((img.naturalHeight || side) - srcSide) / 2);
      ctx.drawImage(img, sx, sy, srcSide, srcSide, 0, 0, side, side);
      for (const quality of [0.85, 0.72, 0.55]) {
        const webp = dataUrlToAvatar(canvas.toDataURL("image/webp", quality));
        if (webp) return webp;
        const jpeg = dataUrlToAvatar(canvas.toDataURL("image/jpeg", quality));
        if (jpeg) return jpeg;
      }
    }
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
  throw new ProfileValidationError(
    "Picture is too large. Choose a smaller PNG, JPEG, or WebP file.",
  );
}

function midSentencePasskeyLabel(label: string): string {
  return label.startsWith("Your ") ? `your ${label.slice(5)}` : label;
}

function summarizePasskeys(
  passkeys: readonly { label: string }[],
  devicesStatus: "idle" | "loading" | "ready" | "unavailable",
  devicesFailed: boolean,
  connected: boolean,
): string {
  if (!connected) return "Connect Nexus to check passkeys.";
  if (passkeys.length === 0) {
    if (devicesFailed) return DEVICES_LOAD_ERROR;
    if (devicesStatus === "loading" || devicesStatus === "idle") return "Checking Nexus…";
    return "None yet.";
  }
  const labels = passkeys.map((p) => p.label.trim()).filter(Boolean);
  if (labels.length === 0) {
    return `${passkeys.length}. Registered in Nexus.`;
  }
  if (labels.length === 1) {
    return `1. ${labels[0]} signs in with it.`;
  }
  const first = labels[0]!;
  const second = midSentencePasskeyLabel(labels[1]!);
  const rest = labels.length - 2;
  const joined =
    rest > 0 ? `${first}, ${second} and ${rest} more` : `${first} and ${second}`;
  return `${passkeys.length}. ${joined} sign in with them.`;
}

function ProfilePluginSections() {
  const sections = useProfileSections();
  if (sections.length === 0) return null;
  return (
    <>
      {sections.map((section) => {
        const SectionRender = section.Render;
        return <SectionRender key={section.id} />;
      })}
    </>
  );
}

export function YourProfilePage(_props: NativeSettingsRenderProps) {
  const { snapshot, provider } = useOperatorProfile();
  useEffect(() => provider?.attachDevices?.(), [provider]);
  const profile = snapshot.profile;
  const profileKey =
    snapshot.connected && profile ? `${profile.source ?? ""}\0${profile.id}` : null;
  const savedName = profile?.name ?? snapshot.fallbackName ?? "";
  const savedEmail = profile?.email ?? "";
  const savedAvatar = profile?.avatar ?? null;
  const ownerProfileSupported = Boolean(profile?.ownerProfileSupported);
  const shareEmailWithPeers = Boolean(profile?.shareEmailWithPeers);

  const [nameDraft, setNameDraft] = useState(savedName);
  const [nameDirty, setNameDirty] = useState(false);
  const nameEditRevRef = useRef(0);
  const nameQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [nameError, setNameError] = useState<string | null>(null);

  const [emailDraft, setEmailDraft] = useState(savedEmail);
  const [emailDirty, setEmailDirty] = useState(false);
  const emailEditRevRef = useRef(0);
  const emailQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [emailError, setEmailError] = useState<string | null>(null);
  const [shareEmailBusy, setShareEmailBusy] = useState(false);
  const [shareEmailError, setShareEmailError] = useState<string | null>(null);
  const shareEmailReqIdRef = useRef(0);
  const profileKeyRef = useRef<string | null>(profileKey);
  const latestProfileRef = useRef(profile);
  latestProfileRef.current = profile;
  const mountedRef = useRef(true);
  const avatarReqIdRef = useRef(0);

  const [avatarBusy, setAvatarBusy] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [showAllDevices, setShowAllDevices] = useState(false);
  const [showAllPasskeys, setShowAllPasskeys] = useState(false);
  const [confirmDeviceId, setConfirmDeviceId] = useState<string | null>(null);
  const [confirmPasskeyId, setConfirmPasskeyId] = useState<string | null>(null);
  const [busyDeviceId, setBusyDeviceId] = useState<string | null>(null);
  const [deviceActionError, setDeviceActionError] = useState<string | null>(null);

  // Invalidate all pending async edits on unmount so delayed work cannot write after navigation.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      profileKeyRef.current = null;
      nameEditRevRef.current += 1;
      emailEditRevRef.current += 1;
      shareEmailReqIdRef.current += 1;
      avatarReqIdRef.current += 1;
    };
  }, []);

  // Refresh profile and devices once when opening the page.
  useEffect(() => {
    if (!provider) return;
    void provider.refresh();
  }, [provider]);

  // Reset drafts, pending queues, and transient errors across disconnect or Gateway/identity changes.
  useEffect(() => {
    if (profileKeyRef.current !== profileKey) {
      profileKeyRef.current = profileKey;
      nameEditRevRef.current += 1;
      emailEditRevRef.current += 1;
      shareEmailReqIdRef.current += 1;
      avatarReqIdRef.current += 1;
      nameQueueRef.current = Promise.resolve();
      emailQueueRef.current = Promise.resolve();
      setNameDirty(false);
      setEmailDirty(false);
      setNameDraft(savedName);
      setEmailDraft(savedEmail);
      setNameError(null);
      setEmailError(null);
      setShareEmailBusy(false);
      setShareEmailError(null);
      setAvatarBusy(false);
      setAvatarError(null);
      setDeviceActionError(null);
      setConfirmDeviceId(null);
      setConfirmPasskeyId(null);
    }
  }, [profileKey, savedName, savedEmail]);

  // Keep clean drafts synced with Nexus without overwriting in-progress edits.
  useEffect(() => {
    if (!nameDirty) setNameDraft(savedName);
  }, [savedName, nameDirty]);

  useEffect(() => {
    if (!emailDirty) setEmailDraft(savedEmail);
  }, [savedEmail, emailDirty]);

  const liveName = nameDraft.trim() || savedName || "You";
  const canEdit = Boolean(provider && snapshot.connected && profile && snapshot.canEdit !== false);

  const matchesActiveScope = (
    startProfile: OperatorProfileRecord,
    startProfileKey: string,
  ): boolean => {
    if (!mountedRef.current || profileKeyRef.current !== startProfileKey || !provider) {
      return false;
    }
    const live = provider.getSnapshot();
    return Boolean(
      live.connected &&
        live.profile &&
        live.profile.id === startProfile.id &&
        live.profile.source === startProfile.source,
    );
  };

  const commitName = () => {
    const startProfile = latestProfileRef.current;
    const startProfileKey = profileKeyRef.current;
    if (!canEdit || !provider || !startProfile || !startProfileKey || !nameDirty) return;
    const rev = nameEditRevRef.current;
    const trimmed = nameDraft.trim();
    const validationError = validateDisplayName(trimmed, !startProfile.ownerProfileSupported);
    if (validationError) {
      setNameError(validationError);
      return;
    }
    const run = nameQueueRef.current.then(async () => {
      if (!matchesActiveScope(startProfile, startProfileKey)) return;
      const currentProfile = latestProfileRef.current;
      if (
        !currentProfile ||
        currentProfile.id !== startProfile.id ||
        currentProfile.source !== startProfile.source
      ) {
        return;
      }
      const usesOwnerProfile = Boolean(currentProfile.ownerProfileSupported);
      if (usesOwnerProfile) {
        if (!trimmed) {
          if (nameEditRevRef.current === rev && matchesActiveScope(startProfile, startProfileKey)) {
            setNameError("Enter your name.");
          }
          return;
        }
        if (trimmed === currentProfile.name) {
          if (nameEditRevRef.current === rev && matchesActiveScope(startProfile, startProfileKey)) {
            setNameDraft(currentProfile.name);
            setNameDirty(false);
            setNameError(null);
          }
          return;
        }
      } else {
        const nextValue = !trimmed || trimmed === currentProfile.internalName ? null : trimmed;
        const currentEffective = currentProfile.displayName ?? null;
        if (nextValue === currentEffective) {
          if (nameEditRevRef.current === rev && matchesActiveScope(startProfile, startProfileKey)) {
            setNameDraft(currentProfile.name);
            setNameDirty(false);
            setNameError(null);
          }
          return;
        }
      }
      setNameError(null);
      try {
        const updated = await provider.updateProfile(
          usesOwnerProfile
            ? { name: trimmed }
            : { displayName: !trimmed || trimmed === currentProfile.internalName ? null : trimmed },
          { source: startProfile.source, ownerId: startProfile.id },
        );
        if (!matchesActiveScope(startProfile, startProfileKey)) return;
        latestProfileRef.current = updated;
        if (nameEditRevRef.current === rev) {
          setNameDraft(updated.name);
          setNameDirty(false);
        }
        if (updated.legacyMetadataCleanupFailed) {
          setNameError(PROFILE_CLEANUP_WARNING);
        }
      } catch (error) {
        if (matchesActiveScope(startProfile, startProfileKey)) {
          setNameError(formatError(error, PROFILE_SAVE_ERROR, "name save failed"));
        }
      }
    });
    nameQueueRef.current = run;
  };

  const commitEmail = () => {
    const startProfile = latestProfileRef.current;
    const startProfileKey = profileKeyRef.current;
    if (
      !canEdit ||
      !provider ||
      !startProfile ||
      !startProfile.ownerProfileSupported ||
      !startProfileKey ||
      !emailDirty
    ) {
      return;
    }
    const rev = emailEditRevRef.current;
    const trimmed = emailDraft.trim();
    const validationError = validateEmail(trimmed);
    if (validationError) {
      setEmailError(validationError);
      return;
    }
    const run = emailQueueRef.current.then(async () => {
      if (!matchesActiveScope(startProfile, startProfileKey)) return;
      const currentProfile = latestProfileRef.current;
      if (
        !currentProfile ||
        !currentProfile.ownerProfileSupported ||
        currentProfile.id !== startProfile.id ||
        currentProfile.source !== startProfile.source
      ) {
        return;
      }
      if (trimmed === currentProfile.email) {
        if (emailEditRevRef.current === rev && matchesActiveScope(startProfile, startProfileKey)) {
          setEmailDraft(currentProfile.email);
          setEmailDirty(false);
          setEmailError(null);
        }
        return;
      }
      setEmailError(null);
      try {
        const updated = await provider.updateProfile(
          { email: trimmed || null },
          { source: startProfile.source, ownerId: startProfile.id },
        );
        if (!matchesActiveScope(startProfile, startProfileKey)) return;
        latestProfileRef.current = updated;
        if (emailEditRevRef.current === rev) {
          setEmailDraft(updated.email);
          setEmailDirty(false);
        }
        if (updated.legacyMetadataCleanupFailed) {
          setEmailError(PROFILE_CLEANUP_WARNING);
        }
      } catch (error) {
        if (matchesActiveScope(startProfile, startProfileKey)) {
          setEmailError(formatError(error, PROFILE_SAVE_ERROR, "email save failed"));
        }
      }
    });
    emailQueueRef.current = run;
  };

  const handleToggleShareEmail = async () => {
    const startProfile = latestProfileRef.current;
    const startProfileKey = profileKeyRef.current;
    if (
      !canEdit ||
      !provider ||
      !startProfile ||
      !startProfile.ownerProfileSupported ||
      !startProfileKey ||
      shareEmailBusy
    ) {
      return;
    }
    const reqId = shareEmailReqIdRef.current + 1;
    shareEmailReqIdRef.current = reqId;
    const nextValue = !Boolean(startProfile.shareEmailWithPeers);
    setShareEmailBusy(true);
    setShareEmailError(null);
    try {
      if (!matchesActiveScope(startProfile, startProfileKey)) return;
      const updated = await provider.updateProfile(
        { shareEmailWithPeers: nextValue },
        { source: startProfile.source, ownerId: startProfile.id },
      );
      if (!matchesActiveScope(startProfile, startProfileKey) || shareEmailReqIdRef.current !== reqId) {
        return;
      }
      latestProfileRef.current = updated;
      if (updated.legacyMetadataCleanupFailed) {
        setShareEmailError(PROFILE_CLEANUP_WARNING);
      }
    } catch (error) {
      if (matchesActiveScope(startProfile, startProfileKey) && shareEmailReqIdRef.current === reqId) {
        setShareEmailError(formatError(error, PROFILE_SAVE_ERROR, "email sharing update failed"));
      }
    } finally {
      if (mountedRef.current && shareEmailReqIdRef.current === reqId) {
        setShareEmailBusy(false);
      }
    }
  };

  const handleDrawAnother = async () => {
    const startProfile = latestProfileRef.current;
    const startProfileKey = profileKeyRef.current;
    if (!canEdit || !provider || !startProfile || !startProfileKey || avatarBusy) return;
    const reqId = avatarReqIdRef.current + 1;
    avatarReqIdRef.current = reqId;
    setAvatarBusy(true);
    setAvatarError(null);
    try {
      const nextAvatar: OperatorAvatar = {
        kind: "identicon",
        seed: randomIdenticonSeed(),
      };
      if (!matchesActiveScope(startProfile, startProfileKey) || avatarReqIdRef.current !== reqId) {
        return;
      }
      await provider.updateProfile(
        { avatar: nextAvatar },
        { source: startProfile.source, ownerId: startProfile.id },
      );
    } catch (error) {
      if (matchesActiveScope(startProfile, startProfileKey) && avatarReqIdRef.current === reqId) {
        setAvatarError(formatError(error, PROFILE_SAVE_ERROR, "picture update failed"));
      }
    } finally {
      if (mountedRef.current && avatarReqIdRef.current === reqId) {
        setAvatarBusy(false);
      }
    }
  };

  const handleFileSelected = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    const startProfile = latestProfileRef.current;
    const startProfileKey = profileKeyRef.current;
    if (!canEdit || !file || !provider || !startProfile || !startProfileKey) return;
    const reqId = avatarReqIdRef.current + 1;
    avatarReqIdRef.current = reqId;
    setAvatarBusy(true);
    setAvatarError(null);
    try {
      const nextAvatar = await encodeImageFileForAvatar(file);
      if (!matchesActiveScope(startProfile, startProfileKey) || avatarReqIdRef.current !== reqId) {
        return;
      }
      await provider.updateProfile(
        { avatar: nextAvatar },
        { source: startProfile.source, ownerId: startProfile.id },
      );
    } catch (error) {
      if (matchesActiveScope(startProfile, startProfileKey) && avatarReqIdRef.current === reqId) {
        setAvatarError(formatError(error, PROFILE_SAVE_ERROR, "picture upload failed"));
      }
    } finally {
      if (mountedRef.current && avatarReqIdRef.current === reqId) {
        setAvatarBusy(false);
      }
    }
  };

  const handleRevokeDevice = async (deviceId: string) => {
    if (!provider || busyDeviceId) return;
    setBusyDeviceId(deviceId);
    setDeviceActionError(null);
    try {
      await provider.revokeDevice(deviceId);
      setConfirmDeviceId(null);
    } catch (error) {
      setDeviceActionError(formatError(error, PROFILE_SAVE_ERROR, "device sign out failed"));
    } finally {
      setBusyDeviceId(null);
    }
  };

  const handleRevokePasskey = async (deviceId: string) => {
    if (!provider || busyDeviceId) return;
    setBusyDeviceId(deviceId);
    setDeviceActionError(null);
    try {
      await provider.revokePasskey(deviceId);
      setConfirmPasskeyId(null);
    } catch (error) {
      setDeviceActionError(formatError(error, PROFILE_SAVE_ERROR, "passkey removal failed"));
    } finally {
      setBusyDeviceId(null);
    }
  };

  const onEnterBlur = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.currentTarget.blur();
    }
  };

  const allDevices = useMemo(() => {
    const remote = snapshot.devices.map((dev) => ({
      key: dev.deviceId,
      deviceId: dev.deviceId,
      label: dev.label,
      kind: dev.deviceKind,
      timestamp: dev.lastSeenAt ?? dev.approvedAt,
      isThisComputer: false,
    }));
    return [
      {
        key: "__this_computer__",
        deviceId: null as string | null,
        label: "This computer",
        kind: "desktop" as const,
        timestamp: null as number | null,
        isThisComputer: true,
      },
      ...remote,
    ];
  }, [snapshot.devices]);

  const visibleDevices = showAllDevices
    ? allDevices
    : allDevices.slice(0, MAX_SHOWN_DEVICES);
  const visiblePasskeys = showAllPasskeys
    ? snapshot.passkeys
    : snapshot.passkeys.slice(0, MAX_SHOWN_PASSKEYS);

  const hasUploadedPhoto = savedAvatar?.kind === "image";
  const profileLoadFailed =
    snapshot.connected &&
    (Boolean(snapshot.error) || (!profile && snapshot.status === "unavailable"));
  const devicesConnected = snapshot.connected && snapshot.canEdit !== false;
  const devicesFailed =
    devicesConnected &&
    (Boolean(snapshot.devicesError) || snapshot.devicesStatus === "unavailable");

  return (
    <div className="lens-yp" data-testid="your-profile-page">
      {!snapshot.connected ? (
        <p className="lens-yp-error" role="status">
          Connect Nexus to view and update your profile.
        </p>
      ) : profileLoadFailed ? (
        <div className="lens-yp-error-bar" role="alert">
          <p className="lens-yp-error">{PROFILE_LOAD_ERROR}</p>
          {provider ? (
            <button
              type="button"
              className="lens-yp-btn lens-yp-btn-q"
              disabled={snapshot.status === "loading"}
              onClick={() => void provider.refresh()}
            >
              Try again
            </button>
          ) : null}
        </div>
      ) : snapshot.canEdit === false && profile ? (
        <p className="lens-yp-name-note" role="status">
          This profile is read-only right now.
        </p>
      ) : null}

      <div className="lens-yp-top">
        <section
          className="lens-yp-plate lens-yp-hero"
          data-settings-row="your-name"
          aria-label="Your picture and name"
        >
          <svg
            className="lens-yp-fig"
            viewBox="0 0 600 180"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {HERO_WAVE_PATHS.map((d, idx) => (
              <path key={idx} d={d} />
            ))}
          </svg>

          <OperatorFace
            avatar={savedAvatar}
            identityId={profile?.id}
            name={liveName}
            size={96}
          />

          <div className="lens-yp-who">
            <Input
              bare
              type="text"
              className="lens-yp-name-input"
              aria-label="Your name"
              maxLength={40}
              spellCheck={false}
              disabled={!canEdit}
              value={nameDraft}
              placeholder="Your name"
              onChange={(event) => {
                nameEditRevRef.current += 1;
                setNameDraft(event.target.value);
                setNameDirty(true);
                setNameError(null);
              }}
              onBlur={commitName}
              onKeyDown={onEnterBlur}
            />
            {!ownerProfileSupported ? (
              <p className="lens-yp-name-note">
                Shown across Lens on this computer.
              </p>
            ) : null}
            {nameError ? (
              <p className="lens-yp-error" role="alert">
                {nameError}
              </p>
            ) : null}

            <div className="lens-yp-acts" data-settings-row="your-picture">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                hidden
                aria-hidden="true"
                tabIndex={-1}
                onChange={(event) => void handleFileSelected(event)}
              />
              <button
                type="button"
                className="lens-yp-btn"
                disabled={!canEdit || avatarBusy}
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={14} aria-hidden="true" />
                Choose a picture
              </button>
              <button
                type="button"
                className="lens-yp-btn lens-yp-btn-q"
                disabled={!canEdit || avatarBusy}
                onClick={() => void handleDrawAnother()}
              >
                {hasUploadedPhoto ? "Use drawn one" : "Draw another"}
              </button>
            </div>
            {avatarError ? (
              <p className="lens-yp-error" role="alert">
                {avatarError}
              </p>
            ) : null}
          </div>
        </section>

        <section
          className="lens-yp-plate lens-yp-seen"
          aria-label="Where others see it"
        >
          <h2>Where others see it</h2>
          <ul>
            <li>
              <OperatorFace
                avatar={savedAvatar}
                identityId={profile?.id}
                name={liveName}
                size={24}
              />
              <b>{liveName}</b>
              <small>on a ticket</small>
            </li>
            <li>
              <OperatorFace
                avatar={savedAvatar}
                identityId={profile?.id}
                name={liveName}
                size={24}
              />
              <span>
                <b>{liveName}</b>: looks good, build it
              </span>
              <small>in a comment</small>
            </li>
            {ownerProfileSupported ? (
              <li>
                <OperatorFace
                  avatar={savedAvatar}
                  identityId={profile?.id}
                  name={liveName}
                  size={24}
                />
                <b>{liveName}</b>
                <small>on a linked computer</small>
              </li>
            ) : null}
          </ul>
        </section>
      </div>

      <section className="lens-yp-sec" aria-label="Email">
        <h2>Email</h2>
        <div className="lens-yp-row" data-settings-row="your-email">
          <span className="lens-yp-t">
            <b>Your email</b>
            <small>
              {ownerProfileSupported || !profile
                ? "You can leave this empty. It is kept on this computer."
                : "Saving your email requires a local Nexus connection that supports private owner profiles."}
            </small>
          </span>
          <Input
            bare
            type="email"
            className="lens-yp-fld"
            aria-label="Your email"
            placeholder="name@example.com"
            disabled={!canEdit || !ownerProfileSupported}
            value={emailDraft}
            onChange={(event) => {
              emailEditRevRef.current += 1;
              setEmailDraft(event.target.value);
              setEmailDirty(true);
              setEmailError(null);
            }}
            onBlur={commitEmail}
            onKeyDown={onEnterBlur}
          />
        </div>
        {emailError ? (
          <p className="lens-yp-error" role="alert">
            {emailError}
          </p>
        ) : null}
        {ownerProfileSupported ? (
          <div className="lens-yp-row" data-settings-row="share-email-with-peers">
            <span className="lens-yp-t">
              <b>Show my email to people I am linked with</b>
              <small>They always see your name and your picture.</small>
            </span>
            <button
              type="button"
              role="switch"
              className="lens-yp-sw"
              aria-checked={shareEmailWithPeers}
              aria-label="Show my email to people I am linked with"
              disabled={!canEdit || shareEmailBusy}
              onClick={() => void handleToggleShareEmail()}
            />
          </div>
        ) : null}
        {shareEmailError ? (
          <p className="lens-yp-error" role="alert">
            {shareEmailError}
          </p>
        ) : null}
      </section>

      <section className="lens-yp-sec" aria-label="Signing in">
        <h2>Signing in</h2>
        <div className="lens-yp-row" data-settings-row="your-passkeys">
          <span className="lens-yp-t">
            <b>Your passkeys</b>
            <small>
              {summarizePasskeys(
                snapshot.passkeys,
                snapshot.devicesStatus,
                devicesFailed,
                devicesConnected,
              )}
            </small>
          </span>
          <button
            type="button"
            className="lens-yp-btn"
            disabled={!provider}
            onClick={() => provider?.openMachinesAndDevices()}
          >
            Machines and Devices
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        </div>
        {visiblePasskeys.length > 0 ? (
          <div className="lens-yp-passkey-list">
            {visiblePasskeys.map((pk) => {
              const confirming = confirmPasskeyId === pk.deviceId;
              const busy = busyDeviceId === pk.deviceId;
              return (
                <div key={pk.deviceId} className="lens-yp-passkey-row">
                  <span className="lens-yp-t">
                    <b>{pk.label}</b>
                    <small>{formatDeviceTimestamp(pk.lastSeenAt ?? pk.createdAt, Date.now())}</small>
                  </span>
                  {confirming ? (
                    <span className="lens-yp-confirm-inline">
                      <button
                        type="button"
                        className="lens-yp-btn lens-yp-btn-q lens-yp-btn-danger"
                        disabled={busy}
                        onClick={() => void handleRevokePasskey(pk.deviceId)}
                      >
                        {busy ? "Removing…" : "Confirm remove"}
                      </button>
                      <button
                        type="button"
                        className="lens-yp-btn lens-yp-btn-q"
                        disabled={busy}
                        onClick={() => setConfirmPasskeyId(null)}
                      >
                        Cancel
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="lens-yp-btn lens-yp-btn-q"
                      disabled={Boolean(busyDeviceId)}
                      onClick={() => setConfirmPasskeyId(pk.deviceId)}
                    >
                      Remove
                    </button>
                  )}
                </div>
              );
            })}
            {snapshot.passkeys.length > MAX_SHOWN_PASSKEYS ? (
              <button
                type="button"
                className="lens-yp-more"
                aria-expanded={showAllPasskeys}
                onClick={() => setShowAllPasskeys((prev) => !prev)}
              >
                {showAllPasskeys
                  ? "Show fewer"
                  : `Show all ${snapshot.passkeys.length} passkeys`}
                <ChevronDown size={14} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        ) : null}
      </section>

      <ProfilePluginSections />

      <section
        className="lens-yp-sec"
        aria-label="Where you are signed in"
        data-settings-row="where-you-are-signed-in"
      >
        <h2>Where you are signed in</h2>
        {devicesFailed ? (
          <p className="lens-yp-error" role="alert">
            {DEVICES_LOAD_ERROR}
          </p>
        ) : null}
        {deviceActionError ? (
          <p className="lens-yp-error" role="alert">
            {deviceActionError}
          </p>
        ) : null}
        {visibleDevices.map((dev) => {
          const confirming = dev.deviceId !== null && confirmDeviceId === dev.deviceId;
          const busy = dev.deviceId !== null && busyDeviceId === dev.deviceId;
          return (
            <div key={dev.key} className="lens-yp-row">
              <span className="lens-yp-lead">
                <DeviceKindIcon kind={dev.kind} />
              </span>
              <span className="lens-yp-t">
                <b>{dev.label}</b>
                <small>
                  {dev.isThisComputer ? <span className="lens-yp-dot" aria-hidden="true" /> : null}
                  {dev.isThisComputer ? "Now" : formatDeviceTimestamp(dev.timestamp, Date.now())}
                </small>
              </span>
              {!dev.isThisComputer && dev.deviceId ? (
                confirming ? (
                  <span className="lens-yp-confirm-inline">
                    <button
                      type="button"
                      className="lens-yp-btn lens-yp-btn-q lens-yp-btn-danger"
                      disabled={busy}
                      onClick={() => void handleRevokeDevice(dev.deviceId!)}
                    >
                      {busy ? "Signing out…" : "Confirm sign out"}
                    </button>
                    <button
                      type="button"
                      className="lens-yp-btn lens-yp-btn-q"
                      disabled={busy}
                      onClick={() => setConfirmDeviceId(null)}
                    >
                      Cancel
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="lens-yp-btn lens-yp-btn-q"
                    disabled={Boolean(busyDeviceId)}
                    onClick={() => setConfirmDeviceId(dev.deviceId)}
                  >
                    Sign out
                  </button>
                )
              ) : null}
            </div>
          );
        })}
        {allDevices.length > MAX_SHOWN_DEVICES ? (
          <button
            type="button"
            className="lens-yp-more"
            aria-expanded={showAllDevices}
            onClick={() => setShowAllDevices((prev) => !prev)}
          >
            {showAllDevices ? "Show fewer" : `Show all ${allDevices.length} devices`}
            <ChevronDown size={14} aria-hidden="true" />
          </button>
        ) : null}
      </section>
    </div>
  );
}
