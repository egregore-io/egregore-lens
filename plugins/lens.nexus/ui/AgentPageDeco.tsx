/**
 * Obsidian Deco Agent Page (Profile): tinted portrait with organic concentric
 * wave canvas, headline and primary actions, interactive 42-hour activity
 * graph, 4 fixed section groups with gliding highlight pill and right-hand
 * display panel, plus full-pane Initial prompt editor.
 *
 * Strictly presentational: all facts come from `useAgentPage`, all mutations
 * go through `agentPageCommands`. All colours and radii resolve through
 * `--lens-agent-*` tokens.
 */

import { timeOfDay } from "@/ui/design/utils/dayClock";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhonePreview } from "@/lib/phoneHistory";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { PhoneTitle } from "@/ui/workbench/frame/phonePlaces";
import { useSurfaceHeader } from "@/ui/workbench/frame/surfaceHeader";
import { CopyWord } from "@/ui/design/motion/CopyWords";
import { Picture } from "@/ui/theme-views/Picture";
import { formatSupportDetails, humanRoleName } from "@/lib/humanLabels";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  ArrowLeft,
  BookOpen,
  ChevronRight,
  Compass,
  Cpu,
  FileText,
  History,
  Layers,
  Minus,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal,
  User,
  Wrench,
  X,
} from "lucide-react";
import {
  LineFigure,
  Popover,
  PopoverContent,
  PopoverTrigger,
  type LineSheet,
} from "@/ui/design/primitives";
import { useRoleAgentDriver } from "@/stores/roles";
import { resolveJobRole, useJobRoles } from "@/stores/workbench/appChrome/jobRolesSettings";
import { AgentAccountSwitch } from "./AgentAccountSwitch";
import { AgentAttachOverlay } from "./AgentAttachOverlay";
import type { AgentAttachKind } from "./agentAttachModel";
import { BriefModelMenu } from "./BriefModelMenu";
import { BriefProviderWay, ProviderIcon } from "./AgentBriefParts";
import { serverTitle } from "./components/profile/profileModel";
import { makeAgentSessionStamp } from "./agentGrantsStore";
import {
  openAgentsDirectoryFromAgentPage,
  openChatFromAgentPage,
  openEarlierSessionFromAgentPage,
  openFileFromAgentPage,
  openHarnessFromAgentPage,
  openMcpAccessFromAgentPage,
  openProviderManagementFromAgentPage,
  openTerminalFromAgentPage,
  replyToPermissionFromAgentPage,
  saveAgentRamSettingsCommand,
  saveInitialPromptFromAgentPage,
} from "./agentPageCommands";
import {
  AGENT_PAGE_GROUPS,
  AGENT_PAGE_SECTION_LABELS,
  type AgentPageSectionId,
} from "./agentPageModel";
import { grantsView } from "./agentProfileModel";
import { AgentProxyField } from "./components/AccountSignIn";
import { ACTIVITY_BUCKETS } from "./components/AgentActivityBars";
import { bytesLabel, readingFor, type AgentMemoryReading, type MemoryPoint } from "./components/AdminMemory";
import { HarnessMark } from "./components/HarnessMark";
import { agentWideConfig } from "./components/profile/skillScopes";
import { Identicon, identiconMark } from "./identicon";
import {
  DEFAULT_AGENT_MEMORY_HIGH,
  DEFAULT_AGENT_MEMORY_MAX,
  fromGbField,
  resolveEffectiveMemoryLimits,
  toGbField,
  validateMemoryLimitPair,
} from "./memorySettingsApi";
import { harnessKind, isRemoteMember, memberShortName, remoteNodeOf, type NexusMember } from "./model";
import { modelDisplayName } from "./modelDisplayName";
import type { NexusUi } from "./runtime";
import { avatarForMember } from "./store";
import { useAgentPage } from "./useAgentPage";
import { ActivityGraph, PortraitWaves, bucketHour, dayNameForBucket, interpolateValue } from "./AgentPortraitFigures";
import "./agentPageDeco.css";

const SECTION_ICONS: Readonly<Record<AgentPageSectionId, typeof Terminal>> = {
  run: Terminal,
  ram: Cpu,
  projects: Layers,
  skills: Sparkles,
  tools: Wrench,
  access: ShieldCheck,
  rules: BookOpen,
  id: User,
  now: Compass,
  sessions: History,
};

function resolveProbeColor(el: HTMLElement | null): string {
  if (!el || typeof window === "undefined") return "currentColor";
  return window.getComputedStyle(el).color || "currentColor";
}

function formatClockTime(epochMs: number): string {
  const date = new Date(epochMs < 1e11 ? epochMs * 1000 : epochMs);
  return timeOfDay(date);
}

function formatObservedTime(epochMs: number): string {
  const date = new Date(epochMs);
  return timeOfDay(date);
}

function formatGbNumber(gb: number): string {
  return `${gb.toFixed(1).replace(/\.0$/, "")} GB`;
}

function parseGbField(raw: string | null | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseFloat(toGbField(raw));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function RamWaveCanvas({
  historyGb,
  highGb,
  maxGb,
  probeRef,
}: {
  historyGb: readonly number[];
  highGb: number;
  maxGb: number;
  probeRef: React.RefObject<HTMLSpanElement | null>;
}) {
  const draw = useCallback(
    ({ ctx, width: w, height: h, time: t }: LineSheet) => {
      if (historyGb.length === 0) return;
      const stroke = resolveProbeColor(probeRef.current);
      const topScale = Math.max(maxGb, ...historyGb, 1) * 1.05;
      const toY = (gb: number) => h - 3 - ((h - 8) * gb) / topScale;

      ctx.strokeStyle = stroke;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 4]);
      for (const [val, alpha] of [
        [highGb, 0.28],
        [maxGb, 0.5],
      ] as const) {
        if (val > 0) {
          ctx.beginPath();
          ctx.moveTo(0, toY(val));
          ctx.lineTo(w, toY(val));
          ctx.globalAlpha = alpha;
          ctx.stroke();
        }
      }
      ctx.setLineDash([]);

      for (let layer = 0; layer < 9; layer += 1) {
        const z = 1 - layer / 9;
        ctx.beginPath();
        for (let x = 0; x <= w; x += 3) {
          const pos = (x / Math.max(1, w)) * (historyGb.length - 1);
          const gb = interpolateValue(pos, historyGb);
          const ripple = layer === 0 ? 0 : Math.sin(x * 0.04 + layer * 0.7 - t * 0.25) * 0.6;
          const y = toY(gb * z) + ripple;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.globalAlpha = layer === 0 ? 0.95 : 0.1 + 0.22 * z;
        ctx.lineWidth = layer === 0 ? 1.4 : 0.8;
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    },
    [historyGb, highGb, maxGb, probeRef],
  );

  return <LineFigure draw={draw} />;
}

function resolveInitialAttachOverlay(
  initialTab: unknown,
  initialItem: unknown,
  initialGroup: unknown,
  initialFrom: unknown,
): {
  kind: AgentAttachKind;
  groupId?: string | null;
  itemId?: string | null;
  fromBrief?: boolean;
} | null {
  const rawTab = typeof initialTab === "string" ? initialTab.trim().toLowerCase() : "";
  const rawItem = typeof initialItem === "string" && initialItem.trim() ? initialItem.trim() : null;
  const rawGroup = typeof initialGroup === "string" && initialGroup.trim() ? initialGroup.trim() : null;
  const fromBrief = initialFrom === "brief";

  if (rawItem?.startsWith("skill:")) {
    return { kind: "skills", groupId: rawGroup, itemId: rawItem, fromBrief };
  }
  if (rawItem?.startsWith("tool:")) {
    const inferredGroup = rawGroup ?? rawItem.slice("tool:".length).split("/")[0] ?? null;
    return { kind: "tools", groupId: inferredGroup, itemId: rawItem, fromBrief };
  }
  if (rawItem?.startsWith("server:")) {
    return { kind: "tools", groupId: rawItem.slice("server:".length), itemId: null, fromBrief };
  }
  if (rawTab === "skills" || rawTab === "tools" || rawTab === "projects") {
    return { kind: rawTab, groupId: rawGroup, itemId: rawItem, fromBrief };
  }
  return null;
}

export function AgentPageDeco({
  ui,
  member,
  initialTab,
  initialItem,
  initialGroup,
  initialFrom,
}: {
  ui: NexusUi;
  member: NexusMember;
  initialTab?: unknown;
  initialItem?: unknown;
  initialGroup?: unknown;
  initialFrom?: unknown;
}) {
  const vm = useAgentPage(ui, member, { initialTab });
  const phone = usePhoneLayout();
  const { setActiveSection } = vm;
  const closeSection = () => {
    const closing = vm.activeSection;
    setActiveSection(null);
    if (closing) rowRefs.current[closing]?.focus();
  };
  usePhonePreview(phone && !!vm.activeSection, closeSection);
  const driver = useRoleAgentDriver();
  const jobRoles = useJobRoles();
  const resolvedMember = vm.member ?? member;
  const displayName = memberShortName(resolvedMember);
  useSurfaceHeader(useMemo(() => phone ? { phoneEdge: true, identity: { title: displayName } } : null, [phone, displayName]));
  const avatar = avatarForMember(resolvedMember, ui.store.getSnapshot().avatars);
  const toneColor = identiconMark(avatar.seed).color;
  const harness = harnessKind(resolvedMember.agent);
  const remote = isRemoteMember(resolvedMember);

  const [hoverBucket, setHoverBucket] = useState(-1);
  const [confirmAction, setConfirmAction] = useState<"restart" | "stop" | null>(null);
  const [pendingLifecycle, setPendingLifecycle] = useState<"restart" | "stop" | null>(null);
  const [lifecycleFeedback, setLifecycleFeedback] = useState<{
    tone: "info" | "error";
    text: string;
  } | null>(null);
  const [pendingPermission, setPendingPermission] = useState<"allow" | "deny" | null>(null);
  const [permissionFeedback, setPermissionFeedback] = useState<string | null>(null);
  const [switchingAccount, setSwitchingAccount] = useState(false);
  const [accountChangedFor, setAccountChangedFor] = useState<string | null>(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [effortMenuOpen, setEffortMenuOpen] = useState(false);
  const [confirmAutoApprove, setConfirmAutoApprove] = useState(false);
  const [optimisticAutoApprove, setOptimisticAutoApprove] = useState<boolean | null>(null);
  const [autoApproveFeedback, setAutoApproveFeedback] = useState<{
    tone: "info" | "error";
    text: string;
  } | null>(null);
  const [promptBase, setPromptBase] = useState(vm.standingRules);
  const [promptDraft, setPromptDraft] = useState(vm.standingRules);
  const [promptConflict, setPromptConflict] = useState<{
    latest: string;
    mine: string;
  } | null>(null);
  const [promptEditorOpen, setPromptEditorOpen] = useState(false);
  const [promptEditorRead, setPromptEditorRead] = useState(false);
  const [attachOverlay, setAttachOverlay] = useState<{
    kind: AgentAttachKind;
    groupId?: string | null;
    itemId?: string | null;
    fromBrief?: boolean;
  } | null>(() =>
    resolveInitialAttachOverlay(initialTab, initialItem, initialGroup, initialFrom),
  );

  useEffect(() => {
    const next = resolveInitialAttachOverlay(
      initialTab,
      initialItem,
      initialGroup,
      initialFrom,
    );
    if (next) setAttachOverlay(next);
  }, [initialTab, initialItem, initialGroup, initialFrom]);
  const [savingPrompt, setSavingPrompt] = useState(false);
  const [promptFeedback, setPromptFeedback] = useState<{
    tone: "info" | "error";
    text: string;
  } | null>(null);
  const [ramFeedback, setRamFeedback] = useState<{
    tone: "info" | "error";
    text: string;
  } | null>(null);
  const [optimisticOwnRam, setOptimisticOwnRam] = useState<boolean | null>(null);
  const [savingRam, setSavingRam] = useState(false);
  const [copiedId, setCopiedId] = useState<"idle" | "copied" | "error">("idle");

  const sessionStamp = makeAgentSessionStamp(
    resolvedMember.sessionId ?? null,
    vm.sessionMeta.startedAt ?? null,
  );
  const promptDirty = promptDraft !== promptBase;

  const portraitWaveProbeRef = useRef<HTMLSpanElement | null>(null);
  const activityWaveProbeRef = useRef<HTMLSpanElement | null>(null);
  const faintProbeRef = useRef<HTMLSpanElement | null>(null);
  const titleProbeRef = useRef<HTMLSpanElement | null>(null);
  const ramProbeRef = useRef<HTMLSpanElement | null>(null);

  const sectionsRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Partial<Record<AgentPageSectionId, HTMLButtonElement | null>>>({});
  const [pillStyle, setPillStyle] = useState<{ top: number; height: number; visible: boolean }>({
    top: 0,
    height: 42,
    visible: false,
  });

  const lastAgentIdRef = useRef(resolvedMember.agentId);
  useEffect(() => {
    const agentChanged = lastAgentIdRef.current !== resolvedMember.agentId;
    lastAgentIdRef.current = resolvedMember.agentId;
    if (agentChanged) {
      setPromptBase(vm.standingRules);
      setPromptDraft(vm.standingRules);
      setPromptConflict(null);
      setPromptFeedback(null);
      setSwitchingAccount(false);
      setModelMenuOpen(false);
      setEffortMenuOpen(false);
      return;
    }
    if (!promptDirty) {
      setPromptBase(vm.standingRules);
      setPromptDraft(vm.standingRules);
    }
  }, [vm.standingRules, resolvedMember.agentId, promptDirty]);

  useEffect(() => {
    if (!vm.autoApprove.busy) {
      setOptimisticAutoApprove(null);
    }
  }, [vm.autoApprove.busy, vm.autoApprove.setting?.enabled]);

  const updatePill = useCallback(() => {
    const active = vm.activeSection;
    const container = sectionsRef.current;
    const btn = active ? rowRefs.current[active] : null;
    if (!active || !container || !btn) {
      setPillStyle((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    const parentWrap = btn.parentElement;
    const top = (parentWrap?.offsetTop ?? 0) + btn.offsetTop;
    const height = btn.offsetHeight || 42;
    setPillStyle({ top, height, visible: true });
  }, [vm.activeSection]);

  useLayoutEffect(() => {
    updatePill();
  }, [updatePill]);

  useEffect(() => {
    const container = sectionsRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => updatePill());
    observer.observe(container);
    return () => observer.disconnect();
  }, [updatePill]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (attachOverlay || switchingAccount) return;
      if (promptEditorOpen) {
        event.preventDefault();
        setPromptEditorOpen(false);
        return;
      }
      if (confirmAction) {
        event.preventDefault();
        setConfirmAction(null);
        return;
      }
      if (vm.activeSection) {
        const closing = vm.activeSection;
        event.preventDefault();
        vm.setActiveSection(null);
        rowRefs.current[closing]?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [attachOverlay, switchingAccount, promptEditorOpen, confirmAction, vm]);

  const activityCounts = useMemo(() => {
    const pts = vm.activityEntry.points;
    if (pts.length === ACTIVITY_BUCKETS) return pts.map((p) => p.count);
    const out = new Array<number>(ACTIVITY_BUCKETS).fill(0);
    const offset = Math.max(0, ACTIVITY_BUCKETS - pts.length);
    for (let i = 0; i < pts.length && offset + i < ACTIVITY_BUCKETS; i += 1) {
      out[offset + i] = pts[i]?.count ?? 0;
    }
    return out;
  }, [vm.activityEntry.points]);

  const activityCaption = useMemo(() => {
    if (vm.activityEntry.status === "loading" && vm.activityEntry.points.length === 0) {
      return { bold: "Activity", rest: "Reading the last 42 hours…" };
    }
    if (vm.activityEntry.status === "unavailable" && vm.activityEntry.points.length === 0) {
      return { bold: "Activity", rest: "Not reported yet" };
    }
    if (hoverBucket >= 0) {
      const now = new Date();
      const count = activityCounts[hoverBucket] ?? 0;
      const hr = bucketHour(hoverBucket, now);
      const nextHr = (hr + 1) % 24;
      return {
        bold: `${count} ${count === 1 ? "message" : "messages"}`,
        rest: `${dayNameForBucket(hoverBucket, now)}, ${hr}:00 to ${nextHr}:00`,
      };
    }
    const n = vm.summary.totalMessages42h;
    const staleStamp =
      vm.activityEntry.observedAt && vm.activityEntry.observedAt < vm.pageOpenedAt
        ? ` · from ${formatObservedTime(vm.activityEntry.observedAt)}`
        : "";
    return {
      bold: `${n} ${n === 1 ? "message" : "messages"}`,
      rest: `in the last 42 hours${staleStamp}`,
    };
  }, [
    vm.activityEntry.status,
    vm.activityEntry.points.length,
    vm.activityEntry.observedAt,
    vm.pageOpenedAt,
    vm.summary.totalMessages42h,
    hoverBucket,
    activityCounts,
  ]);

  const grantsCatalog = useMemo(() => {
    if (!vm.grantsEntry.library || !resolvedMember.agentId) return null;
    return grantsView(
      vm.grantsEntry.library,
      agentWideConfig(vm.grantsEntry.config, resolvedMember.agentId),
      resolvedMember.agentId,
      vm.grantsEntry.hubEffective,
      vm.grantsEntry.toolRequirements,
    );
  }, [
    vm.grantsEntry.library,
    vm.grantsEntry.config,
    vm.grantsEntry.hubEffective,
    vm.grantsEntry.toolRequirements,
    resolvedMember.agentId,
  ]);

  const ramReading = !remote ? readingFor(vm.ramSnapshot.usage, resolvedMember.agentId) : null;
  const ramSettings = vm.ramSnapshot.settings;
  const agentRamOverride = resolvedMember.agentId
    ? ramSettings?.agents[resolvedMember.agentId]
    : undefined;
  const hasOwnRamLimits = Boolean(
    agentRamOverride?.memoryHigh || agentRamOverride?.memoryMax,
  );
  const inheritedRam = ramSettings
    ? resolveEffectiveMemoryLimits(ramSettings, harness, null)
    : null;
  const effectiveRam = ramSettings
    ? resolveEffectiveMemoryLimits(ramSettings, harness, resolvedMember.agentId ?? null)
    : null;
  const inheritedHighGb = parseGbField(inheritedRam?.memoryHigh, parseGbField(DEFAULT_AGENT_MEMORY_HIGH, 6));
  const inheritedMaxGb = parseGbField(inheritedRam?.memoryMax, parseGbField(DEFAULT_AGENT_MEMORY_MAX, 8));
  const highGb = parseGbField(effectiveRam?.memoryHigh, inheritedHighGb);
  const maxGb = parseGbField(effectiveRam?.memoryMax, inheritedMaxGb);

  const ramHistoryGb = useMemo(() => {
    const withHistory = ramReading as (AgentMemoryReading & { history?: readonly MemoryPoint[] }) | null;
    const source = withHistory?.history ?? [];
    if (source.length === 0) return [] as number[];
    return source.map((entry) => Math.max(0, entry.bytes / 1_073_741_824));
  }, [ramReading]);

  const agentRestarts = useMemo(() => {
    if (!vm.ramSnapshot.usage || !resolvedMember.agentId) return [];
    const weekAgo = Date.now() - 7 * 86_400_000;
    return vm.ramSnapshot.usage.restarts.filter(
      (r) => r.agentId === resolvedMember.agentId && Date.parse(r.at) >= weekAgo,
    );
  }, [vm.ramSnapshot.usage, resolvedMember.agentId]);

  const handleSaveRam = async (nextOwn: boolean, nextHigh: number, nextMax: number) => {
    if (!ramSettings || !resolvedMember.agentId || savingRam) return;
    setSavingRam(true);
    setOptimisticOwnRam(nextOwn);
    setRamFeedback({ tone: "info", text: "Saving…" });
    try {
      const nextAgents = { ...ramSettings.agents };
      if (nextOwn) {
        const clampedHigh = Math.max(0.5, Math.min(64, Math.round(nextHigh * 2) / 2));
        const clampedMax = Math.max(clampedHigh, Math.min(64, Math.round(nextMax * 2) / 2));
        const checked = validateMemoryLimitPair(
          fromGbField(String(clampedHigh), "G"),
          fromGbField(String(clampedMax), "G"),
        );
        if (!checked.ok) {
          setOptimisticOwnRam(null);
          setRamFeedback({ tone: "error", text: checked.error });
          return;
        }
        nextAgents[resolvedMember.agentId] = {
          ...(nextAgents[resolvedMember.agentId] ?? {}),
          memoryHigh: checked.memoryHigh,
          memoryMax: checked.memoryMax,
        };
      } else {
        delete nextAgents[resolvedMember.agentId];
      }
      await saveAgentRamSettingsCommand(ui, {
        global: ramSettings.global,
        harnesses: ramSettings.harnesses,
        agents: nextAgents,
      });
      setRamFeedback({ tone: "info", text: "Saved. Counts from its next start." });
    } catch (err) {
      setRamFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : "Could not save limits.",
      });
    } finally {
      setOptimisticOwnRam(null);
      setSavingRam(false);
    }
  };

  const handleSavePrompt = async (force = false) => {
    if (!resolvedMember.agentId || savingPrompt) return;
    setSavingPrompt(true);
    setPromptFeedback({ tone: "info", text: "Saving…" });
    try {
      const result = await saveInitialPromptFromAgentPage(ui, driver, {
        agentId: resolvedMember.agentId,
        harness,
        cwd: vm.sessionMeta.cwd ?? null,
        gatewayUrl: vm.target.gatewayUrl ?? null,
        instructions: promptDraft,
        expectedInstructions: promptBase,
        force,
        sessionId: resolvedMember.sessionId ?? null,
        startedAt: vm.sessionMeta.startedAt ?? null,
      });
      if (result.kind === "conflict") {
        setPromptConflict({ latest: result.latest, mine: promptDraft });
        setPromptFeedback(null);
        return;
      }
      setPromptBase(promptDraft);
      setPromptConflict(null);
      setPromptFeedback({ tone: "info", text: "Saved. Counts from its next start." });
    } catch (err) {
      setPromptFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : "Could not save initial prompt.",
      });
    } finally {
      setSavingPrompt(false);
    }
  };

  const handleToggleAutoApprove = async (nextEnabled: boolean) => {
    if (vm.autoApprove.busy || optimisticAutoApprove !== null) return;
    setOptimisticAutoApprove(nextEnabled);
    setAutoApproveFeedback({ tone: "info", text: "Saving…" });
    try {
      await vm.autoApprove.set(nextEnabled);
      setAutoApproveFeedback(null);
    } catch (err) {
      setOptimisticAutoApprove(null);
      setAutoApproveFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : "Could not update permission setting.",
      });
    }
  };

  const handlePermissionReply = async (decision: "allow" | "deny") => {
    if (!activePermissionRequest || pendingPermission !== null) return;
    setPendingPermission(decision);
    setPermissionFeedback(null);
    try {
      await replyToPermissionFromAgentPage(ui, activePermissionRequest, decision);
    } catch (err) {
      setPermissionFeedback(
        err instanceof Error ? err.message : "Could not send your answer. Try again.",
      );
    } finally {
      setPendingPermission(null);
    }
  };

  const handleLifecycle = async (action: "restart" | "stop") => {
    if (pendingLifecycle !== null) return;
    if (
      typeof ui.runAgentLifecycleAction !== "function" ||
      !vm.target.gatewayUrl ||
      !resolvedMember.agentId ||
      !resolvedMember.sessionId
    ) {
      setConfirmAction(null);
      return;
    }
    setConfirmAction(null);
    setPendingLifecycle(action);
    setLifecycleFeedback({
      tone: "info",
      text: action === "restart" ? "Restarting…" : "Stopping…",
    });
    try {
      await ui.runAgentLifecycleAction(resolvedMember, action);
      setLifecycleFeedback(null);
    } catch (err) {
      setLifecycleFeedback({
        tone: "error",
        text:
          err instanceof Error
            ? err.message
            : action === "restart"
              ? "Could not restart the agent."
              : "Could not stop the agent.",
      });
    } finally {
      setPendingLifecycle(null);
    }
  };

  const activeSection = vm.activeSection;
  const activeSummary = activeSection ? vm.summary.sections[activeSection] : null;
  const activeReadOnly = Boolean(activeSummary?.readOnlyNotice);
  const activePermission = vm.summary.activePermission;
  const activePermissionRequest = useMemo(() => {
    if (
      !activePermission ||
      !ui.hookRequests ||
      !vm.target.gatewayUrl ||
      !resolvedMember.agentId ||
      !resolvedMember.sessionId
    ) {
      return null;
    }
    const node = remoteNodeOf(resolvedMember);
    const laneRequests = ui.hookRequests.forLane({
      gatewayUrl: vm.target.gatewayUrl,
      agentId: resolvedMember.agentId,
      sessionId: resolvedMember.sessionId,
      ...(node ? { node } : {}),
    });
    return (
      laneRequests.find((req) => req.requestId === activePermission.id) ??
      laneRequests[0] ??
      null
    );
  }, [activePermission, ui.hookRequests, vm.target.gatewayUrl, resolvedMember]);

  const canLifecycle = Boolean(
    vm.summary.showRestartAndStop &&
      typeof ui.runAgentLifecycleAction === "function" &&
      vm.target.gatewayUrl &&
      resolvedMember.agentId &&
      resolvedMember.sessionId &&
      (!remote || ui.isOwnerRemoteNode?.(remoteNodeOf(resolvedMember))),
  );

  const renderSectionDetail = (section: AgentPageSectionId) => {
    if (section === "run") {
      const accountSub = vm.summary.runningAccountLabel;
      const autoApproveChecked =
        optimisticAutoApprove ?? Boolean(vm.autoApprove.setting?.enabled);
      const autoApproveBusy = vm.autoApprove.busy || optimisticAutoApprove !== null;
      const autoApproveErrorText =
        autoApproveFeedback?.tone === "error"
          ? autoApproveFeedback.text
          : vm.autoApprove.issue?.text ?? null;
      return (
        <>
          <div className="nx-ap-line">
            <HarnessMark harness={harness} />
            <span className="nx-ap-line-copy">
              <span className="nx-ap-line-title">{vm.summary.harnessName}</span>
              <span className="nx-ap-line-sub">
                Nexus cannot change the program of an agent yet
              </span>
            </span>
            <button
              type="button"
              className="nx-ap-btn"
              onClick={() => openHarnessFromAgentPage(ui, harness)}
            >
              Set up
            </button>
          </div>
          <div className="nx-ap-line">
            <span className="nx-ap-line-copy">
              <span className="nx-ap-line-title">Account</span>
              <span className="nx-ap-line-sub">
                {accountSub}
                {vm.summary.nextStartAccountLabel
                  ? ` · ${vm.summary.nextStartAccountLabel}`
                  : ""}
              </span>
            </span>
            {!remote && resolvedMember.agentId ? (
              <button
                type="button"
                className="nx-ap-btn"
                disabled={vm.offline}
                onClick={() => setSwitchingAccount(true)}
              >
                Change
              </button>
            ) : null}
          </div>
          {accountChangedFor !== null && accountChangedFor === sessionStamp ? (
            <div className="nx-ap-notice" role="status">
              <p>The other account counts from its next start.</p>
              {canLifecycle ? (
                <button
                  type="button"
                  className="nx-ap-btn"
                  disabled={pendingLifecycle !== null}
                  aria-busy={pendingLifecycle === "restart" ? "true" : undefined}
                  onClick={() => void handleLifecycle("restart")}
                >
                  {pendingLifecycle === "restart" ? "Restarting…" : "Restart"}
                </button>
              ) : null}
            </div>
          ) : null}
          {!remote && resolvedMember.agentId && ui.ctx?.backend ? (
            <div className="nx-ap-provider-way">
              <AgentProxyField
                backend={ui.ctx.backend}
                agentId={resolvedMember.agentId}
                folded={(own, field) => <BriefProviderWay own={own}>{field}</BriefProviderWay>}
              />
            </div>
          ) : null}
          <div className="nx-ap-line">
            <span className="nx-ap-line-copy">
              <span className="nx-ap-line-title">Model</span>
              <span className="nx-ap-line-sub">
                {vm.summary.modelDisplayLabel
                  ? `${vm.summary.modelDisplayLabel}, in use now`
                  : "Not reported"}
              </span>
            </span>
            <Popover open={modelMenuOpen} onOpenChange={setModelMenuOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="nx-ap-btn"
                  aria-label="Change model"
                  disabled={vm.offline}
                >
                  Change
                </button>
              </PopoverTrigger>
              <PopoverContent className="nx-ap-menu" side="bottom" align="end" sideOffset={6}>
                <BriefModelMenu
                  ui={ui}
                  member={resolvedMember}
                  choose="model"
                  onClose={() => setModelMenuOpen(false)}
                />
              </PopoverContent>
            </Popover>
          </div>
          <div className="nx-ap-line">
            <span className="nx-ap-line-copy">
              <span className="nx-ap-line-title">How hard it thinks</span>
              <span className="nx-ap-line-sub">
                {vm.summary.effortDisplayLabel ?? "Default"}
              </span>
            </span>
            <Popover open={effortMenuOpen} onOpenChange={setEffortMenuOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="nx-ap-btn"
                  aria-label="Change how hard it thinks"
                  disabled={vm.offline}
                >
                  Change
                </button>
              </PopoverTrigger>
              <PopoverContent className="nx-ap-menu" side="bottom" align="end" sideOffset={6}>
                <BriefModelMenu
                  ui={ui}
                  member={resolvedMember}
                  choose="effort"
                  onClose={() => setEffortMenuOpen(false)}
                />
              </PopoverContent>
            </Popover>
          </div>
          <label className="nx-ap-line">
            <span className="nx-ap-line-copy">
              <span className="nx-ap-line-title">Say yes to everything it asks</span>
              <span className="nx-ap-line-sub">
                {autoApproveBusy
                  ? "Saving…"
                  : "It no longer waits for you. What it may never do stays forbidden."}
              </span>
            </span>
            <span className="nx-ap-switch" data-busy={autoApproveBusy ? "true" : undefined}>
              <input
                type="checkbox"
                role="switch"
                aria-label="Say yes to everything it asks"
                checked={autoApproveChecked}
                disabled={autoApproveBusy || !vm.permissionScope}
                onChange={(e) => {
                  if (e.currentTarget.checked) {
                    setConfirmAutoApprove(true);
                  } else {
                    void handleToggleAutoApprove(false);
                  }
                }}
              />
              <span className="nx-ap-switch-track" />
            </span>
          </label>
          {autoApproveErrorText ? (
            <p className="nx-ap-feedback" data-tone="error" role="alert">
              {autoApproveErrorText}
            </p>
          ) : null}
          {confirmAutoApprove ? (
            <div className="nx-ap-confirm" role="alert">
              <span>Allow this agent to act without asking you first?</span>
              <div className="nx-ap-actions">
                <button
                  type="button"
                  className="nx-ap-btn nx-ap-btn-key"
                  disabled={autoApproveBusy}
                  onClick={() => {
                    setConfirmAutoApprove(false);
                    void handleToggleAutoApprove(true);
                  }}
                >
                  Yes, stop asking me
                </button>
                <button
                  type="button"
                  className="nx-ap-btn"
                  onClick={() => setConfirmAutoApprove(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : null}
          <h3 className="nx-ap-subhead">Now</h3>
          <div className="nx-ap-line">
            <span className="nx-ap-line-copy">
              <span className="nx-ap-line-title">
                {vm.sessionMeta.startedAt
                  ? `Running since ${formatClockTime(vm.sessionMeta.startedAt)}`
                  : vm.summary.statusLabel}
              </span>
              <span className="nx-ap-line-sub">
                {remote ? `Lives on ${remoteNodeOf(resolvedMember) ?? "remote"}` : "Running on this computer"}
              </span>
            </span>
          </div>
          {vm.sessionMeta.transport ? (
            <div className="nx-ap-line">
              <span className="nx-ap-line-copy">
                <span className="nx-ap-line-title">
                  {vm.sessionMeta.transport === "pty" ||
                  vm.sessionMeta.transport === "headed"
                    ? "With a terminal"
                    : "Without a terminal"}
                </span>
                <span className="nx-ap-line-sub">
                  {vm.sessionMeta.transport === "pty" ||
                  vm.sessionMeta.transport === "headed"
                    ? "You can watch and type in it"
                    : "Runs in the background"}
                </span>
              </span>
            </div>
          ) : null}
          {canLifecycle ? (
            <div className="nx-ap-actions" style={{ paddingTop: "0.875rem" }}>
              <button
                type="button"
                className="nx-ap-btn"
                disabled={pendingLifecycle !== null}
                aria-busy={pendingLifecycle === "restart" ? "true" : undefined}
                onClick={() => setConfirmAction("restart")}
              >
                <RefreshCw size={14} aria-hidden="true" />
                {pendingLifecycle === "restart" ? "Restarting…" : "Restart"}
              </button>
              <button
                type="button"
                className="nx-ap-btn"
                disabled={pendingLifecycle !== null}
                aria-busy={pendingLifecycle === "stop" ? "true" : undefined}
                onClick={() => setConfirmAction("stop")}
              >
                <Square size={14} aria-hidden="true" />
                {pendingLifecycle === "stop" ? "Stopping…" : "Stop"}
              </button>
            </div>
          ) : null}
        </>
      );
    }

    if (section === "ram") {
      const ramLoading =
        !remote &&
        !vm.ramSnapshot.usage &&
        !vm.ramSnapshot.settings &&
        (vm.ramSnapshot.status === "loading" || vm.ramSnapshot.status === "idle");
      const ramFailed =
        !remote &&
        !vm.ramSnapshot.usage &&
        !vm.ramSnapshot.settings &&
        vm.ramSnapshot.status === "unavailable";
      if (ramLoading) {
        return (
          <div className="nx-ap-skel-stack" aria-busy="true" aria-label="Reading RAM usage">
            <span className="nx-ap-skel nx-ap-skel-big" />
            <span className="nx-ap-skel nx-ap-skel-bar" />
            <span className="nx-ap-skel nx-ap-skel-row" />
          </div>
        );
      }
      if (ramFailed) {
        return (
          <p className="nx-ap-note" role="status">
            Could not load RAM readings right now.
          </p>
        );
      }
      const currentBytes = ramReading?.currentBytes ?? null;
      const peakBytes = ramReading?.peakBytes ?? null;
      const currentGb = currentBytes != null ? currentBytes / 1_073_741_824 : null;
      const currentLabel = bytesLabel(currentBytes);
      const peakLabel = bytesLabel(peakBytes);
      const fillPct =
        currentGb != null && maxGb > 0
          ? Math.min(100, Math.round((currentGb / maxGb) * 100))
          : 0;
      const markPct = maxGb > 0 ? Math.min(100, Math.round((highGb / maxGb) * 100)) : 75;
      const ramStale =
        vm.ramSnapshot.observedAt && vm.ramSnapshot.observedAt < vm.pageOpenedAt
          ? ` (from ${formatObservedTime(vm.ramSnapshot.observedAt)})`
          : "";
      const ownRamChecked = optimisticOwnRam ?? hasOwnRamLimits;
      return (
        <>
          <p className="nx-ap-big">
            <b>{currentLabel ?? "No reading"}</b>
            {currentLabel
              ? ` in use${peakLabel ? `, ${peakLabel} at most today` : ""}${ramStale}`
              : remote
                ? " · RAM is kept on its own machine"
                : ""}
          </p>
          {ramHistoryGb.length > 1 ? (
            <>
              <div className="nx-ap-ram-wave">
                <RamWaveCanvas
                  historyGb={ramHistoryGb}
                  highGb={highGb}
                  maxGb={maxGb}
                  probeRef={ramProbeRef}
                />
              </div>
              <div className="nx-ap-ram-ends">
                <span>0:00</span>
                <span>Now</span>
              </div>
            </>
          ) : null}
          {currentGb != null && ramSettings ? (
            <>
              <span
                className="nx-ap-gauge"
                role="img"
                aria-label={`${currentLabel} in use, slows down at ${formatGbNumber(highGb)}, stops at ${formatGbNumber(maxGb)}`}
              >
                <span
                  className={`nx-ap-gauge-fill${currentGb > highGb ? " is-warn" : ""}`}
                  style={{ width: `${fillPct}%` }}
                />
                <span className="nx-ap-gauge-mark" style={{ left: `${markPct}%` }} />
              </span>
              <span className="nx-ap-gauge-labels">
                <span>{currentLabel} in use</span>
                <span>slows down at {formatGbNumber(highGb)}</span>
                <span>stops at {formatGbNumber(maxGb)}</span>
              </span>
            </>
          ) : null}
          {ramSettings && !remote ? (
            <>
              <label className="nx-ap-line">
                <span className="nx-ap-line-copy">
                  <span className="nx-ap-line-title">Limits of its own</span>
                  <span className="nx-ap-line-sub">
                    {savingRam
                      ? "Saving…"
                      : ownRamChecked
                        ? `Only ${displayName} follows these`
                        : `Follows ${formatGbNumber(inheritedHighGb)} and ${formatGbNumber(inheritedMaxGb)}`}
                  </span>
                </span>
                <span className="nx-ap-switch" data-busy={savingRam ? "true" : undefined}>
                  <input
                    type="checkbox"
                    role="switch"
                    aria-label="Limits of its own"
                    checked={ownRamChecked}
                    disabled={savingRam}
                    onChange={(e) =>
                      void handleSaveRam(e.currentTarget.checked, highGb, maxGb)
                    }
                  />
                  <span className="nx-ap-switch-track" />
                </span>
              </label>
              {ownRamChecked ? (
                <>
                  <div className="nx-ap-line">
                    <span className="nx-ap-line-copy">
                      <span className="nx-ap-line-title">Slow down at</span>
                      <span className="nx-ap-line-sub">It keeps working, only slower</span>
                    </span>
                    <span className="nx-ap-stepper">
                      <button
                        type="button"
                        className="nx-ap-btn nx-ap-btn-quiet"
                        aria-label="Less slow down limit"
                        disabled={savingRam || highGb <= 0.5}
                        onClick={() => void handleSaveRam(true, highGb - 0.5, maxGb)}
                      >
                        <Minus size={12} aria-hidden="true" />
                      </button>
                      <b>{formatGbNumber(highGb)}</b>
                      <button
                        type="button"
                        className="nx-ap-btn nx-ap-btn-quiet"
                        aria-label="More slow down limit"
                        disabled={savingRam || highGb >= 64}
                        onClick={() => void handleSaveRam(true, highGb + 0.5, Math.max(maxGb, highGb + 0.5))}
                      >
                        <Plus size={12} aria-hidden="true" />
                      </button>
                    </span>
                  </div>
                  <div className="nx-ap-line">
                    <span className="nx-ap-line-copy">
                      <span className="nx-ap-line-title">Stop at</span>
                      <span className="nx-ap-line-sub">It stops and starts again</span>
                    </span>
                    <span className="nx-ap-stepper">
                      <button
                        type="button"
                        className="nx-ap-btn nx-ap-btn-quiet"
                        aria-label="Less stop limit"
                        disabled={savingRam || maxGb <= 0.5}
                        onClick={() => void handleSaveRam(true, Math.min(highGb, maxGb - 0.5), maxGb - 0.5)}
                      >
                        <Minus size={12} aria-hidden="true" />
                      </button>
                      <b>{formatGbNumber(maxGb)}</b>
                      <button
                        type="button"
                        className="nx-ap-btn nx-ap-btn-quiet"
                        aria-label="More stop limit"
                        disabled={savingRam || maxGb >= 64}
                        onClick={() => void handleSaveRam(true, highGb, maxGb + 0.5)}
                      >
                        <Plus size={12} aria-hidden="true" />
                      </button>
                    </span>
                  </div>
                </>
              ) : null}
              <p className="nx-ap-note">
                Counts from its next start.{" "}
                <button
                  type="button"
                  className="nx-ap-link"
                  onClick={() => openHarnessFromAgentPage(ui, harness)}
                >
                  Limits of {vm.summary.harnessName}
                </button>
              </p>
              {ramFeedback ? (
                <p
                  className="nx-ap-feedback"
                  data-tone={ramFeedback.tone}
                  role={ramFeedback.tone === "error" ? "alert" : "status"}
                >
                  {ramFeedback.text}
                </p>
              ) : null}
            </>
          ) : null}
          <h3 className="nx-ap-subhead">Restarts in the last 7 days</h3>
          {agentRestarts.length > 0 ? (
            agentRestarts.map((r, idx) => (
              <div key={`${r.at}:${idx}`} className="nx-ap-line">
                <span className="nx-ap-line-copy">
                  <span className="nx-ap-line-title">{r.reason || "Restarted"}</span>
                  <span className="nx-ap-line-sub">{formatClockTime(Date.parse(r.at))}</span>
                </span>
              </div>
            ))
          ) : (
            <p className="nx-ap-note">None.</p>
          )}
        </>
      );
    }

    if (section === "projects") {
      if (
        (vm.projectsFact.status === "loading" || vm.projectsFact.status === "idle") &&
        vm.projectsFact.memberships.length === 0
      ) {
        return (
          <div className="nx-ap-skel-stack" aria-busy="true" aria-label="Reading projects">
            <span className="nx-ap-skel nx-ap-skel-row" />
            <span className="nx-ap-skel nx-ap-skel-row" />
          </div>
        );
      }
      if (
        vm.projectsFact.status === "unavailable" &&
        vm.projectsFact.memberships.length === 0
      ) {
        return (
          <p className="nx-ap-note" role="status">
            Could not load projects right now.
          </p>
        );
      }
      return (
        <>
          <button
            type="button"
            className="nx-ap-btn nx-ap-btn-full"
            data-attach="projects"
            onClick={() => setAttachOverlay({ kind: "projects" })}
          >
            Choose projects
          </button>
          {vm.projectsFact.memberships.length > 0 ? (
            vm.projectsFact.memberships.map((m) => {
              const roleText =
                m.roleId
                  ? humanRoleName(resolveJobRole(jobRoles, m.roleId)?.label, m.roleId)
                  : "Member";
              return (
                <button
                  key={m.projectId}
                  type="button"
                  className="nx-ap-line"
                  onClick={() =>
                    setAttachOverlay({ kind: "projects", groupId: m.projectId })
                  }
                >
                  <Layers size={16} aria-hidden="true" />
                  <span className="nx-ap-line-copy">
                    <span className="nx-ap-line-title">
                      {m.name}
                      {m.current ? " · working here now" : ""}
                    </span>
                    <span className="nx-ap-line-sub">{roleText}</span>
                  </span>
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
              );
            })
          ) : (
            <p className="nx-ap-note">In no project.</p>
          )}
        </>
      );
    }

    if (section === "skills") {
      const skillsLoading =
        (vm.grantsEntry.status === "loading" || vm.grantsEntry.status === "idle") &&
        !grantsCatalog;
      const skillsFailed = vm.grantsEntry.status === "unavailable" && !grantsCatalog;
      if (skillsLoading) {
        return (
          <div className="nx-ap-skel-stack" aria-busy="true" aria-label="Reading skills">
            <span className="nx-ap-skel nx-ap-skel-row" />
            <span className="nx-ap-skel nx-ap-skel-row" />
            <span className="nx-ap-skel nx-ap-skel-row" />
          </div>
        );
      }
      if (skillsFailed) {
        return (
          <p className="nx-ap-note" role="status">
            Could not load skills right now.
          </p>
        );
      }
      const skills = grantsCatalog?.skills ?? [];
      const alwaysSkills = skills.filter((s) => s.locked);
      const agentSkills = skills.filter((s) => !s.locked && s.on);
      return (
        <>
          <button
            type="button"
            className="nx-ap-btn nx-ap-btn-full"
            data-attach="skills"
            onClick={() => setAttachOverlay({ kind: "skills" })}
          >
            Choose skills
          </button>
          {alwaysSkills.length > 0 ? (
            <>
              <h3 className="nx-ap-subhead">For every agent</h3>
              {alwaysSkills.map((s) => (
                <button
                  key={s.name}
                  type="button"
                  className="nx-ap-line"
                  onClick={() =>
                    setAttachOverlay({ kind: "skills", itemId: `skill:${s.name}` })
                  }
                >
                  <span className="nx-ap-line-copy">
                    <span className="nx-ap-line-title">{s.name}</span>
                    {s.description ? (
                      <span className="nx-ap-line-sub">{s.description}</span>
                    ) : null}
                  </span>
                  <span className="nx-ap-line-meta">always</span>
                </button>
              ))}
            </>
          ) : null}
          {agentSkills.length > 0 ? (
            <>
              <h3 className="nx-ap-subhead">Only {displayName}</h3>
              {agentSkills.map((s) => (
                <button
                  key={s.name}
                  type="button"
                  className="nx-ap-line"
                  onClick={() =>
                    setAttachOverlay({ kind: "skills", itemId: `skill:${s.name}` })
                  }
                >
                  <span className="nx-ap-line-copy">
                    <span className="nx-ap-line-title">{s.name}</span>
                    {s.description ? (
                      <span className="nx-ap-line-sub">{s.description}</span>
                    ) : null}
                  </span>
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
              ))}
            </>
          ) : null}
          {alwaysSkills.length === 0 && agentSkills.length === 0 ? (
            <p className="nx-ap-note">No skills active.</p>
          ) : null}
          {vm.grantsEntry.summary.nextBootRequired ? (
            <p className="nx-ap-note">Counts from its next start.</p>
          ) : null}
        </>
      );
    }

    if (section === "tools") {
      const toolsLoading =
        (vm.grantsEntry.status === "loading" || vm.grantsEntry.status === "idle") &&
        !grantsCatalog;
      const toolsFailed = vm.grantsEntry.status === "unavailable" && !grantsCatalog;
      if (toolsLoading) {
        return (
          <div className="nx-ap-skel-stack" aria-busy="true" aria-label="Reading tools">
            <span className="nx-ap-skel nx-ap-skel-row" />
            <span className="nx-ap-skel nx-ap-skel-row" />
            <span className="nx-ap-skel nx-ap-skel-row" />
          </div>
        );
      }
      if (toolsFailed) {
        return (
          <p className="nx-ap-note" role="status">
            Could not load tools right now.
          </p>
        );
      }
      const servers = grantsCatalog?.servers ?? [];
      return (
        <>
          <button
            type="button"
            className="nx-ap-btn nx-ap-btn-full"
            data-attach="tools"
            onClick={() => setAttachOverlay({ kind: "tools" })}
          >
            Choose tools
          </button>
          {servers.length > 0 ? (
            servers.map((srv) => {
              const allowedCount = srv.tools.filter((t) => t.allowed).length;
              const lockedAll =
                srv.tools.length > 0 && srv.tools.every((t) => t.canGrantForAgent === false);
              return (
                <button
                  key={srv.name}
                  type="button"
                  className="nx-ap-line"
                  onClick={() =>
                    setAttachOverlay({ kind: "tools", groupId: srv.name })
                  }
                >
                  <ProviderIcon id={srv.name} />
                  <span className="nx-ap-line-copy">
                    <span className="nx-ap-line-title">{serverTitle(srv)}</span>
                    <span className="nx-ap-line-sub">
                      {srv.tools.length} {srv.tools.length === 1 ? "tool" : "tools"}
                    </span>
                  </span>
                  <span className="nx-ap-line-meta">
                    {lockedAll
                      ? "always"
                      : allowedCount > 0
                        ? `${allowedCount} of ${srv.tools.length}`
                        : "none"}
                  </span>
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
              );
            })
          ) : (
            <p className="nx-ap-note">No tool servers reported.</p>
          )}
          <p className="nx-ap-note">
            Counts at once, in every project.{" "}
            {resolvedMember.agentId ? (
              <button
                type="button"
                className="nx-ap-link"
                onClick={() =>
                  openMcpAccessFromAgentPage(
                    ui,
                    resolvedMember.agentId!,
                    "history",
                    vm.target.gatewayUrl,
                  )
                }
              >
                Who changed what
              </button>
            ) : null}
          </p>
        </>
      );
    }

    if (section === "access") {
      const acc = vm.accessEntry.access;
      if (
        !acc &&
        (vm.accessEntry.status === "loading" || vm.accessEntry.status === "idle")
      ) {
        return (
          <div className="nx-ap-skel-stack" aria-busy="true" aria-label="Reading access">
            <span className="nx-ap-skel nx-ap-skel-row" />
            <span className="nx-ap-skel nx-ap-skel-row" />
            <span className="nx-ap-skel nx-ap-skel-row" />
          </div>
        );
      }
      if (!acc) {
        return (
          <p className="nx-ap-note" role="status">
            Could not load what it may touch right now.
          </p>
        );
      }
      return (
        <>
          <h3 className="nx-ap-subhead">Folders</h3>
          {acc.folders.length > 0 ? (
            acc.folders.map((folder) => (
              <div key={folder.path} className="nx-ap-line">
                <span className="nx-ap-line-copy">
                  <span className="nx-ap-line-title">{folder.path}</span>
                  <span className="nx-ap-line-sub">
                    {folder.mode === "r" ? "Only reads" : "Reads and writes"}
                  </span>
                </span>
              </div>
            ))
          ) : (
            <p className="nx-ap-note">No folder reported.</p>
          )}
          <h3 className="nx-ap-subhead">Set by {vm.summary.harnessName}</h3>
          {acc.network && acc.network.length > 0 ? (
            <div className="nx-ap-line">
              <span className="nx-ap-line-copy">
                <span className="nx-ap-line-title">Internet</span>
                <span className="nx-ap-line-sub">
                  {acc.network.map((n) => (n.note ? `${n.name} (${n.note})` : n.name)).join(", ")}
                </span>
              </span>
            </div>
          ) : null}
          {acc.mode ? (
            <div className="nx-ap-line">
              <span className="nx-ap-line-copy">
                <span className="nx-ap-line-title">{acc.mode.label}</span>
                <span className="nx-ap-line-sub">{acc.mode.value}</span>
              </span>
            </div>
          ) : null}
          <div className="nx-ap-line">
            <span className="nx-ap-line-copy">
              <span className="nx-ap-line-title">Hooks</span>
              <span className="nx-ap-line-sub">
                {acc.hooks
                  ? acc.hooks.nexus.length + acc.hooks.own.length > 0
                    ? [
                        acc.hooks.nexus.length > 0 ? `Nexus, ${acc.hooks.nexus.length}` : null,
                        acc.hooks.own.length > 0 ? `Own, ${acc.hooks.own.length}` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")
                    : "None"
                  : "Not reported"}
              </span>
            </span>
          </div>
          <div className="nx-ap-line">
            <span className="nx-ap-line-copy">
              <span className="nx-ap-line-title">Plugins of the program</span>
              <span className="nx-ap-line-sub">
                {acc.plugins
                  ? acc.plugins.length > 0
                    ? `${acc.plugins.length} configured`
                    : "None"
                  : "Not reported"}
              </span>
            </span>
          </div>
          <p className="nx-ap-note">
            Lens shows this; it is changed in {vm.summary.harnessName} itself.
          </p>
        </>
      );
    }

    if (section === "rules") {
      const rulesLoading =
        (vm.grantsEntry.status === "loading" || vm.grantsEntry.status === "idle") &&
        !vm.grantsEntry.config;
      const rulesFailed =
        vm.grantsEntry.status === "unavailable" && !vm.grantsEntry.config;
      if (rulesLoading) {
        return (
          <div className="nx-ap-skel-stack" aria-busy="true" aria-label="Reading initial prompt">
            <span className="nx-ap-skel nx-ap-skel-block" />
          </div>
        );
      }
      if (rulesFailed) {
        return (
          <p className="nx-ap-note" role="status">
            Could not load the initial prompt right now.
          </p>
        );
      }
      return (
        <>
          <p className="nx-ap-note" style={{ paddingTop: 0, paddingBottom: "0.75rem" }}>
            What {displayName} reads first, in every new chat. Counts from its next start.
          </p>
          <textarea
            className="nx-ap-textarea"
            aria-label="Initial prompt"
            rows={10}
            spellCheck={false}
            value={promptDraft}
            onChange={(e) => {
              setPromptDraft(e.currentTarget.value);
              setPromptConflict(null);
            }}
          />
          {promptConflict ? (
            <div className="nx-ap-conflict" role="alert">
              <p className="nx-ap-conflict-head">
                Changed elsewhere since you opened it. Choose which version to keep:
              </p>
              <div className="nx-ap-conflict-cols">
                <div className="nx-ap-conflict-col">
                  <strong>What is saved now</strong>
                  <pre>{promptConflict.latest || "(empty)"}</pre>
                </div>
                <div className="nx-ap-conflict-col">
                  <strong>Your version</strong>
                  <pre>{promptConflict.mine || "(empty)"}</pre>
                </div>
              </div>
              <div className="nx-ap-actions">
                <button
                  type="button"
                  className="nx-ap-btn nx-ap-btn-key"
                  disabled={savingPrompt}
                  aria-busy={savingPrompt ? "true" : undefined}
                  onClick={() => void handleSavePrompt(true)}
                >
                  {savingPrompt ? "Saving…" : "Keep mine and save"}
                </button>
                <button
                  type="button"
                  className="nx-ap-btn"
                  disabled={savingPrompt}
                  onClick={() => {
                    setPromptBase(promptConflict.latest);
                    setPromptDraft(promptConflict.latest);
                    setPromptConflict(null);
                    setPromptFeedback({ tone: "info", text: "Loaded what was saved." });
                  }}
                >
                  Take what is saved
                </button>
              </div>
            </div>
          ) : null}
          <div className="nx-ap-actions">
            <button
              type="button"
              className="nx-ap-btn nx-ap-btn-key"
              disabled={savingPrompt || !promptDirty}
              aria-busy={savingPrompt ? "true" : undefined}
              onClick={() => void handleSavePrompt(false)}
            >
              {savingPrompt ? "Saving…" : "Save"}
            </button>
            <button
              type="button"
              className="nx-ap-btn"
              onClick={() => setPromptEditorOpen(true)}
            >
              <Pencil size={14} aria-hidden="true" />
              Open in the editor
            </button>
          </div>
          {promptFeedback ? (
            <p
              className="nx-ap-feedback"
              data-tone={promptFeedback.tone}
              role={promptFeedback.tone === "error" ? "alert" : "status"}
            >
              {promptFeedback.text}
            </p>
          ) : null}
        </>
      );
    }

    if (section === "id") {
      const idText = formatSupportDetails([
        ["Agent ID", resolvedMember.agentId],
        ["Session ID", resolvedMember.sessionId],
      ]);
      return (
        <>
          <div className="nx-ap-line">
            <span className="nx-ap-small-face">
              <Identicon name={avatar.seed} />
            </span>
            <span className="nx-ap-line-copy">
              <span className="nx-ap-line-title">{displayName}</span>
              <span className="nx-ap-line-sub">
                Links and conversations stay attached to this identity
              </span>
            </span>
          </div>
          <div className="nx-ap-line">
            <span className="nx-ap-line-copy">
              <span className="nx-ap-line-title">Lives on</span>
              <span className="nx-ap-line-sub">
                {remoteNodeOf(resolvedMember) ?? "This computer"}
              </span>
            </span>
          </div>
          <div className="nx-ap-line">
            <span className="nx-ap-line-copy">
              <span className="nx-ap-line-title">Support details</span>
              <span className="nx-ap-line-sub">
                {idText ? "Hidden here; copy for support if needed" : "Not reported"}
              </span>
            </span>
            {idText ? (
              <button
                type="button"
                className="nx-ap-btn"
                onClick={() => {
                  const write = navigator.clipboard?.writeText;
                  if (typeof write !== "function") {
                    setCopiedId("error");
                    return;
                  }
                  void Promise.resolve(write.call(navigator.clipboard, idText)).then(
                    () => {
                      setCopiedId("copied");
                      window.setTimeout(() => setCopiedId("idle"), 1800);
                    },
                    () => {
                      setCopiedId("error");
                      window.setTimeout(() => setCopiedId("idle"), 2400);
                    },
                  );
                }}
              >
                <CopyWord copied={copiedId !== "idle"} before="Copy details" after={copiedId === "error" ? "Could not copy" : "Copied"} />
              </button>
            ) : null}
          </div>
          <div className="nx-ap-line">
            <span className="nx-ap-line-copy">
              <span className="nx-ap-line-title">Rights in Nexus</span>
              <span className="nx-ap-line-sub">Agent</span>
            </span>
          </div>
        </>
      );
    }

    if (section === "now") {
      const recent = vm.timeline.slice(-12).reverse();
      return (
        <>
          <h3 className="nx-ap-subhead" style={{ paddingTop: 0 }}>
            Last things
          </h3>
          {recent.length > 0 ? (
            recent.map((ev) => (
              <div key={ev.id} className="nx-ap-event">
                <span className="nx-ap-line-meta">
                  {ev.when ? formatClockTime(ev.when) : ""}
                </span>
                <span className="nx-ap-event-title" title={ev.title}>
                  {ev.title}
                </span>
                <span className="nx-ap-line-meta">
                  {ev.kind === "you" ? "you" : ev.kind === "file" ? "file" : ev.kind}
                </span>
              </div>
            ))
          ) : vm.timelineStatus === "loading" || vm.timelineStatus === "idle" ? (
            <div className="nx-ap-skel-stack" aria-busy="true" aria-label="Reading recent activity">
              <span className="nx-ap-skel nx-ap-skel-row" />
              <span className="nx-ap-skel nx-ap-skel-row" />
            </div>
          ) : vm.timelineStatus === "unavailable" ? (
            <p className="nx-ap-note" role="status">
              Could not load recent activity right now.
            </p>
          ) : (
            <p className="nx-ap-note">Nothing in the last day.</p>
          )}
          <h3 className="nx-ap-subhead">Files</h3>
          {vm.files.length > 0 ? (
            vm.files.map((file) => (
              <button
                key={file.path}
                type="button"
                className="nx-ap-line"
                onClick={() => openFileFromAgentPage(file.path)}
              >
                <FileText size={16} aria-hidden="true" />
                <span className="nx-ap-line-copy">
                  <span className="nx-ap-line-title">{file.name}</span>
                  <span className="nx-ap-line-sub">{file.path}</span>
                </span>
              </button>
            ))
          ) : vm.timelineStatus === "loading" || vm.timelineStatus === "idle" ? (
            <div className="nx-ap-skel-stack" aria-busy="true" aria-label="Reading files">
              <span className="nx-ap-skel nx-ap-skel-row" />
            </div>
          ) : vm.timelineStatus === "unavailable" ? (
            <p className="nx-ap-note" role="status">
              Could not load files right now.
            </p>
          ) : (
            <p className="nx-ap-note">None.</p>
          )}
        </>
      );
    }

    // sessions
    return (
      <>
        <button
          type="button"
          className="nx-ap-line"
          onClick={() => openChatFromAgentPage(ui, resolvedMember)}
        >
          <Play size={16} aria-hidden="true" />
          <span className="nx-ap-line-copy">
            <span className="nx-ap-line-title">
              {vm.summary.headline || "Current session"}
            </span>
            <span className="nx-ap-line-sub">Running now</span>
          </span>
        </button>
        {remote ? (
          <p className="nx-ap-note">
            Earlier sessions are kept on {remoteNodeOf(resolvedMember) ?? "its machine"}.
          </p>
        ) : vm.sessionsHistory.sessions.length > 0 ? (
          vm.sessionsHistory.sessions.map((ses) => (
            <button
              key={ses.runtimeId}
              type="button"
              className="nx-ap-line"
              onClick={() =>
                openEarlierSessionFromAgentPage(
                  ui,
                  vm.target.gatewayUrl,
                  resolvedMember,
                  ses,
                )
              }
            >
              <History size={16} aria-hidden="true" />
              <span className="nx-ap-line-copy">
                <span className="nx-ap-line-title">
                  {ses.model ? modelDisplayName(ses.model) : "Earlier session"}
                </span>
                <span className="nx-ap-line-sub">
                  {typeof ses.stoppedAt === "number" ? formatClockTime(ses.stoppedAt) : "Ended"}, to read
                </span>
              </span>
            </button>
          ))
        ) : vm.sessionsHistory.status === "loading" || vm.sessionsHistory.status === "idle" ? (
          <div className="nx-ap-skel-stack" aria-busy="true" aria-label="Reading earlier sessions">
            <span className="nx-ap-skel nx-ap-skel-row" />
            <span className="nx-ap-skel nx-ap-skel-row" />
          </div>
        ) : vm.sessionsHistory.status === "unavailable" ? (
          <p className="nx-ap-note" role="status">
            Could not load earlier sessions right now.
          </p>
        ) : (
          <p className="nx-ap-note">No earlier sessions.</p>
        )}
      </>
    );
  };

  const wordCount = promptDraft.trim() ? promptDraft.trim().split(/\s+/).length : 0;
  const lineNumbers = promptDraft
    .split("\n")
    .map((_, i) => String(i + 1))
    .join("\n");

  const tone = { ["--ap-tone" as string]: toneColor } as CSSProperties;
  return (
    <div
      className="nx-ap"
      data-phone-scroll={phone ? "" : undefined}
      data-testid="nexus-agent-page-deco"
      style={tone}
    >
      {/* Hidden theme probes for canvas drawing (100% token-driven, zero literal rgba) */}
      <span
        ref={portraitWaveProbeRef}
        className="nx-ap-probe"
        style={{
          color: vm.offline
            ? "var(--lens-agent-faint)"
            : "color-mix(in srgb, var(--ap-tone) 62%, var(--lens-agent-wave))",
        }}
        aria-hidden="true"
      />
      <span
        ref={activityWaveProbeRef}
        className="nx-ap-probe"
        style={{
          color: "color-mix(in srgb, var(--ap-tone) 80%, var(--lens-agent-wave))",
        }}
        aria-hidden="true"
      />
      <span
        ref={faintProbeRef}
        className="nx-ap-probe"
        style={{ color: "var(--lens-agent-faint)" }}
        aria-hidden="true"
      />
      <span
        ref={titleProbeRef}
        className="nx-ap-probe"
        style={{ color: "var(--lens-agent-title)" }}
        aria-hidden="true"
      />
      <span
        ref={ramProbeRef}
        className="nx-ap-probe"
        style={{ color: "var(--lens-agent-ram-line)" }}
        aria-hidden="true"
      />

      {/* Left tinted portrait */}
      <section className="nx-ap-portrait" aria-label={displayName}>
        <Picture kind="backdrop" name="agents" className="nx-ap-portrait-canvas"><PortraitWaves offline={vm.offline} probeRef={portraitWaveProbeRef} /></Picture>
        {!phone && <button
          type="button"
          className="nx-ap-back"
          onClick={() => openAgentsDirectoryFromAgentPage(ui)}
        >
          <ArrowLeft size={16} aria-hidden="true" />
          Agents
        </button>}
        <div className="nx-ap-face-wrap">
          <span className="nx-ap-portrait-face">
            <Identicon name={avatar.seed} />
          </span>
        </div>
        {phone ? <PhoneTitle title={displayName} line={<><span className="nx-ap-dot" data-tone={vm.summary.statusTone} aria-hidden="true" /> {[vm.summary.statusLabel, vm.summary.subtitleLine].filter(Boolean).join(", ")}</>} />
        : <div className="nx-ap-portrait-id">
          <p className="nx-ap-status">
            <span className="nx-ap-dot" data-tone={vm.summary.statusTone} aria-hidden="true" />
            <span>{vm.summary.statusLabel}</span>
          </p>
          <h1 className="nx-ap-name">{displayName}</h1>
          {vm.summary.subtitleLine ? (
            <p className="nx-ap-subtitle">{vm.summary.subtitleLine}</p>
          ) : null}
        </div>}
      </section>

      {/* Right setup pane */}
      <section className="nx-ap-main">
        {vm.summary.headline ? (
          <p className="nx-ap-headline">{vm.summary.headline}</p>
        ) : null}

        <div className="nx-ap-actions">
          {vm.summary.showSignInPrimary ? (
            <>
              <button
                type="button"
                className="nx-ap-btn nx-ap-btn-key"
                onClick={() =>
                  openProviderManagementFromAgentPage(ui, resolvedMember.agentId ?? null)
                }
              >
                Sign in
              </button>
              <button
                type="button"
                className="nx-ap-btn"
                onClick={() => openTerminalFromAgentPage(ui, resolvedMember)}
              >
                Open its terminal
              </button>
            </>
          ) : (
            <>
              {vm.summary.showPermissionPrimary && activePermissionRequest ? (
                activePermissionRequest.method === "session/request_permission" ? (
                  <>
                    <button
                      type="button"
                      className="nx-ap-btn nx-ap-btn-key"
                      disabled={pendingPermission !== null}
                      aria-busy={pendingPermission === "allow" ? "true" : undefined}
                      onClick={() => void handlePermissionReply("allow")}
                    >
                      {pendingPermission === "allow" ? "Allowing…" : "Allow once"}
                    </button>
                    <button
                      type="button"
                      className="nx-ap-btn"
                      disabled={pendingPermission !== null}
                      aria-busy={pendingPermission === "deny" ? "true" : undefined}
                      onClick={() => void handlePermissionReply("deny")}
                    >
                      {pendingPermission === "deny" ? "Denying…" : "Don’t allow"}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="nx-ap-btn nx-ap-btn-key"
                    onClick={() => openChatFromAgentPage(ui, resolvedMember)}
                  >
                    Answer in the chat
                  </button>
                )
              ) : null}
              {!(
                vm.summary.showPermissionPrimary &&
                activePermissionRequest &&
                activePermissionRequest.method !== "session/request_permission"
              ) ? (
                <button
                  type="button"
                  className={`nx-ap-btn${vm.summary.showPermissionPrimary ? "" : " nx-ap-btn-key"}`}
                  onClick={() => openChatFromAgentPage(ui, resolvedMember)}
                >
                  Open chat
                </button>
              ) : null}
              <button
                type="button"
                className="nx-ap-btn nx-ap-btn-icon"
                aria-label="Open terminal"
                title="Open terminal"
                onClick={() => openTerminalFromAgentPage(ui, resolvedMember)}
              >
                <Terminal size={15} aria-hidden="true" />
              </button>
              {canLifecycle ? (
                <>
                  <button
                    type="button"
                    className="nx-ap-btn nx-ap-btn-icon"
                    aria-label="Restart"
                    title="Restart"
                    disabled={pendingLifecycle !== null}
                    aria-busy={pendingLifecycle === "restart" ? "true" : undefined}
                    onClick={() => setConfirmAction("restart")}
                  >
                    <RefreshCw size={15} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="nx-ap-btn nx-ap-btn-icon"
                    aria-label="Stop"
                    title="Stop"
                    disabled={pendingLifecycle !== null}
                    aria-busy={pendingLifecycle === "stop" ? "true" : undefined}
                    onClick={() => setConfirmAction("stop")}
                  >
                    <Square size={14} aria-hidden="true" />
                  </button>
                </>
              ) : null}
            </>
          )}
        </div>

        {permissionFeedback ? (
          <p className="nx-ap-feedback" data-tone="error" role="alert">
            {permissionFeedback}
          </p>
        ) : null}
        {lifecycleFeedback ? (
          <p
            className="nx-ap-feedback"
            data-tone={lifecycleFeedback.tone}
            role={lifecycleFeedback.tone === "error" ? "alert" : "status"}
          >
            {lifecycleFeedback.text}
          </p>
        ) : null}

        {confirmAction ? (
          <div className="nx-ap-confirm" role="alert">
            <span>
              {confirmAction === "restart"
                ? `${displayName} will restart and continue this conversation.`
                : `${displayName} will stop. Its conversation is kept.`}
            </span>
            <div className="nx-ap-actions">
              <button
                type="button"
                className="nx-ap-btn nx-ap-btn-key"
                disabled={pendingLifecycle !== null}
                onClick={() => void handleLifecycle(confirmAction)}
              >
                {confirmAction === "restart"
                  ? pendingLifecycle === "restart"
                    ? "Restarting…"
                    : "Restart now"
                  : pendingLifecycle === "stop"
                    ? "Stopping…"
                    : "Stop it"}
              </button>
              <button
                type="button"
                className="nx-ap-btn"
                disabled={pendingLifecycle !== null}
                onClick={() => setConfirmAction(null)}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        {/* 42-hour activity graph */}
        <div className="nx-ap-activity">
          {vm.summary.activityUnavailableReason ? (
            <p className="nx-ap-activity-caption">
              <b>Activity</b>
              <span>{vm.summary.activityUnavailableReason}</span>
            </p>
          ) : vm.activityEntry.status === "loading" && vm.activityEntry.points.length === 0 ? (
            <div className="nx-ap-skel-stack" aria-busy="true" aria-label="Reading 42-hour activity">
              <span className="nx-ap-skel nx-ap-skel-caption" />
              <span className="nx-ap-skel nx-ap-skel-wave" />
            </div>
          ) : vm.activityEntry.status === "unavailable" && vm.activityEntry.points.length === 0 ? (
            <p className="nx-ap-activity-caption" role="status">
              <b>Activity</b>
              <span>Could not load activity right now.</span>
            </p>
          ) : (
            <>
              <div className="nx-ap-activity-head">
                <p className="nx-ap-activity-caption" aria-live="polite">
                  <b>{activityCaption.bold}</b>
                  <span>{activityCaption.rest}</span>
                </p>
                <div className="nx-ap-seg" role="group" aria-label="Activity style">
                  <button
                    type="button"
                    aria-pressed={vm.activityStyle === "wave"}
                    onClick={() => vm.setActivityStyle("wave")}
                  >
                    Wave
                  </button>
                  <button
                    type="button"
                    aria-pressed={vm.activityStyle === "bars"}
                    onClick={() => vm.setActivityStyle("bars")}
                  >
                    Bars
                  </button>
                </div>
              </div>
              <ActivityGraph
                points={activityCounts}
                styleMode={vm.activityStyle}
                waveProbeRef={activityWaveProbeRef}
                faintProbeRef={faintProbeRef}
                accentProbeRef={titleProbeRef}
                onSelectNow={() => vm.setActiveSection("now")}
                onHoverIndex={setHoverBucket}
                hoverIndex={hoverBucket}
              />
            </>
          )}
        </div>

        {/* 4 fixed groups + gliding pill + sliding right display */}
        <div
          ref={sectionsRef}
          className={`nx-ap-sections${activeSection && !phone ? " is-detail-open" : ""}`}
        >
          <span
            className="nx-ap-pill"
            aria-hidden="true"
            style={{
              height: `${pillStyle.height}px`,
              transform: `translateY(${pillStyle.top}px)`,
              opacity: pillStyle.visible ? 1 : 0,
            }}
          />
          {AGENT_PAGE_GROUPS.map((group) => (
            <div key={group.title}>
              <h3 className="nx-ap-group-title">{group.title}</h3>
              {group.sections.map((sectionId) => {
                const Icon = SECTION_ICONS[sectionId];
                const info = vm.summary.sections[sectionId];
                const open = activeSection === sectionId;
                return (
                  <div
                    key={sectionId}
                    className={`nx-ap-row-wrap${open ? " is-open" : ""}`}
                  >
                    <button
                      ref={(node) => {
                        rowRefs.current[sectionId] = node;
                      }}
                      type="button"
                      className="nx-ap-row"
                      data-section={sectionId}
                      aria-expanded={open}
                      onClick={() => vm.toggleSection(sectionId)}
                    >
                      <span className="nx-ap-row-icon" aria-hidden="true">
                        <Icon size={16} />
                      </span>
                      <span className="nx-ap-row-label">{info.label}</span>
                      <span
                        className="nx-ap-row-summary"
                        data-failed={info.failed ? "true" : undefined}
                      >
                        {sectionId === "run" ? <HarnessMark harness={harness} /> : null}
                        {info.loading ? (
                          <span className="nx-ap-skel nx-ap-skel-inline" aria-hidden="true" />
                        ) : (
                          <span className="nx-ap-row-summary-text">{info.summary}</span>
                        )}
                      </span>
                      {sectionId === "ram" && info.ramPercent !== null ? (
                        <span className="nx-ap-minibar" aria-hidden="true">
                          <span
                            className="nx-ap-minibar-fill"
                            style={{ width: `${info.ramPercent}%` }}
                          />
                        </span>
                      ) : null}
                    </button>
                  </div>
                );
              })}
            </div>
          ))}

          {activeSection && phone ? (
            <PhoneSheet label={AGENT_PAGE_SECTION_LABELS[activeSection]} subtitle={activeSummary?.readOnlyNotice} onClose={closeSection}>
              <div className={`nx-ap-detail-body${activeReadOnly ? " is-readonly" : ""}`} style={tone} data-testid={`agent-detail-${activeSection}`}>{renderSectionDetail(activeSection)}</div>
            </PhoneSheet>
          ) : activeSection ? (
            <div
              className="nx-ap-detail"
              role="region"
              aria-label={AGENT_PAGE_SECTION_LABELS[activeSection]}
              data-testid={`agent-detail-${activeSection}`}
            >
              <header className="nx-ap-detail-head">
                <h2>{AGENT_PAGE_SECTION_LABELS[activeSection]}</h2>
                <button
                  type="button"
                  className="nx-ap-detail-close"
                  aria-label="Close"
                  title="Close"
                  onClick={closeSection}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </header>
              {activeSummary?.readOnlyNotice ? (
                <p className="nx-ap-far">{activeSummary.readOnlyNotice}</p>
              ) : null}
              <div className={`nx-ap-detail-body${activeReadOnly ? " is-readonly" : ""}`}>
                {renderSectionDetail(activeSection)}
              </div>
            </div>
          ) : null}
        </div>
      </section>

      {/* Full-pane Initial prompt editor overlay */}
      {promptEditorOpen ? (
        <section className="nx-ap-editor" aria-label="Initial prompt editor">
          <header className="nx-ap-editor-head">
            <button
              type="button"
              className="nx-ap-btn nx-ap-btn-quiet"
              onClick={() => setPromptEditorOpen(false)}
            >
              <ArrowLeft size={15} aria-hidden="true" />
              {displayName}
            </button>
            <p className="nx-ap-editor-file">
              <BookOpen size={15} aria-hidden="true" />
              <b>initial-prompt.md</b>
              {promptDirty ? (
                <span className="nx-ap-dirty-dot" title="Unsaved changes" />
              ) : null}
            </p>
            <div className="nx-ap-seg" role="group" aria-label="Editor mode">
              <button
                type="button"
                aria-pressed={!promptEditorRead}
                onClick={() => setPromptEditorRead(false)}
              >
                Write
              </button>
              <button
                type="button"
                aria-pressed={promptEditorRead}
                onClick={() => setPromptEditorRead(true)}
              >
                Read
              </button>
            </div>
            <button
              type="button"
              className="nx-ap-btn nx-ap-btn-key"
              disabled={savingPrompt || !promptDirty}
              aria-busy={savingPrompt ? "true" : undefined}
              onClick={() => void handleSavePrompt(false)}
            >
              {savingPrompt ? "Saving…" : "Save"}
            </button>
          </header>
          {promptConflict ? (
            <div className="nx-ap-conflict nx-ap-conflict-editor" role="alert">
              <p className="nx-ap-conflict-head">
                Changed elsewhere since you opened it. Choose which version to keep:
              </p>
              <div className="nx-ap-conflict-cols">
                <div className="nx-ap-conflict-col">
                  <strong>What is saved now</strong>
                  <pre>{promptConflict.latest || "(empty)"}</pre>
                </div>
                <div className="nx-ap-conflict-col">
                  <strong>Your version</strong>
                  <pre>{promptConflict.mine || "(empty)"}</pre>
                </div>
              </div>
              <div className="nx-ap-actions">
                <button
                  type="button"
                  className="nx-ap-btn nx-ap-btn-key"
                  disabled={savingPrompt}
                  aria-busy={savingPrompt ? "true" : undefined}
                  onClick={() => void handleSavePrompt(true)}
                >
                  {savingPrompt ? "Saving…" : "Keep mine and save"}
                </button>
                <button
                  type="button"
                  className="nx-ap-btn"
                  disabled={savingPrompt}
                  onClick={() => {
                    setPromptBase(promptConflict.latest);
                    setPromptDraft(promptConflict.latest);
                    setPromptConflict(null);
                    setPromptFeedback({ tone: "info", text: "Loaded what was saved." });
                  }}
                >
                  Take what is saved
                </button>
              </div>
            </div>
          ) : null}
          <div className="nx-ap-editor-body">
            {promptEditorRead ? (
              <article className="nx-ap-editor-read">
                {promptDraft || "No initial prompt yet."}
              </article>
            ) : (
              <>
                <pre className="nx-ap-editor-gutter" aria-hidden="true">
                  {lineNumbers}
                </pre>
                <textarea
                  className="nx-ap-editor-textarea"
                  aria-label="initial-prompt.md"
                  spellCheck={false}
                  value={promptDraft}
                  onChange={(e) => {
                    setPromptDraft(e.currentTarget.value);
                    setPromptConflict(null);
                  }}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                      e.preventDefault();
                      void handleSavePrompt(false);
                    }
                  }}
                />
              </>
            )}
          </div>
          <footer className="nx-ap-editor-foot">
            <span>
              {wordCount} {wordCount === 1 ? "word" : "words"}
            </span>
            <span>
              {promptFeedback
                ? promptFeedback.text
                : `Counts from the next start of ${displayName}`}
            </span>
          </footer>
        </section>
      ) : null}

      {attachOverlay ? (
        <AgentAttachOverlay
          ui={ui}
          member={resolvedMember}
          kind={attachOverlay.kind}
          initialGroupId={attachOverlay.groupId}
          initialItemId={attachOverlay.itemId}
          onSwitchKind={(nextKind, opts) =>
            setAttachOverlay((prev) => ({
              kind: nextKind,
              groupId: opts?.groupId ?? null,
              itemId: opts?.itemId ?? null,
              fromBrief: prev?.fromBrief,
            }))
          }
          onClose={() => {
            const returnToBrief = attachOverlay.fromBrief;
            setAttachOverlay(null);
            if (returnToBrief) {
              openChatFromAgentPage(ui, resolvedMember);
            }
          }}
        />
      ) : null}

      {switchingAccount && !remote && resolvedMember.agentId ? (
        <AgentAccountSwitch
          ui={ui}
          member={resolvedMember}
          onChanged={() => {
            setAccountChangedFor(sessionStamp);
            setSwitchingAccount(false);
          }}
          onClose={() => setSwitchingAccount(false)}
        />
      ) : null}
    </div>
  );
}
