// The Nexus conversation's INDIVIDUAL header (docs/contracts/surface-frame.md;
// surface header v2, screens 2, 6 and 7). The frame draws identity, items and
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
// just a facet of the terminal, like if I did nexus attach trisha inside a
// terminal" (Earl 2026-11-25).
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Check, Copy, Gauge, MessageSquare, Square, SquareTerminal, Unplug } from "lucide-react";
import { Identicon } from "@/ui/design/primitives";
import { PresentationMarkView } from "@/ui/workbench/chrome/header/PresentationMark";
import {
  useSurfaceFrameKey,
  useSurfaceHeader,
  type SurfaceHeaderDeclaration,
  type SurfaceHeaderItem,
  type SurfaceHeaderTone,
} from "@/ui/workbench/frame/surfaceHeader";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import {
  harnessKind,
  harnessLabel,
  isLivePresence,
  isRemoteMember,
  isUnreachablePresence,
  isWaitingPresence,
  remoteNodeOf,
  runtimeCapabilities,
  type NexusMember,
  type NexusRuntime,
} from "./model";
import { NodeBadge } from "./shared";
import {
  usePeerLinkLookup,
  type PeerActiveSessionPresence,
  type PeerLinkMode,
} from "./linksApi";
import { memberPresenceMark, rosterFromCapturedSource } from "./conversationHeader";
import { agentModel, selectRuntime } from "./agentBrief";
import { useNexusSnapshot } from "./hooks";
import { useRuntimeSnapshot } from "./useRuntimeSnapshot";
import { avatarForMember } from "./store";
import { useLaneAttention, type LaneAttention } from "./laneAttention";
import { agentTerminalEndpoint } from "./terminalEndpoint";
import { classifySideChatBinding, exactAgentParamsAgree, NEXUS_CONVERSATION_RESOLVER_ID, type ExactAgentIdentity } from "./exactAgentSideChat";
import { NO_COMPACTION_SIGNAL_HARNESSES } from "./harnesses";
import type { NexusUi } from "./runtime";
import { ChannelMembersHeader } from "./components/ChannelMembersHeader";
import type { SurfaceRenderProps } from "./plugin-api";
import { InboxHeaderSlot } from "./inboxHeaderSlot";

export type LaneFace = "chat" | "terminal";

// Loaded on the first flip: the terminal engine (wasm) is not paid for by
// lanes that never show their terminal.
const TerminalPane = lazy(() =>
  import("@/ui/terminal/TerminalPane").then((module) => ({ default: module.TerminalPane })),
);

export type LaneState = Readonly<{
  id: "working" | "idle" | "waiting" | "held" | "offline" | "unreachable" | "unknown";
  label: string;
  tone: SurfaceHeaderTone;
}>;

/** Presence words the Gateway may use for "the agent is asking you". */

/** Colour and shape first; the word drops when the row is narrow. Unknown never reads as offline. */
export function laneState(member: NexusMember | null, turnActive: boolean, attention: LaneAttention | null = null): LaneState {
  const presence = member?.presence ?? null;
  if (isUnreachablePresence(presence)) return { id: "unreachable", label: "unreachable", tone: "warning" };
  if (presence === "offline") return { id: "offline", label: "offline", tone: "neutral" };
  if (attention === "waiting" || isWaitingPresence(presence)) return { id: "waiting", label: "waiting on you", tone: "warning" };
  if (attention === "held" || presence === "held") return { id: "held", label: "held", tone: "warning" };
  if (turnActive || presence === "busy") return { id: "working", label: "working", tone: "positive" };
  if (isLivePresence(presence)) return { id: "idle", label: "idle", tone: "neutral" };
  return { id: "unknown", label: "status unknown", tone: "neutral" };
}

export { NO_COMPACTION_SIGNAL_HARNESSES };

function memberHarnessLabel(member: NexusMember | null): string | null {
  const harness = member?.agent?.trim();
  return harness && harness !== "human" ? harnessLabel(harness) : null;
}

function minutesSince(since: number | null, now: number): string | undefined {
  if (since === null) return undefined;
  const minutes = Math.floor(Math.max(0, now - since) / 60_000);
  return minutes < 1 ? "<1m" : `${minutes}m`;
}

function StateDot() {
  return <span className="nx-lane-state-dot" aria-hidden="true" />;
}

/** The lane's header declaration (pure: tested without a store). */
export function buildLaneHeader({
  member,
  runtime,
  turnActive,
  attention,
  workingSince,
  now,
  face,
  setFace,
  onInterrupt,
  avatarSeed,
  card,
  gatewayOffline = false,
  inboxSlotKey,
  remoteLink,
  sessionPresence,
  onOpenMachines,
}: {
  member: NexusMember | null;
  runtime: NexusRuntime | null;
  turnActive: boolean;
  attention?: LaneAttention | null;
  workingSince: number | null;
  now: number;
  face: LaneFace;
  setFace: (face: LaneFace) => void;
  onInterrupt: () => void;
  gatewayOffline?: boolean;
  avatarSeed: string;
  /** Shown in the details card; accepted here so callers pass one record. */
  model?: string | null;
  card?: ReactNode;
  /** Keys the header's inbox seat to this tile (two tiles of one agent differ). */
  inboxSlotKey?: string;
  /** Optional peer-link metadata for a remote agent session (Talk only · Dana / My machine). */
  remoteLink?: { mode: PeerLinkMode; ownerName?: string | null } | null;
  /** Active remote peer viewers watching this local agent session ("Dana is here"). */
  sessionPresence?: readonly PeerActiveSessionPresence[] | null;
  onOpenMachines?: (node?: string) => void;
}): SurfaceHeaderDeclaration & { items: SurfaceHeaderItem[] } {
  const name = member?.name ?? avatarSeed;
  const state: LaneState = gatewayOffline ? {id:"unknown", label:"Gateway offline", tone:"neutral"} : laneState(member, turnActive, attention);
  const harness = memberHarnessLabel(member);
  const remoteNode = remoteNodeOf(member);
  const headed = !isRemoteMember(member) && runtime ? runtimeCapabilities(runtime).includes("attach") : false;
  const offline = state.id === "offline" || runtime?.presence === "offline";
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
  // v23 A-001: at rest the header is the agent's avatar and name. The harness
  // and the compaction warning stay one step away in ⋯; the state is a quiet
  // dot after the name (its label and working minutes in the tooltip).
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
    icon: state.id === "held" ? <SquareTerminal aria-hidden="true" /> : <StateDot />,
    ...(state.id === "working" ? { state: minutesSince(workingSince, now) } : {}),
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
      fold: 3,
      onSelect: onInterrupt,
    });
  }
  // v23 A-002: the inbox sits in the header, in one group with the terminal
  // switch (LaneInbox portals its button into this slot).
  items.push({
    id: "inbox",
    label: "Inbox",
    kind: "tool",
    content: <InboxHeaderSlot owner={inboxSlotKey ?? name} />,
  });
  if (headed) {
    const reason = offline ? `${name} is offline: no terminal session to show` : null;
    items.push({
      id: "face",
      label: "Chat | Terminal",
      kind: "tool",
      options: [
        { id: "chat", label: "Chat", icon: <MessageSquare aria-hidden="true" />, selected: face === "chat", onSelect: () => setFace("chat") },
        {
          id: "terminal",
          label: `Terminal: ${name}'s own session`,
          icon: <SquareTerminal aria-hidden="true" />,
          selected: face === "terminal",
          onSelect: () => setFace("terminal"),
          disabled: reason,
        },
      ],
    });
  }
  return {
    identity: {
      mark: <Identicon seed={avatarSeed} className="nx-lane-avatar" />,
      title: name,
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
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      </button>
    </div>
  );
}

/** Details only (Earl 2026-11-25: "lets remove attach, this should just be details"). */
export function LaneDetailsCard({
  name,
  avatarSeed,
  harness,
  headed,
  state,
  model,
  folder,
  session,
}: {
  name: string;
  avatarSeed: string;
  harness: string | null;
  headed: boolean;
  state: string;
  model: string | null;
  folder: string | null;
  session: string | null;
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
      <CopyRow label="model" value={model ?? "not reported"} />
      <CopyRow label="folder" value={folder ?? "not reported"} />
      <CopyRow label="session" value={session ?? "not reported"} />
    </div>
  );
}

function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [running]);
  return now;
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
  const snapshot = useNexusSnapshot(ui.store);
  useSyncExternalStore(
    ui.onUnretainedSessionChange ?? NO_UNRETAINED_SUB,
    ui.unretainedSessionVersionSnapshot ?? NO_UNRETAINED_VERSION,
    ui.unretainedSessionVersionSnapshot ?? NO_UNRETAINED_VERSION,
  );
  const target = stringParam(params, "target");
  const agentId = stringParam(params, "agentId");
  const sessionId = stringParam(params, "sessionId");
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
  const liveMember = target && connectedGateway && complete && agrees &&
    (params.me === undefined || params.me === "") && rosterFromCapturedSource(snapshot, connectedGateway)
    ? ui.memberForAgent(
        target,
        hasSelectors
          ? {
              gatewayUrl: connectedGateway,
              agentId,
              sessionId,
              ...(nodeParam ? { node: nodeParam } : {}),
            }
          : undefined,
      )
    : null;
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
  const runtimeSnapshot = useRuntimeSnapshot(
    ui.ctx,
    liveAuthority && !sessionUnretained && !isRemoteLane
      ? { gatewayUrl: liveAuthority.gatewayUrl, agentId: liveAuthority.agentId, runtimeId: liveAuthority.sessionId }
      : undefined,
  );
  // Older hosts have no runtime stream. Accept REST evidence only for the
  // exact owner of this read, including when the pane is retargeted in place.
  const [restRead, setRestRead] = useState<{ owner: ExactAgentIdentity; runtime: NexusRuntime | null }>();
  const hasWatch = runtimeSnapshot !== undefined;
  useEffect(() => {
    if (hasWatch || !liveAuthority || sessionUnretained || isRemoteLane) return;
    let cancelled = false;
    void ui.ctx.backend.invoke<{ runtimes: NexusRuntime[] }>("agent_runtimes", {
      agentId: liveAuthority.agentId, expectedGatewayUrl: liveAuthority.gatewayUrl,
    }).then(result => {
      if (cancelled) return;
      const rows = result.runtimes.filter(row => row.agentId === liveAuthority.agentId && row.runtimeId === liveAuthority.sessionId);
      setRestRead({ owner: liveAuthority, runtime: selectRuntime(rows) });
    }).catch(() => { if (!cancelled) setRestRead(undefined); });
    return () => { cancelled = true; };
  }, [liveAuthority, hasWatch, isRemoteLane, sessionUnretained, ui]);
  const liveRuntime = runtimeSnapshot
    ? runtimeSnapshot.phase === "ready" ? runtimeSnapshot.runtime ?? null : null
    : restRead && restRead.owner === liveAuthority ? restRead.runtime : null;
  // Only a last-proved exact lane supplies terminal presentation. Its daemon
  // connection is independent of Gateway status (including C6 stale-PID loss).
  // Every new attach still revalidates the local agent/session at the daemon.
  const disconnected = snapshot.status?.connected !== true;
  const retained = useRef<{ member: NexusMember; identity: ExactAgentIdentity; runtime: NexusRuntime; viewer: string | null | undefined; target: string } | null>(null);
  const proved = retained.current?.identity;
  if (liveAuthority && proved && (liveAuthority.gatewayUrl !== proved.gatewayUrl ||
      liveAuthority.agentId !== proved.agentId || liveAuthority.sessionId !== proved.sessionId)) {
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
    ? agentId === cached.identity.agentId && sessionId === cached.identity.sessionId &&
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
    authority?.agentId, authority?.sessionId,
    params.mode, params.me, snapshot.status?.offlineGatewayUrl ?? snapshot.status?.gatewayUrl ?? authority?.gatewayUrl,
    ui.store.cacheAuthority ?? (disconnected ? retained.current?.viewer : undefined),
  ]);
  const selectionScope = useRef({key:attachmentScope, owner:{}});
  if (selectionScope.current.key !== attachmentScope) selectionScope.current = {key:attachmentScope,owner:{}};
  const selectionOwner = selectionScope.current.owner;
  const terminalOpen = attached?.owner === selectionOwner && !!authority && attached.identity.gatewayUrl === authority.gatewayUrl &&
    attached.identity.agentId === authority.agentId && attached.identity.sessionId === authority.sessionId && !!runtime && runtime.presence !== "offline" &&
    member?.presence !== "offline" && runtimeCapabilities(runtime).includes("attach");
  const setFace = (next: LaneFace) => setAttached(next === "terminal" && authority ? {identity:authority,owner:selectionOwner} : undefined);
  const turnActive = useSyncExternalStore(
    ui.sessionStream.subscribe,
    () => (laneKey ? ui.sessionStream.getSnapshot(laneKey).turnActive : false),
    () => false,
  );
  const endpoint = useMemo(() => member && authority ? agentTerminalEndpoint(member.name, authority) : null, [member?.name, authority?.gatewayUrl, authority?.agentId, authority?.sessionId]);
  const attention = useLaneAttention(endpoint?.endpointId);
  const state: LaneState = disconnected ? {id:"unknown",label:"Gateway offline",tone:"neutral"} : laneState(member, turnActive, attention);
  const working = state.id === "working";
  const since = useRef<number | null>(null);
  if (working && since.current === null) since.current = Date.now();
  if (!working) since.current = null;
  const now = useNow(working);
  const model = agentModel(ui, member, runtime);
  const avatarSeed = member ? avatarForMember(member, snapshot.avatars).seed : target;
  const headed = runtime ? runtimeCapabilities(runtime).includes("attach") : false;

  const onInterrupt = useCallback(() => {
    if (!authority) return;
    void ui.interruptSession(target, undefined, authority).catch((error) => ui.ctx.fail("nexus.interrupt", error));
  }, [authority, target, ui]);
  const card = member ? (
    <LaneDetailsCard
      name={member.name}
      avatarSeed={avatarSeed}
      harness={memberHarnessLabel(member)}
      headed={headed}
      state={state.id === "working" ? `working ${minutesSince(since.current, now) ?? ""}`.trim() : state.label}
      model={model}
      folder={runtime?.cwd ?? null}
      session={member.sessionId || null}
    />
  ) : undefined;
  const frameKey = useSurfaceFrameKey();
  const remoteNode = remoteNodeOf(member) ?? authority?.node ?? null;
  const peerLookupScopeKey = [
    snapshot.sourceEpoch ?? 0,
    snapshot.status?.sourceGeneration?.trim() ?? "",
    ui.store.cacheAuthority ?? "",
  ].join("\0");
  const remoteLink = usePeerLinkLookup(
    ui.ctx.backend,
    !disconnected ? authority?.gatewayUrl ?? snapshot.status?.gatewayUrl ?? null : null,
    remoteNode,
    peerLookupScopeKey,
  );
  const onOpenMachines = useCallback(
    (node?: string) => {
      ui.ctx.nav.openSurface("nexus", {
        view: "links",
        ...(node ? { node } : {}),
      });
    },
    [ui.ctx.nav],
  );
  const decl = member && authority && !sessionUnretained
    ? buildLaneHeader({
        inboxSlotKey: frameKey ?? undefined,
        member,
        runtime,
        turnActive,
        gatewayOffline: disconnected,
        attention,
        workingSince: since.current,
        now,
        face: terminalOpen ? "terminal" : "chat",
        setFace,
        onInterrupt,
        avatarSeed,
        model,
        card,
        remoteLink: remoteLink ? { mode: remoteLink.mode, ownerName: remoteLink.ownerName } : null,
        onOpenMachines,
      })
    : null;
  const terminal = terminalOpen && !sessionUnretained ? endpoint : null;
  return { decl, terminal, detach: () => setAttached(undefined) };
}

function LaneTerminal({ endpoint, onDetach }: {
  endpoint: ReturnType<typeof agentTerminalEndpoint>; onDetach: () => void;
}) {
  const { title: name, endpointId } = endpoint;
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
  return (
    <div className="nx-lane-terminal" data-testid="nexus-lane-terminal">
      <div className="nx-lane-terminal-strip">
        <SquareTerminal aria-hidden="true" className="nx-lane-terminal-glyph" />
        <span>attached to</span>
        <strong>{name}</strong>
        <span className="nx-lane-terminal-spacer" />
        <button type="button" className="nx-lane-terminal-detach" onClick={onDetach} title="Detach: back to chat">
          <Unplug aria-hidden="true" />
          <span>detach</span>
        </button>
      </div>
      <Suspense fallback={<div className="nx-banner" role="status">Attaching…</div>}>
        <TerminalPane pane={pane} />
      </Suspense>
    </div>
  );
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
    useSurfaceHeader(mode === "session" ? lane.decl : dmDecl);
    return (
      <>
        {mode === "thread" && target ? <ChannelMembersHeader key={target} ui={ui} target={target} params={params} chatBinding={props.chatBinding} framed /> : null}
        <div className="nx-lane-face" data-face="chat" hidden={!!lane.terminal}>
          <Inner {...props} />
        </div>
        {lane.terminal ? (
          <LaneTerminal endpoint={lane.terminal} onDetach={lane.detach} />
        ) : null}
      </>
    );
  };
}
