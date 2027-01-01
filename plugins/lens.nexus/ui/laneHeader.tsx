import { Rings } from "@/ui/design/motion/Rings";
import { CopySign } from "@/ui/design/motion/CopyWords";
import { resolveAgentActivity } from "./agentActivity";
import { openMachineInSettingsCommand } from "./nexusSettingsCommands";
import { usePhoneLayout } from "@lens/plugin";
import { AgentTools, type AgentToolsSource } from "./AgentTools";
// The Nexus conversation's INDIVIDUAL header (docs/contracts/surface-frame.md;
// surface header revision 2, screens 2, 6 and 7). The frame draws identity, items and
// the general controls in every placement; this file only DECLARES them:
//
//   agent lane: avatar · name (details card, no attach) · harness mark ·
//               state (working, idle, waiting on you, offline) ·
//               [interrupt while working] · [Chat | Terminal for a headed agent]
//   channel:    # mark · name · member avatars (the existing members menu)
//   DM:         name
//
// The Terminal face flips the lane IN PLACE onto the agent's daemon pty, the
// same endpoint as the brief's "Open terminal" (openAgentTerminal): "it is
// just a facet of the terminal, like if I did nexus attach manager inside a
// terminal".
import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, Eraser, Gauge, Play, RotateCcw, Square, SquareTerminal, Unplug, XCircle } from "lucide-react";
import { Identicon } from "@lens/plugin";
import { Button, ModalDialog } from "@lens/plugin";
import { registerModalEscapeDismissal } from "@/ui/workbench/overlays/escapeCoordinator";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { localShellsAvailable } from "@/ui/terminal/localShell";
import { isShellTabOpen } from "@/ui/terminal/shellTabs";
import { openChatOperatorShell, operatorSessionShellKey } from "@/ui/scaffolds/shell/operatorSessionSelection";
import { PresentationMarkView } from "@/ui/workbench/chrome/header/PresentationMark";
import {
  useSurfaceFrameKey,
  useSurfaceHeader,
  type PhoneAgentSwitcher as PhoneAgentSwitcherDecl,
  type SurfaceHeaderDeclaration,
  type SurfaceHeaderItem,
  type SurfaceHeaderTone,
} from "@/ui/workbench/frame/surfaceHeader";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import {
  harnessKind,
  harnessLabel,
  isRemoteMember,
  isStartingPresence,
  remoteNodeOf,
  offersAgentTerminal,
  runtimeCapabilities,
  SIGN_IN_REQUIRED_LABEL,
  type NexusMember,
  type NexusRuntime,
} from "./model";
import { NodeBadge } from "./shared";
import {
  isOwnerPeerLink,
  usePeerLinkLookup,
  type PeerActiveSessionPresence,
  type PeerLinkMode,
} from "./linksApi";
import { findExactRuntimeForMember } from "./components/CompactingStrip";
import { memberPresenceMark, rosterFromCapturedSource } from "./conversationHeader";
import { agentModel, selectRuntime } from "./agentBrief";
import { useNexusAgentSnapshot } from "./hooks";
import { readCachedRuntimeSnapshot, viewerCacheKey } from "./nexusStatusCache";
import { useRuntimeSnapshot } from "./useRuntimeSnapshot";
import { hasLocalRuntimeWatch } from "./runtimeWatchHub";
import { isBridgeOnlyAuthority } from "./bridgeAgents";
import { avatarForMember } from "./store";
import { useLaneAttention, type LaneAttention } from "./laneAttention";
import { agentTerminalEndpoint } from "./terminalEndpoint";
import { classifySideChatBinding, exactAgentParamsAgree, NEXUS_CONVERSATION_RESOLVER_ID, type ExactAgentIdentity } from "./exactAgentSideChat";
import { NO_COMPACTION_SIGNAL_HARNESSES } from "./harnesses";
import type { NexusUi } from "./runtime";
import { ChannelMembersHeader } from "./components/ChannelMembersHeader";
import { AgentAutoApprove, type AutoApproveScope } from "./components/AgentAutoApprove";
import { AgentLifecycleDialog, useAgentMenuActions } from "./components/AgentContextMenu";
import { useRestartConfirm } from "./components/RestartAgentSheet";
import {
  agentLifecycleTargetKey,
  isActiveLifecyclePhase,
  isRuntimeStoppedOrOffline,
  resolveAgentLifecycleAvailability,
} from "./agentLifecycle";
import type { SurfaceRenderProps } from "./plugin-api";
import { InboxHeaderSlot, openLaneInbox } from "./inboxHeaderSlot";
import { PhoneAgentSwitcher, recordSwitcherVisit, SwitcherCount } from "./components/PhoneAgentSwitcher";
import { usePhoneTitleSlot } from "@/ui/workbench/frame/phoneTitleSlot";
import { useAgentSheetIntent } from "./agentSheetIntent";
import { useChatPlace } from "@/stores/workbench/chatPlace";
import { withWayBack } from "./questionPlace";
import { useSilencedBannerHeaderItem, withSilencedBannerItem } from "./components/BannerSilence";

export type LaneFace = "chat" | "terminal";

export const TERMINAL_CONFIRM_SKIP_KEY = "lens.terminalDoor.skipConfirm";

export function readSkipTerminalConfirm(): boolean {
  try {
    return window.localStorage.getItem(TERMINAL_CONFIRM_SKIP_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeSkipTerminalConfirm(skip: boolean): void {
  try {
    if (skip) window.localStorage.setItem(TERMINAL_CONFIRM_SKIP_KEY, "1");
    else window.localStorage.removeItem(TERMINAL_CONFIRM_SKIP_KEY);
  } catch {
    // Preference storage is best-effort.
  }
}

export type LaneTerminalDoorState = Readonly<{
  headed: boolean;
  label: string;
  disabledReason: string | null;
  openTerminal: () => void;
}>;

const LaneTerminalDoorContext = createContext<LaneTerminalDoorState | null>(null);

/** Exposes the enclosing lane's headed-terminal door to the conversation composer. */
export function useLaneTerminalDoor(): LaneTerminalDoorState | null {
  return useContext(LaneTerminalDoorContext);
}

// Loaded on the first flip: the terminal engine (wasm) is not paid for by
// lanes that never show their terminal.
const TerminalPane = lazy(() =>
  import("@/ui/terminal/TerminalPane").then((module) => ({ default: module.TerminalPane })),
);

export type LaneState = Readonly<{
  id:
    | "working"
    | "working_background"
    | "idle"
    | "waiting"
    | "held"
    | "offline"
    | "sign_in"
    | "unreachable"
    | "unknown";
  label: string;
  tone: SurfaceHeaderTone;
}>;

/** Presence words the Gateway may use for "the agent is asking you". */

/** Colour and shape first; the word drops when the row is narrow. Unknown never reads as offline. */
export function laneState(member: NexusMember | null, _turnActive: boolean = false, attention: LaneAttention | null = null): LaneState {
  return resolveAgentActivity({
    member,
    attention,
  }).laneState;
}

const PHONE_AGENT_STATE_LABELS: Record<LaneState["id"], string> = {
  working: "Working",
  working_background: "Working in background",
  idle: "Quiet",
  waiting: "Waiting on you",
  held: "Paused",
  offline: "Offline",
  sign_in: SIGN_IN_REQUIRED_LABEL,
  unreachable: "Unreachable",
  unknown: "Status unavailable",
};

/** Capitalized, human-readable status word for the Phone Agent sheet subtitle. */
export function phoneAgentStateLabel(state: LaneState): string {
  if (state.id === "unknown" && state.label && state.label !== "status unknown") {
    return state.label[0]!.toUpperCase() + state.label.slice(1);
  }
  return PHONE_AGENT_STATE_LABELS[state.id];
}

export { NO_COMPACTION_SIGNAL_HARNESSES };

function memberHarnessLabel(member: NexusMember | null): string | null {
  const harness = member?.agent?.trim();
  return harness && harness !== "human" ? harnessLabel(harness) : null;
}

function StateDot({ state, of }: { state: string; of?: string }) {
  return <span className="nx-lane-state-dot" aria-hidden="true"><Rings when={state} of={of} /></span>;
}

/** The lane's header declaration (pure: tested without a store). */
export interface LaneLifecycleMenuActions {
  canRestart: boolean;
  canStop: boolean;
  canResume: boolean;
  canKill: boolean;
  onRestart?: () => void;
  onStop?: () => void;
  onResume?: () => void;
  onKill?: () => void;
}

export function buildLaneHeader({
  member,
  runtime,
  turnActive,
  attention,
  face,
  setFace,
  onInterrupt,
  onOpenShell,
  shellOpen = false,
  shellWaiting = false,
  avatarSeed,
  card,
  gatewayOffline = false,
  inboxSlotKey,
  toolsSource,
  remoteLink,
  sessionPresence,
  onOpenMachines,
  lifecycleActions,
}: {
  member: NexusMember | null;
  runtime: NexusRuntime | null;
  turnActive: boolean;
  attention?: LaneAttention | null;
  workingSince?: number | null;
  now?: number;
  face: LaneFace;
  setFace: (face: LaneFace) => void;
  onInterrupt: () => void;
  onOpenShell?: () => void;
  shellOpen?: boolean;
  /** the project folder is still being read; the Shell opens once it is known. */
  shellWaiting?: boolean;
  gatewayOffline?: boolean;
  avatarSeed: string;
  /** Accepted for caller compatibility; current model lives in the composer (A-163). */
  model?: string | null;
  card?: ReactNode;
  /** Keys the header's inbox seat to this tile (two tiles of one agent differ). */
  inboxSlotKey?: string;
  toolsSource?: AgentToolsSource;
  /** Optional peer-link metadata for a remote agent session (Talk only · Dana / My machine). */
  remoteLink?: { mode: PeerLinkMode; ownerName?: string | null } | null;
  /** Active remote peer viewers watching this local agent session ("Dana is here"). */
  sessionPresence?: readonly PeerActiveSessionPresence[] | null;
  onOpenMachines?: (node?: string) => void;
  /** quiet status chip shown in the agent header only when auto-approve is enabled. */
  /** operator-only Restart/Stop/Resume/Kill actions placed in the header overflow menu. */
  lifecycleActions?: LaneLifecycleMenuActions | null;
}): SurfaceHeaderDeclaration & { items: SurfaceHeaderItem[] } {
  const name = member?.name ?? avatarSeed;
  const state: LaneState = gatewayOffline ? {id:"unknown", label:"Gateway offline", tone:"neutral"} : laneState(member, turnActive, attention);
  const harness = memberHarnessLabel(member);
  const remoteNode = remoteNodeOf(member);
  const allowRemoteHeaded = !isRemoteMember(member) || remoteLink?.mode === "owner";
  const headed = allowRemoteHeaded && runtime ? runtimeCapabilities(runtime).includes("attach") : false;
  const mark = member && !gatewayOffline ? memberPresenceMark(member) : null;
  const items: SurfaceHeaderItem[] = [];
  if (remoteNode) {
    items.push({
      id: "remote-node",
      label: `Remote node ${remoteNode}`,
      display: "text",
      content: <NodeBadge node={remoteNode} />,
    });
    if (remoteLink) {
      const chipText =
        remoteLink.mode === "talk"
          ? remoteLink.ownerName?.trim()
            ? `Talk only · ${remoteLink.ownerName.trim()}`
            : "Talk only"
          : "My machine";
      items.push({
        id: "remote-mode",
        label: chipText,
        display: "text",
        content: onOpenMachines ? (
          <button
            type="button"
            className="nx-remote-mode-chip"
            data-testid="nexus-remote-mode-chip"
            data-mode={remoteLink.mode}
            onClick={() => onOpenMachines(remoteNode)}
          >
            {chipText}
          </button>
        ) : (
          <span
            className="nx-remote-mode-chip"
            data-testid="nexus-remote-mode-chip"
            data-mode={remoteLink.mode}
          >
            {chipText}
          </span>
        ),
      });
    }
  } else if (sessionPresence && sessionPresence.length > 0) {
    const first = sessionPresence[0]!;
    const uniqueCallers = Array.from(
      new Set(sessionPresence.map((entry) => entry.callerName.trim()).filter(Boolean)),
    );
    const presenceLabel =
      uniqueCallers.length <= 1
        ? `${uniqueCallers[0] ?? first.callerName} is here`
        : `${uniqueCallers[0]} +${uniqueCallers.length - 1} here`;
    items.push({
      id: "session-presence",
      label: presenceLabel,
      display: "text",
      content: onOpenMachines ? (
        <button
          type="button"
          className="nx-session-presence-chip"
          data-testid="nexus-session-presence-chip"
          onClick={() => onOpenMachines(first.peerNode)}
        >
          <span className="nx-session-presence-dot" aria-hidden="true" />
          <span>{presenceLabel}</span>
        </button>
      ) : (
        <span
          className="nx-session-presence-chip"
          data-testid="nexus-session-presence-chip"
        >
          <span className="nx-session-presence-dot" aria-hidden="true" />
          <span>{presenceLabel}</span>
        </span>
      ),
    });
  }
  // A-001: at rest the header is the agent's avatar and name. The harness
  // and the compaction warning stay one step away in ⋯; the state is a quiet
  // dot after the name (active turn elapsed lives only in the working strip: A-167).
  if (harness) {
    items.push({
      id: "harness",
      label: headed ? `${harness}, headed` : harness,
      display: "icon",
      fold: "always",
      ...(mark
        ? { content: <PresentationMarkView mark={mark} fallbackText={harness} /> }
        : { icon: <span className="nx-lane-harness-text">{harness}</span> }),
    });
  }
  items.push({
    id: "state",
    label: state.label,
    display: "icon",
    tone: state.tone,
    // story 2 (main design "Sender ●"): the chat tab shows this same dot.
    tab: true,
    icon: state.id === "held" ? <SquareTerminal aria-hidden="true" /> : <StateDot state={state.id} of={member?.name} />,
  });
  if (
    !gatewayOffline &&
    member &&
    NO_COMPACTION_SIGNAL_HARNESSES.has(harnessKind(member.agent))
  ) {
    items.push({
      id: "compaction-unsupported",
      label: `${harness ?? "Harness"} does not report compaction`,
      display: "icon",
      icon: <Gauge aria-hidden="true" />,
      fold: "always",
    });
  }
  if (state.id === "working") {
    items.push({
      id: "interrupt",
      label: `Interrupt ${name}`,
      kind: "tool",
      display: "icon",
      icon: <Square aria-hidden="true" />,
      fold: toolsSource ? "always" : 3,
      onSelect: onInterrupt,
    });
  }
  if (lifecycleActions) {
    if (lifecycleActions.canRestart && lifecycleActions.onRestart) {
      items.push({
        id: "restart-agent",
        label: "Restart agent",
        kind: "tool",
        display: "text",
        fold: "always",
        tabMenu: true,
        icon: <RotateCcw aria-hidden="true" />,
        onSelect: lifecycleActions.onRestart,
      });
    }
    if (lifecycleActions.canStop && lifecycleActions.onStop) {
      items.push({
        id: "stop-agent",
        label: "Stop agent",
        kind: "tool",
        display: "text",
        fold: "always",
        tabMenu: true,
        icon: <Square aria-hidden="true" />,
        onSelect: lifecycleActions.onStop,
      });
    }
    if (lifecycleActions.canResume && lifecycleActions.onResume) {
      items.push({
        id: "resume-agent",
        label: "Resume agent",
        kind: "tool",
        display: "text",
        fold: "always",
        tabMenu: true,
        icon: <Play aria-hidden="true" />,
        onSelect: lifecycleActions.onResume,
      });
    }
    if (lifecycleActions.canKill && lifecycleActions.onKill) {
      items.push({
        id: "kill-agent",
        label: "Kill runtime",
        kind: "tool",
        display: "text",
        tone: "danger",
        fold: "always",
        tabMenu: true,
        icon: <XCircle aria-hidden="true" />,
        onSelect: lifecycleActions.onKill,
      });
    }
  }
  // The standalone fallback keeps the original pair in wide/floating
  // chat headers (omitted in rail by SurfaceFrameRow). The old header Chat | Terminal
  // switch is retired in favor of the composer's Monitor door (A-056).
  items.push({
    id: "chat-tools",
    label: "Session tools",
    kind: toolsSource ? "tool" : "center",
    content: toolsSource ? <AgentTools key={toolsSource.laneKey} source={toolsSource} details={card} owner={inboxSlotKey??name}
       member={member} runtime={runtime} shellOpen={shellOpen} shellWaiting={shellWaiting} onOpenShell={onOpenShell}/> : (
      <div className="lens-surface-frame-center-pill" data-testid="nexus-lane-center-tools">
        {localShellsAvailable() && <><button
          type="button"
          className="lens-surface-frame-center-btn"
          aria-label={shellOpen ? "Focus Shell" : "Open Shell"}
          aria-pressed={shellOpen}
          title={
            shellWaiting
              ? "Waiting for this session’s Shell"
              : shellOpen
                ? "Focus Shell (your own shell)"
                : "Open Shell (your own shell)"
          }
          data-testid="nexus-lane-shell-btn"
          disabled={shellWaiting}
          onClick={(event) => { if (event.nativeEvent.isTrusted) onOpenShell?.(); }}
        >
          <SquareTerminal aria-hidden="true" />
        </button>
        <span className="lens-surface-frame-center-sep" aria-hidden="true" /></>}
        <InboxHeaderSlot owner={inboxSlotKey ?? name} />
      </div>
    ),
  });

  const terminalLeading = face === "terminal" ? (
    <button
      type="button"
      className="nx-lane-back-btn"
      data-testid="nexus-lane-header-back-chat"
      aria-label="Back to chat"
      title="Back to chat (Esc)"
      onClick={() => setFace("chat")}
    >
      <ArrowLeft aria-hidden="true" />
      <span>Chat</span>
    </button>
  ) : undefined;

  return {
    ...(toolsSource ? {inlineSessionTools:true} : {}),
    identity: {
      ...(terminalLeading ? { leading: terminalLeading } : {}),
      mark: <Identicon seed={avatarSeed} className="nx-lane-avatar" />,
      title: face === "terminal" ? `${name} · Terminal` : name,
      ...(card ? { card } : {}),
    },
    items,
    link: `@${name}`,
  };
}

function CopyRow({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="nx-lane-details-row">
      <span className="nx-lane-details-key">{label}</span>
      <span className="nx-lane-details-value">{value}</span>
      <button
        type="button"
        className="nx-lane-details-copy"
        aria-label={`Copy ${label}`}
        title={copied ? "Copied" : `Copy ${label}`}
        onClick={() => {
          void navigator.clipboard?.writeText(value).then(() => setCopied(true), () => undefined);
        }}
      >
        <CopySign copied={copied} />
      </button>
    </div>
  );
}

/** Details only (A-163 / A-166: model and folder live in the composer, not duplicated here). */
export function AgentAutoContinueToggle({
  ui,
  agentKey,
  laneKey,
}: {
  ui: NexusUi;
  agentKey: string;
  laneKey?: string | null;
}) {
  const [enabled, setEnabled] = useState(() => ui.isAutoContinueEnabled(agentKey));
  useEffect(() => {
    setEnabled(ui.isAutoContinueEnabled(agentKey));
    const onChanged = (event: Event) => {
      if (!(event instanceof CustomEvent) || !event.detail) return;
      const detail = event.detail as { agentKey?: string; enabled?: boolean };
      if (detail.agentKey === agentKey.trim().toLowerCase() && typeof detail.enabled === "boolean") {
        setEnabled(detail.enabled);
      }
    };
    window.addEventListener("lens:nexus-auto-continue-changed", onChanged);
    return () => window.removeEventListener("lens:nexus-auto-continue-changed", onChanged);
  }, [ui, agentKey]);

  return (
    <div className="nx-auto-approve-setting">
      <label className="nx-auto-approve-label" data-testid="nexus-agent-auto-continue">
        <span className="nx-agent-setting-text">Auto-continue on API error</span>
        <input
          type="checkbox"
          role="switch"
          checked={enabled}
          onChange={(event) => {
            const next = event.target.checked;
            setEnabled(next);
            ui.setAutoContinueEnabled(agentKey, next, laneKey ?? undefined);
          }}
        />
      </label>
    </div>
  );
}

export function LaneDetailsCard({
  name,
  avatarSeed,
  harness,
  headed,
  state,
  session,
  autoApprove,
}: {
  name: string;
  avatarSeed: string;
  harness: string | null;
  headed: boolean;
  state: string;
  model?: string | null;
  folder?: string | null;
  session: string | null;
  autoApprove?: ReactNode;
}) {
  return (
    <div className="nx-lane-details" data-testid="nexus-lane-details">
      <div className="nx-lane-details-head">
        <Identicon seed={avatarSeed} className="nx-lane-details-avatar" />
        <div className="nx-lane-details-who">
          <span className="nx-lane-details-name">{name}</span>
          <span className="nx-lane-details-sub">
            {[harness, headed ? "headed" : null, state].filter(Boolean).join(" · ")}
          </span>
        </div>
      </div>
      <CopyRow label="session" value={session ?? "not reported"} />
      {autoApprove ? <div className="nx-lane-details-setting">{autoApprove}</div> : null}
    </div>
  );
}

type LaneParams = SurfaceRenderProps["params"];

function stringParam(params: LaneParams, key: string): string {
  const value = params[key];
  return typeof value === "string" ? value.trim() : "";
}

const NO_UNRETAINED_SUB = () => () => {};
const NO_UNRETAINED_VERSION = () => 0;

/** The session lane's live header: member, runtime, turn and face. */
function useAgentLaneHeader(ui: NexusUi, params: LaneParams, binding: SurfaceRenderProps["chatBinding"]) {
  const target = stringParam(params, "target");
  const agentId = stringParam(params, "agentId");
  const sessionId = stringParam(params, "sessionId");
  const snapshot = useNexusAgentSnapshot(ui.store, {
    agentId: agentId || null,
    sessionId: sessionId || null,
    name: target || null,
  });
  useSyncExternalStore(
    ui.onUnretainedSessionChange ?? NO_UNRETAINED_SUB,
    ui.unretainedSessionVersionSnapshot ?? NO_UNRETAINED_VERSION,
    ui.unretainedSessionVersionSnapshot ?? NO_UNRETAINED_VERSION,
  );
  const gatewayUrl = stringParam(params, "gatewayUrl");
  const nodeParam = stringParam(params, "node").trim().toLowerCase() || undefined;
  const connectedGateway = snapshot.status?.connected ? snapshot.status.gatewayUrl : null;
  const bound = classifySideChatBinding(binding);
  const selectors = ["gatewayUrl", "agentId", "sessionId"] as const;
  const hasSelector = (key: string) => Object.prototype.hasOwnProperty.call(params, key);
  const hasSelectors = selectors.some(hasSelector);
  const complete = !hasSelectors ||
    (agentId && sessionId && (!hasSelector("gatewayUrl") || gatewayUrl === connectedGateway));
  // Older side chats carry a display name alongside any captured selectors.
  // They may resolve a legacy name only when the binding and params agree.
  const legacy = binding?.resolverId === NEXUS_CONVERSATION_RESOLVER_ID && bound.kind === "other" ? binding.target : null;
  const agrees = bound.kind === "exact" ? exactAgentParamsAgree(bound.identity, params)
    : bound.kind === "other" && (!legacy || (
        legacy.mode === "session" && legacy.target === target && !legacy.me &&
        selectors.every(key => legacy[key] === params[key]) &&
        (legacy.node ?? undefined) === (params.node ?? undefined)
      ));
  const exactSelectorAuthority = hasSelectors && connectedGateway
    ? {
        gatewayUrl: connectedGateway,
        agentId,
        sessionId,
        ...(nodeParam ? { node: nodeParam } : {}),
      }
    : undefined;
  const exactLiveMember = target && connectedGateway && complete && agrees &&
    (params.me === undefined || params.me === "") && rosterFromCapturedSource(snapshot, connectedGateway)
    ? ui.memberForAgent(target, exactSelectorAuthority)
    : null;
  // Keep the pane header pinned to the unambiguous live
  // successor on the same (agentId, locality/node, gateway) if the bound
  // sessionId is stopped, offline, or replaced.
  const successorLiveMember =
    target &&
    connectedGateway &&
    complete &&
    agrees &&
    exactSelectorAuthority &&
    (params.me === undefined || params.me === "") &&
    !snapshot.gatewayOffline &&
    !ui.store.replacingPublishedAuthority &&
    rosterFromCapturedSource(snapshot, connectedGateway) &&
    typeof ui.liveSuccessorMemberForAgent === "function"
      ? ui.liveSuccessorMemberForAgent(target, exactSelectorAuthority)
      : null;
  const liveMember = successorLiveMember ?? exactLiveMember;
  const memberAgentId = liveMember?.agentId;
  const memberSessionId = liveMember?.sessionId;
  const memberNode = hasSelectors ? nodeParam : (remoteNodeOf(liveMember) ?? undefined);
  const liveAuthority = useMemo<ExactAgentIdentity | undefined>(() =>
    connectedGateway && memberAgentId && memberSessionId
      ? {
          gatewayUrl: connectedGateway,
          agentId: memberAgentId,
          sessionId: memberSessionId,
          ...(memberNode ? { node: memberNode } : {}),
        }
      : undefined, [connectedGateway, memberAgentId, memberSessionId, memberNode]);
  const sessionUnretained = Boolean(
    liveAuthority && ui.isSessionUnretained?.(target, liveAuthority),
  );
  const isRemoteLane = Boolean(memberNode || isRemoteMember(liveMember));
  const peerLookupScopeKey = [
    snapshot.sourceEpoch ?? 0,
    snapshot.status?.sourceGeneration?.trim() ?? "",
    ui.store.cacheAuthority ?? "",
  ].join("\0");
  const remoteLink = usePeerLinkLookup(
    ui.ctx.backend,
    snapshot.status?.connected ? liveAuthority?.gatewayUrl ?? snapshot.status?.gatewayUrl ?? null : null,
    memberNode ?? remoteNodeOf(liveMember) ?? null,
    peerLookupScopeKey,
  );
  const allowRemoteTerminal = !isRemoteLane || isOwnerPeerLink(remoteLink);
  const headerViewerKey = snapshot.status ? viewerCacheKey(snapshot.status) : undefined;
  const runtimeSnapshot = useRuntimeSnapshot(
    ui.ctx,
    liveAuthority && !sessionUnretained && !isRemoteLane
      ? { gatewayUrl: liveAuthority.gatewayUrl, agentId: liveAuthority.agentId, runtimeId: liveAuthority.sessionId }
      : undefined,
    snapshot.sourceEpoch,
    headerViewerKey,
  );
  // Older hosts have no runtime stream. Accept REST evidence only for the
  // exact owner of this read, including when the pane is retargeted in place.
  const [restRead, setRestRead] = useState<{ owner: ExactAgentIdentity; runtime: NexusRuntime | null }>();
  const hasWatch = runtimeSnapshot !== undefined;
  useEffect(() => {
    if (
      hasWatch ||
      !liveAuthority ||
      sessionUnretained ||
      isRemoteLane ||
      isBridgeOnlyAuthority(liveAuthority.gatewayUrl) ||
      hasLocalRuntimeWatch(ui.ctx, liveAuthority.gatewayUrl, liveAuthority.agentId)
    ) return;
    let cancelled = false;
    void (async () => {
      const location = typeof ui.waitForLocalAgentSource === "function"
        ? await ui.waitForLocalAgentSource(liveAuthority.gatewayUrl, liveAuthority.agentId)
        : typeof ui.localAgentSourceState === "function"
          ? ui.localAgentSourceState(liveAuthority.gatewayUrl, liveAuthority.agentId)
          : "remote";
      if (cancelled || location !== "remote") return;
      try {
        const result = await ui.ctx.backend.invoke<{ runtimes: NexusRuntime[] }>("agent_runtimes", {
          agentId: liveAuthority.agentId, expectedGatewayUrl: liveAuthority.gatewayUrl,
        }, { read: true });
        if (cancelled) return;
        const rows = result.runtimes.filter(row => row.agentId === liveAuthority.agentId && row.runtimeId === liveAuthority.sessionId);
        setRestRead({ owner: liveAuthority, runtime: selectRuntime(rows) });
      } catch {
        if (!cancelled) setRestRead(undefined);
      }
    })();
    return () => { cancelled = true; };
  }, [liveAuthority, hasWatch, isRemoteLane, sessionUnretained, ui]);
  const cachedHeaderRuntime =
    liveAuthority &&
    headerViewerKey !== undefined &&
    !sessionUnretained &&
    !isRemoteLane &&
    runtimeSnapshot?.phase === "awaitingSnapshot"
      ? (readCachedRuntimeSnapshot(
          liveAuthority.gatewayUrl,
          liveAuthority.agentId,
          liveAuthority.sessionId,
          headerViewerKey,
        )?.runtime ?? null)
      : null;
  const exactFleetRuntime =
    liveAuthority && allowRemoteTerminal && !sessionUnretained && !snapshot.gatewayOffline
      ? findExactRuntimeForMember(snapshot.runtimes, {
          agentId: liveAuthority.agentId,
          sessionId: liveAuthority.sessionId,
          name: liveMember?.name ?? target,
          remote: isRemoteLane,
          node: memberNode ?? remoteNodeOf(liveMember) ?? null,
        })
      : null;
  const liveRuntime = runtimeSnapshot
    ? runtimeSnapshot.phase === "ready"
      ? (runtimeSnapshot.runtime ?? null)
      : runtimeSnapshot.phase === "awaitingSnapshot"
        ? (cachedHeaderRuntime ?? exactFleetRuntime)
        : null
    : exactFleetRuntime ?? (restRead && restRead.owner === liveAuthority ? restRead.runtime : null);
  // Only a last-proved exact lane supplies terminal presentation. Its daemon
  // connection is independent of Gateway status (including C6 stale-PID loss).
  // Every new attach still revalidates the local agent/session at the daemon.
  const disconnected = snapshot.status?.connected !== true;
  const retained = useRef<{ member: NexusMember; identity: ExactAgentIdentity; runtime: NexusRuntime; viewer: string | null | undefined; target: string } | null>(null);
  const proved = retained.current?.identity;
  if (liveAuthority && proved && (liveAuthority.gatewayUrl !== proved.gatewayUrl ||
      liveAuthority.agentId !== proved.agentId || liveAuthority.sessionId !== proved.sessionId ||
      (liveAuthority.node ?? null) !== (proved.node ?? null))) {
    // A proved replacement owns no capability from the previous runtime,
    // even while its own runtime read is pending under the same name.
    retained.current = null;
  }
  if (!disconnected) {
    if (liveMember && liveAuthority && liveRuntime) {
      retained.current = {member:liveMember, identity:liveAuthority, runtime:liveRuntime, viewer:ui.store.cacheAuthority, target};
    } else if (!liveAuthority || retained.current?.viewer !== ui.store.cacheAuthority ||
        runtimeSnapshot?.phase === "ready" || (restRead?.owner === liveAuthority && restRead.runtime === null)) {
      retained.current = null;
    }
  }
  const cached = retained.current;
  const viewer = ui.store.cacheAuthority;
  const matchingViewer = !cached || viewer === cached.viewer || (disconnected && viewer == null);
  const matchingSource = !cached || [snapshot.status?.gatewayUrl, snapshot.status?.offlineGatewayUrl]
    .every(source => !source || source === cached.identity.gatewayUrl);
  // Legacy exact-ID pairs captured the connected Gateway on entry. Omitting
  // the URL is not a retarget; an explicitly supplied URL must still agree.
  const matchingIdentity = !cached || (hasSelectors
    ? agentId === cached.identity.agentId &&
      (liveAuthority?.sessionId ?? sessionId) === cached.identity.sessionId &&
      (!hasSelector("gatewayUrl") || gatewayUrl === cached.identity.gatewayUrl)
    : cached.target === target);
  if (cached && (!agrees || !matchingViewer || !matchingSource || !matchingIdentity ||
      (params.me !== undefined && params.me !== ""))) retained.current = null;
  const previous = retained.current;
  // Also bridge the same-source reconnect read; never remount a live daemon
  // terminal just because fresh Gateway runtime evidence is still pending.
  const held = previous && (disconnected || liveAuthority) ? previous : null;
  const member = liveMember ?? held?.member ?? null;
  const authority = liveAuthority ?? held?.identity;
  const runtime = liveRuntime ?? held?.runtime ?? null;
  const laneKey = authority ? ui.sessionLaneKey(target, authority) : null;
  const [attached, setAttached] = useState<{identity:ExactAgentIdentity; owner:object}>();
  const attachmentScope = JSON.stringify([
    bound.kind === "exact" ? bound.identity : legacy,
    hasSelectors ? [gatewayUrl, agentId, sessionId] : target,
    authority?.agentId, authority?.sessionId, authority?.node,
    params.mode, params.me, snapshot.status?.offlineGatewayUrl ?? snapshot.status?.gatewayUrl ?? authority?.gatewayUrl,
    ui.store.cacheAuthority ?? (disconnected ? retained.current?.viewer : undefined),
  ]);
  const selectionScope = useRef({key:attachmentScope, owner:{}});
  if (selectionScope.current.key !== attachmentScope) selectionScope.current = {key:attachmentScope,owner:{}};
  const selectionOwner = selectionScope.current.owner;
  const remoteNode = remoteNodeOf(member) ?? authority?.node ?? null;
  const onLinkedComputer = Boolean(remoteNode || isRemoteMember(member));
  const allowRemoteLaneTerminal = !onLinkedComputer || isOwnerPeerLink(remoteLink);
  // A peer lane without an Owner link never shows a terminal, whatever IDs collide.
  const terminalMatched = attached?.owner === selectionOwner && !!authority && allowRemoteLaneTerminal &&
    attached.identity.gatewayUrl === authority.gatewayUrl &&
    attached.identity.agentId === authority.agentId && attached.identity.sessionId === authority.sessionId &&
    (attached.identity.node ?? null) === (authority.node ?? null);
  const terminalOpen = terminalMatched &&
    (!runtime || isRuntimeStoppedOrOffline(member, runtime) || offersAgentTerminal(runtime, onLinkedComputer, snapshot.status));
  const setFace = (next: LaneFace) => setAttached(next === "terminal" && authority ? {identity:authority,owner:selectionOwner} : undefined);
  const endpoint = useMemo(() => member && authority ? agentTerminalEndpoint(member.name, authority) : null, [member?.name, authority?.gatewayUrl, authority?.agentId, authority?.sessionId, authority?.node]);
  const attention = useLaneAttention(endpoint?.endpointId);
  const resolvedActivity = resolveAgentActivity({
    member,
    attention,
    gatewayOffline: disconnected,
  });
  const turnActive = resolvedActivity.working;
  const state: LaneState = resolvedActivity.laneState;
  const model = agentModel(ui, member, runtime);
  const avatarSeed = member ? avatarForMember(member, snapshot.avatars).seed : target;
  const headed = allowRemoteLaneTerminal && runtime
    ? runtimeCapabilities(runtime).includes("attach")
    : false;
  const terminalOffered = headed && offersAgentTerminal(runtime, onLinkedComputer, snapshot.status);

  const layout = useLayoutPortOptional();
  // The lane's daemon terminal and the user's local, session-keyed Shell are
  // independent. Open through the chat contract, never the daemon terminal.
  const shellKey = operatorSessionShellKey(authority && {
    kind: "linked",
    gatewayUrl: authority.gatewayUrl,
    agentId: authority.agentId,
    sessionId: authority.sessionId,
    node: authority.node,
  });
  const shellOpen = Boolean(layout && shellKey && isShellTabOpen(layout, { sessionKey: shellKey }));
  const frameKey = useSurfaceFrameKey();
  const shellWaiting = !layout || !shellKey || !frameKey;
  const onOpenShell = useCallback(() => {
    if (!layout || !shellKey || !frameKey) return;
    openChatOperatorShell(layout, frameKey, shellKey);
  }, [frameKey, layout, shellKey]);

  const onInterrupt = useCallback(() => {
    if (!authority) return;
    void ui.interruptSession(target, undefined, authority).catch((error) => ui.ctx.fail("nexus.interrupt", error));
  }, [authority, target, ui]);
  const writeAuthenticated =
    !snapshot.gatewayOffline &&
    snapshot.status?.connected === true &&
    snapshot.status.writeAuthenticated === true;
  const autoApproveScope: AutoApproveScope | null =
    liveAuthority && liveMember && writeAuthenticated && !sessionUnretained
      ? {
          gatewayUrl: liveAuthority.gatewayUrl,
          agentId: liveAuthority.agentId,
          sessionId: liveAuthority.sessionId,
          ...(liveAuthority.node ? { node: liveAuthority.node } : {}),
        }
      : null;
  const autoApproveScopeKey = autoApproveScope
    ? JSON.stringify([
        snapshot.sourceEpoch,
        snapshot.status?.sourceGeneration,
        autoApproveScope.gatewayUrl,
        autoApproveScope.agentId,
        autoApproveScope.sessionId,
        autoApproveScope.node,
      ])
    : undefined;
  const card = member ? (
    <LaneDetailsCard
      name={member.name}
      avatarSeed={avatarSeed}
      harness={memberHarnessLabel(member)}
      headed={headed}
      state={state.label}
      session={member.sessionId || null}
      autoApprove={
        autoApproveScope ? (
          <>
            <AgentAutoApprove key={autoApproveScopeKey} ctx={ui.ctx} scope={autoApproveScope} />
            <AgentAutoContinueToggle
              ui={ui}
              agentKey={member.name || target}
              laneKey={laneKey}
            />
          </>
        ) : (
          <AgentAutoContinueToggle
            ui={ui}
            agentKey={member.name || target}
            laneKey={laneKey}
          />
        )
      }
    />
  ) : undefined;
  const onOpenMachines = useCallback(
    (node?: string) => {
      openMachineInSettingsCommand(ui, node);
    },
    [ui],
  );
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [dontAskAgain, setDontAskAgain] = useState(false);
  const confirmOpenerRef = useRef<HTMLElement | null>(null);
  // The lane the confirmation was opened for. A retarget (any change of
  // Gateway, agent, session, node or selection scope) revokes the dialog.
  const confirmOwnerRef = useRef<{ identity: ExactAgentIdentity; owner: object } | null>(null);
  const sameOwner = (a: ExactAgentIdentity, b: ExactAgentIdentity) =>
    a.gatewayUrl === b.gatewayUrl && a.agentId === b.agentId && a.sessionId === b.sessionId &&
    (a.node ?? null) === (b.node ?? null);
  const offline = state.id === "offline" || runtime?.presence === "offline";
  const terminalDisabledReason = offline
    ? `${member?.name ?? target} is offline: no terminal session to show`
    : null;
  const requestOpenTerminal = useCallback(() => {
    if (!terminalOffered || !authority || terminalDisabledReason) return;
    if (readSkipTerminalConfirm()) {
      setAttached({ identity: authority, owner: selectionOwner });
      return;
    }
    confirmOpenerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    confirmOwnerRef.current = { identity: authority, owner: selectionOwner };
    setDontAskAgain(false);
    setConfirmOpen(true);
  }, [authority, terminalOffered, selectionOwner, terminalDisabledReason]);
  const cancelTerminalConfirm = useCallback(() => {
    setConfirmOpen(false);
    confirmOwnerRef.current = null;
    const opener = confirmOpenerRef.current;
    confirmOpenerRef.current = null;
    if (opener && opener.isConnected) {
      window.requestAnimationFrame(() => opener.focus());
    }
  }, []);
  const acceptTerminalConfirm = useCallback(() => {
    const opened = confirmOwnerRef.current;
    confirmOwnerRef.current = null;
    setConfirmOpen(false);
    confirmOpenerRef.current = null;
    // Act only on the exact lane (local or Owner remote) the dialog was opened for.
    if (!opened || !authority || !terminalOffered || terminalDisabledReason || !allowRemoteLaneTerminal ||
        opened.owner !== selectionOwner || !sameOwner(opened.identity, authority)) return;
    if (dontAskAgain) writeSkipTerminalConfirm(true);
    setAttached({ identity: authority, owner: selectionOwner });
  }, [authority, dontAskAgain, terminalOffered, selectionOwner, terminalDisabledReason]);
  // Revoke an open confirmation as soon as its lane changes under it.
  useEffect(() => {
    const opened = confirmOwnerRef.current;
    if (!confirmOpen || !opened) return;
    if (!authority || !terminalOffered || opened.owner !== selectionOwner || !sameOwner(opened.identity, authority)) {
      confirmOwnerRef.current = null;
      confirmOpenerRef.current = null;
      setConfirmOpen(false);
    }
  }, [authority, confirmOpen, terminalOffered, selectionOwner]);

  const terminalDoor = useMemo<LaneTerminalDoorState | null>(() => {
    if (!member || !authority || sessionUnretained || !terminalOffered) return null;
    return {
      headed: true,
      label: `Open ${member.name}'s terminal`,
      disabledReason: terminalDisabledReason,
      openTerminal: requestOpenTerminal,
    };
  }, [authority, terminalOffered, member, requestOpenTerminal, sessionUnretained, terminalDisabledReason]);

  const agentMenu = useAgentMenuActions(ui, disconnected);
  const lifecycleOps = useSyncExternalStore(
    ui.agentLifecycle?.subscribe ?? NO_UNRETAINED_SUB,
    () => ui.agentLifecycle?.getSnapshot() ?? null,
    () => null,
  );
  const activeLifecycleOp =
    authority && lifecycleOps
      ? (lifecycleOps.get(
          agentLifecycleTargetKey(
            authority.gatewayUrl,
            authority.agentId,
            authority.sessionId,
            authority.node,
          ),
        ) ?? null)
      : null;
  const lifecycleAvail = useMemo(
    () =>
      member && authority && !sessionUnretained
        ? resolveAgentLifecycleAvailability({
            status: snapshot.status,
            offline: disconnected,
            member,
            runtime,
            operation: activeLifecycleOp,
            remoteAllowed: allowRemoteLaneTerminal,
          })
        : null,
    [
      activeLifecycleOp,
      allowRemoteLaneTerminal,
      authority,
      disconnected,
      member,
      runtime,
      sessionUnretained,
      snapshot.status,
    ],
  );
  const restartConfirm = useRestartConfirm(
    async (target) => {
      await ui.runAgentLifecycleAction(target, "restart");
    },
    (target) => {
      const node = remoteNodeOf(target);
      ui.openAgentSession(target.name, {
        agentId: target.agentId ?? "",
        sessionId: target.sessionId,
        ...(node ? { node } : {}),
      });
    },
  );
  const requestRestart = restartConfirm.request;
  const lifecycleActions = useMemo<LaneLifecycleMenuActions | null>(() => {
    if (
      !lifecycleAvail?.authorized ||
      !lifecycleAvail.target ||
      !member ||
      typeof ui.runAgentLifecycleAction !== "function"
    ) {
      return null;
    }
    return {
      canRestart: lifecycleAvail.canRestart,
      canStop: lifecycleAvail.canStop,
      canResume: lifecycleAvail.canResume,
      canKill: !lifecycleAvail.isStopped && typeof ui.killAgent === "function",
      onRestart: () => requestRestart(member),
      onStop: () => {
        void ui.runAgentLifecycleAction(member, "stop").catch(() => undefined);
      },
      onResume: () => {
        void ui.runAgentLifecycleAction(member, "resume").catch(() => undefined);
      },
      onKill: () => {
        agentMenu.startKill(member);
      },
    };
  }, [agentMenu, lifecycleAvail, member, requestRestart, ui]);

  const phone = usePhoneLayout();
  // the phone header switches agents. Keyed by agent, not by render.
  const switcherName = member?.name ?? "";
  const switcherAgentId = authority?.agentId;
  const switcherSessionId = authority?.sessionId;
  const switcherNode = authority?.node;
  const switcher = useMemo<PhoneAgentSwitcherDecl | undefined>(() => {
    if (!phone || !switcherName) return undefined;
    const current = { name: switcherName, agentId: switcherAgentId, sessionId: switcherSessionId, node: switcherNode };
    return {
      subtitle: <SwitcherCount ui={ui} />,
      render: controls => <PhoneAgentSwitcher ui={ui} current={current} {...controls} />,
      seen: () => recordSwitcherVisit(ui, current),
    };
  }, [phone, ui, switcherName, switcherAgentId, switcherSessionId, switcherNode]);
  const baseHeader = member && authority && !sessionUnretained
    ? buildLaneHeader({
        inboxSlotKey: frameKey ?? undefined,
        toolsSource: !phone && laneKey ? {
          ui,
          laneKey,
          offline: disconnected,
          openBrief: () => ui.openAgentBrief(member.name, authority),
          target: {
            laneKey,
            agentId: authority.agentId,
            sessionId: authority.sessionId,
            node: authority.node ?? null,
            name: member.name,
            gatewayUrl: authority.gatewayUrl,
          },
          frameKey: frameKey ?? null,
        } : undefined,
        member,
        runtime,
        turnActive,
        gatewayOffline: disconnected,
        attention,
        face: terminalOpen ? "terminal" : "chat",
        setFace,
        onInterrupt,
        onOpenShell,
        shellOpen,
        shellWaiting,
        avatarSeed,
        model,
        card,
        remoteLink: remoteLink ? { mode: remoteLink.mode, ownerName: remoteLink.ownerName } : null,
        onOpenMachines,
        lifecycleActions,
      })
    : null;
  const decl = baseHeader && member && authority && !terminalOpen ? {
    ...baseHeader,
    identity: { ...baseHeader.identity, phoneAgent: {
      key: JSON.stringify([snapshot.sourceEpoch, snapshot.status?.sourceGeneration,
        authority.gatewayUrl, authority.agentId, authority.sessionId, authority.node]),
      subtitle: [memberHarnessLabel(member), phoneAgentStateLabel(state)].filter(Boolean).join(" · "),
      settings: autoApproveScope ?
        <AgentAutoApprove compact key={autoApproveScopeKey} ctx={ui.ctx} scope={autoApproveScope} /> :
        <span className="lens-agent-row">Auto-accept unavailable</span>,
      inbox: () => openLaneInbox(frameKey ?? member.name),
      ...(switcher ? { switcher } : {}),
    } },
  } : baseHeader;
  useEffect(() => {
    if (!confirmOpen) return;
    return registerModalEscapeDismissal(cancelTerminalConfirm);
  }, [cancelTerminalConfirm, confirmOpen]);

  const terminalOpActive = Boolean(activeLifecycleOp && isActiveLifecyclePhase(activeLifecycleOp.phase));
  const terminalRestartOrResumeInFlight =
    terminalOpActive && (activeLifecycleOp?.action === "restart" || activeLifecycleOp?.action === "resume");
  const terminalStopped = Boolean(
    terminalOpen &&
      !terminalRestartOrResumeInFlight &&
      (activeLifecycleOp?.phase === "stopped" ||
        (runtime
          ? isRuntimeStoppedOrOffline(member, runtime)
          : !member || isRuntimeStoppedOrOffline(member, null))),
  );
  const terminalStartingLabel =
    terminalOpen && !terminalStopped && (terminalRestartOrResumeInFlight || isStartingPresence(runtime?.presence ?? member?.presence))
      ? activeLifecycleOp?.action === "restart"
        ? "Restarting…"
        : "Resuming…"
      : null;
  const terminal = terminalOpen && !sessionUnretained ? endpoint : null;
  return {
    decl,
    laneKey,
    intent: liveAuthority && !sessionUnretained ?
      <SheetIntent authority={liveAuthority} epoch={snapshot.sourceEpoch ?? 0} /> : null,
    terminal,
    terminalStopped,
    terminalStartingLabel,
    terminalCanResume: Boolean(lifecycleActions?.canResume),
    onTerminalResume: lifecycleActions?.onResume,
    terminalDoor,
    agentName: member?.name ?? target,
    confirmOpen,
    confirmOpener: confirmOpenerRef.current,
    dontAskAgain,
    setDontAskAgain,
    cancelTerminalConfirm,
    acceptTerminalConfirm,
    killDialogState: agentMenu.agentLifecycle,
    onConfirmKill: agentMenu.commitLifecycle,
    onCancelKill: agentMenu.cancelLifecycle,
    detach: () => setAttached(undefined),
  };
}

function LaneTerminal({
  endpoint,
  onDetach,
  stopped = false,
  startingLabel = null,
  canResume = false,
  onResume,
}: {
  endpoint: ReturnType<typeof agentTerminalEndpoint>;
  onDetach: () => void;
  stopped?: boolean;
  startingLabel?: string | null;
  canResume?: boolean;
  onResume?: () => void;
}) {
  const { title: name, endpointId } = endpoint;
  const [clearEpoch, setClearEpoch] = useState(0);
  const pane = useMemo(
    () =>
      ({
        id: `nexus-lane-terminal:${endpointId}`,
        kind: "terminal",
        slot: "main",
        chrome: "tile",
        title: name,
        active: true,
        terminalBinding: { endpoint },
      }) as unknown as WorkbenchPane,
    [endpoint, endpointId, name],
  );

  // A-062 / B-120: Escape returns to chat ONLY when focus/event originates
  // inside THIS Monitor terminal frame (never stealing Escape from another pane,
  // modal/menu, IME composition, or plain Escape destined for xterm's PTY;
  // Shift+Escape always exits from inside the terminal engine).
  const containerRef = useRef<HTMLDivElement>(null);
  const handleContainerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      const targetEl = event.target instanceof Element ? event.target : null;
      if (targetEl && !containerRef.current?.contains(targetEl)) return;
      if (
        targetEl?.closest(
          '[role="dialog"], [role="alertdialog"], [role="menu"], [data-radix-popper-content-wrapper]',
        )
      ) {
        return;
      }
      // Plain Escape inside xterm's helper textarea belongs to the running PTY
      // (e.g. vim/readline); Shift+Escape explicitly returns to chat.
      if (targetEl?.closest(".xterm-helper-textarea") && !event.shiftKey) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onDetach();
    },
    [onDetach],
  );

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      className="nx-lane-terminal"
      data-testid="nexus-lane-terminal"
      onKeyDown={handleContainerKeyDown}
    >
      <div className="nx-lane-terminal-strip">
        <button
          type="button"
          className="nx-lane-terminal-back"
          data-testid="nexus-lane-terminal-back-chat"
          onClick={onDetach}
          title="Back to chat (Esc)"
        >
          <ArrowLeft aria-hidden="true" />
          <span>Back to chat</span>
        </button>
        <SquareTerminal aria-hidden="true" className="nx-lane-terminal-glyph" />
        <span>{endpoint.writable ? "Attached to" : "Read only"}</span>
        <strong>{name}</strong>
        <span className="nx-lane-terminal-spacer" />
        <button
          type="button"
          className="nx-lane-terminal-detach"
          data-testid="nexus-lane-terminal-clear"
          onClick={() => setClearEpoch((value) => value + 1)}
          title="Clear terminal viewport"
        >
          <Eraser aria-hidden="true" />
          <span>Clear</span>
        </button>
        <button
          type="button"
          className="nx-lane-terminal-detach"
          data-testid="nexus-lane-terminal-detach"
          onClick={onDetach}
          title="Detach: back to chat"
        >
          <Unplug aria-hidden="true" />
          <span>Detach</span>
        </button>
      </div>
      {stopped ? (
        <div className="nx-banner" data-testid="nexus-lane-terminal-stopped" role="status">
          <span>Stopped</span>
          {canResume && onResume ? (
            <Button
              variant="primary"
              data-testid="nexus-lane-terminal-resume"
              onClick={onResume}
            >
              Resume
            </Button>
          ) : null}
        </div>
      ) : startingLabel ? (
        <div className="nx-banner" data-testid="nexus-lane-terminal-starting" role="status">
          <span>{startingLabel}</span>
        </div>
      ) : (
        <Suspense fallback={<div className="nx-banner" role="status">Attaching…</div>}>
          <TerminalPane key={clearEpoch} pane={pane} />
        </Suspense>
      )}
    </div>
  );
}

function SheetIntent({ authority, epoch }: { authority: ExactAgentIdentity; epoch: number }) {
  const slot = usePhoneTitleSlot();
  useAgentSheetIntent(slot?.agent ? authority : null, epoch, () => slot?.agent?.open());
  return null;
}

/**
 * Wrap a conversation surface so it declares its header to the frame and can
 * flip in place between Chat and Terminal. The chat stays mounted (hidden)
 * while the terminal shows, so its draft and scroll survive the flip.
 */
export function makeFramedConversation(
  ui: NexusUi,
  Inner: (props: SurfaceRenderProps) => ReactNode,
) {
  return function NexusFramedConversation(props: SurfaceRenderProps) {
    const params = props.params;
    const mode = params.mode === "session" ? "session" : params.mode === "dm" ? "dm" : "thread";
    const target = typeof params.target === "string" ? params.target : "";
    const lane = useAgentLaneHeader(ui, mode === "session" ? params : {}, props.chatBinding);
    const dmDecl = useMemo<SurfaceHeaderDeclaration | null>(() =>
      mode === "dm" && target ? { identity: { title: target }, link: `@${target}` } : null,
    [mode, target]);
    // a silenced status banner leaves its dot in this frame's header.
    const silencedItem = useSilencedBannerHeaderItem(useSurfaceFrameKey());
    const ownDecl = mode === "session" ? lane.decl : dmDecl;
    // Opened from a card: the way back to where that was.
    const place = useChatPlace(mode === "thread" || params.me ? null : target, typeof params.agentId === "string" ? params.agentId : null);
    const framedDecl = useMemo(
      () => {
        const decl = withWayBack(withSilencedBannerItem(ownDecl, silencedItem), place);
        return decl && { ...decl, phoneEdge: true };
      },
      [ownDecl, place, silencedItem],
    );
    useSurfaceHeader(framedDecl);
    return (
      <LaneTerminalDoorContext.Provider value={mode === "session" ? lane.terminalDoor : null}>
        {mode === "session" && lane.intent}
        {mode === "thread" && target ? <ChannelMembersHeader key={target} ui={ui} target={target} params={params} chatBinding={props.chatBinding} framed extraItem={silencedItem} /> : null}
        <div
          className="nx-lane-face"
          data-face="chat"
          hidden={!!lane.terminal}
        >
          <Inner {...props} />
        </div>
        {lane.terminal ? (
          <LaneTerminal
            endpoint={lane.terminal}
            onDetach={lane.detach}
            stopped={lane.terminalStopped}
            startingLabel={lane.terminalStartingLabel}
            canResume={lane.terminalCanResume}
            onResume={lane.onTerminalResume}
          />
        ) : null}
        {lane.confirmOpen && typeof document !== "undefined"
          ? createPortal(
              <ModalDialog
                title={`Open ${lane.agentName}'s terminal?`}
                onClose={lane.cancelTerminalConfirm}
                returnFocusTo={lane.confirmOpener}
                closeOnOverlayMouseDown
                note={<>This replaces the chat view in place with {lane.agentName}&apos;s live
                  terminal session. Your draft and reading position stay intact, and you can
                  return with Chat, Back to chat, or Esc.</>}
                footer={
                  <>
                    <Button variant="ghost" onClick={lane.cancelTerminalConfirm}>
                      Cancel
                    </Button>
                    <Button variant="primary" onClick={lane.acceptTerminalConfirm}>
                      Open terminal
                    </Button>
                  </>
                }
              >
                <div data-testid="nexus-terminal-confirm-dialog">
                  <label className="nx-terminal-confirm-check">
                    <input
                      type="checkbox"
                      checked={lane.dontAskAgain}
                      onChange={(event) => lane.setDontAskAgain(event.target.checked)}
                    />
                    <span>Don&apos;t ask again</span>
                  </label>
                </div>
              </ModalDialog>,
              document.body,
            )
          : null}
        <AgentLifecycleDialog
          state={lane.killDialogState}
          onConfirm={lane.onConfirmKill}
          onCancel={lane.onCancelKill}
        />
      </LaneTerminalDoorContext.Provider>
    );
  };
}
