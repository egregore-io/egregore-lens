// the phone agent switcher. Opened from the phone chat header; one tap
// moves this chat to another agent. one order for the whole list, the
// most recently talked-to agent first by the Gateway's DM times (so desktop
// chats count), then agents never talked to A–Z; Recent is its first five and
// All agents continues it. Service and system identities are left out.
// Rows reuse the rail's marks: identicon by name, presence, needs-you, unread.
import { NewsRings, Rings } from "@/ui/design/motion/Rings";
import { useEffect, useMemo, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { Check, Search, Settings2 } from "lucide-react";
import { useNexusSnapshot } from "../hooks";
import { GatewayOfflineMark, phoneGatewayOffline } from "./StatusBanner";
import { Identicon } from "../identicon";
import { agentAttentionEndpoint, laneWaitingCount, subscribeLaneAttention } from "../laneAttention";
import { resolveAgentActivity } from "../agentActivity";
import {
  DEFAULT_AGENT_RAIL_FILTER,
  filterAndSortMembers,
  isLivePresence,
  isRemoteMember,
  isSignInRequiredPresence,
  isUnreachablePresence,
  memberShortName,
  remoteNodeOf,
  SIGN_IN_REQUIRED_LABEL,
  type NexusMember,
} from "../model";
import { openRosterAgent } from "../openRosterAgent";
import {
  PHONE_RECENT_SHOWN,
  phoneRecentAgentKey,
  readPhoneRecentAgents,
  recordPhoneRecentAgent,
  subscribePhoneRecentAgents,
} from "../phoneRecentAgents";
import { DEFAULT_REMOTE_RAIL_PREFS, groupRailMembers, remoteRailView } from "../railRemoteGroups";
import { isServiceMember, switcherRanking, useSwitcherRecency } from "../switcherRecency";
import type { RailConversation, RailUnreadMark } from "../railUnread";
import type { NexusUi } from "../runtime";
import { AgentWaitingMark, RemoteMachineMark } from "../shared";
import "./phoneAgentSwitcher.css";

export type SwitcherCurrent = { name: string; agentId?: string | null; sessionId?: string | null; node?: string | null };

const NOOP_SUBSCRIBE = () => () => {};
const ALL_A_Z = { ...DEFAULT_AGENT_RAIL_FILTER, harness: "all", presence: "all", sort: "az" } as const;

function sameAgent(member: NexusMember, current: SwitcherCurrent): boolean {
  if (current.agentId && current.sessionId) {
    return member.agentId === current.agentId && member.sessionId === current.sessionId &&
      (member.node?.trim().toLowerCase() || null) === (current.node?.trim().toLowerCase() || null);
  }
  return member.name === current.name;
}

/** Local A–Z, then each machine A–Z, as the rail lists them (hidden groups
 * included), without service and system identities. */
export function switcherOrder(members: readonly NexusMember[]): NexusMember[] {
  const sorted = filterAndSortMembers(members, ALL_A_Z).filter(member => !isServiceMember(member));
  const { local, groups } = groupRailMembers(sorted, remoteRailView(DEFAULT_REMOTE_RAIL_PREFS, null));
  return [...local, ...groups.flatMap(group => group.members)];
}

/** Recent rows when the Gateway's DM times can't be read: the current agent
 * first, then the chats opened on this phone. */
export function switcherRecent(
  ordered: readonly NexusMember[], current: SwitcherCurrent, recentKeys: readonly string[],
): NexusMember[] {
  const now = ordered.find(member => sameAgent(member, current));
  const byKey = new Map<string, NexusMember>();
  for (const member of ordered) {
    const key = phoneRecentAgentKey(member);
    if (!byKey.has(key)) byKey.set(key, member);
  }
  const recent: NexusMember[] = now ? [now] : [];
  for (const key of recentKeys) {
    const member = byKey.get(key);
    if (member && !recent.includes(member)) recent.push(member);
    if (recent.length >= PHONE_RECENT_SHOWN) break;
  }
  return recent.slice(0, PHONE_RECENT_SHOWN);
}

function useSwitcherRoster(ui: NexusUi) {
  const snapshot = useNexusSnapshot(ui.store);
  const gateway = snapshot.status?.connected === true ? snapshot.status.gatewayUrl?.trim() || null : null;
  const offline = phoneGatewayOffline(snapshot) || Boolean(snapshot.gatewayOffline);
  const base = useMemo(() => switcherOrder(snapshot.members), [snapshot.members]);
  return { snapshot, gateway, offline, base };
}

/** "15 agents" under the sheet title. */
export function SwitcherCount({ ui }: { ui: NexusUi }) {
  const { base } = useSwitcherRoster(ui);
  return <>{base.length === 1 ? "1 agent" : `${base.length} agents`}</>;
}

/** Record this chat in the phone's recent list (the fallback order). */
export function recordSwitcherVisit(ui: NexusUi, current: SwitcherCurrent): void {
  const status = ui.store.getSnapshot().status;
  const gateway = status?.connected === true ? status.gatewayUrl : null;
  recordPhoneRecentAgent(gateway, current);
}

export function PhoneAgentSwitcher({ ui, current, close, settings }: {
  ui: NexusUi;
  current: SwitcherCurrent;
  close(): void;
  settings(): void;
}) {
  const { snapshot, gateway, offline, base } = useSwitcherRoster(ui);
  const [query, setQuery] = useState("");
  const recentKeys = useSyncExternalStore(
    subscribePhoneRecentAgents,
    () => readPhoneRecentAgents(gateway),
    () => readPhoneRecentAgents(gateway),
  );
  const names = useMemo(() => [...new Set(base.map(member => member.name))], [base]);
  const recency = useSwitcherRecency(ui, gateway, offline, names);
  const ranking = useMemo(() => {
    if (recency.times) return switcherRanking(base, recency.times);
    // Fallback: the chats opened on this phone, then the rest A–Z.
    const lead = switcherRecent(base, current, recentKeys);
    return { list: [...lead, ...base.filter(member => !lead.includes(member))], recent: lead.length };
  }, [base, recency.times, current, recentKeys]);
  const ordered = ranking.list;
  // Needs-you counts come from the lanes that report them, as in the rail.
  const waitingKey = useSyncExternalStore(
    subscribeLaneAttention,
    () => offline ? "" : ordered.map(member => laneWaitingCount(agentAttentionEndpoint(gateway, member))).join(","),
    () => "",
  );
  const waiting = waitingKey.split(",").map(Number);
  const unread = ui.unread ?? null;
  useSyncExternalStore(unread ? unread.subscribe : NOOP_SUBSCRIBE, unread ? unread.getVersion : () => 0, () => 0);
  const tracked = ordered
    .filter((member): member is NexusMember & { agentId: string } => Boolean(member.agentId && member.sessionId))
    .map(member => `${member.agentId}:${member.sessionId}`).join(",");
  useEffect(() => {
    if (!unread || !gateway || offline || !tracked) return;
    const conversations = tracked.split(",").map((pair): RailConversation => {
      const [agentId, sessionId] = pair.split(":");
      return { kind: "agent", agentId: agentId!, sessionId: sessionId! };
    });
    return unread.track(gateway, conversations);
  }, [unread, gateway, offline, tracked]);

  const recent = ordered.slice(0, ranking.recent);
  const rest = ordered.slice(ranking.recent);
  const needle = query.trim().toLowerCase();
  const results = needle
    ? [...recent, ...rest].filter(member => member.name.toLowerCase().includes(needle) ||
        (remoteNodeOf(member) ?? "").includes(needle))
    : null;

  const pick = (member: NexusMember) => {
    close();
    if (sameAgent(member, current)) return;
    openRosterAgent(ui, member, {
      gatewayUrl: gateway,
      sourceEpoch: snapshot.sourceEpoch ?? 0,
      offline,
      previewGateway: ui.store.phoneRosterPreviewGateway,
    });
  };
  const row = (member: NexusMember) => {
    const index = ordered.indexOf(member);
    const mark = !offline && unread && gateway && member.agentId && member.sessionId
      ? unread.mark(gateway, { kind: "agent", agentId: member.agentId, sessionId: member.sessionId })
      : null;
    return <SwitcherRow key={`${member.node ?? ""}:${member.agentId ?? member.name}:${member.sessionId}`}
      member={member} current={sameAgent(member, current)} waiting={waiting[index] ?? 0}
      unread={mark} offline={offline} onPick={pick} onSettings={settings} />;
  };

  return (
    <div className="lens-agent-switcher">
      {phoneGatewayOffline(snapshot) && <GatewayOfflineMark phone onRetry={() => void ui.store.refresh()} />}
      <label className="lens-agent-switcher-search">
        <Search aria-hidden="true" />
        <input type="search" value={query} placeholder="Search agents" aria-label="Search agents"
          enterKeyHint="search" autoComplete="off" spellCheck={false}
          onChange={event => setQuery(event.target.value)} />
      </label>
      <div className="lens-agent-switcher-list" data-peek-scroll="" data-recency={recency.state}>
        {results ? <>
          <div className="lens-agent-switcher-section" role="heading" aria-level={3}>
            Results<span>{results.length}</span>
          </div>
          {results.length ? results.map(row) : <p className="lens-agent-switcher-empty">No agents match</p>}
        </> : <>
          {recent.length > 0 && <>
            <div className="lens-agent-switcher-section" role="heading" aria-level={3}>Recent</div>
            {recent.map(row)}
          </>}
          {rest.length > 0 && <>
            <div className="lens-agent-switcher-section" role="heading" aria-level={3}>
              All agents<span>{rest.length}</span>
            </div>
            {rest.map(row)}
          </>}
        </>}
      </div>
    </div>
  );
}

type RowProps = {
  member: NexusMember;
  current: boolean;
  waiting: number;
  unread: RailUnreadMark | null;
  offline: boolean;
  onPick(member: NexusMember): void;
  onSettings(): void;
};

/** The state words under a name, as the rail writes them. */
export function switcherRowLine(member: NexusMember, waiting: number, offline: boolean): string {
  if (offline) return "Offline";
  if (isUnreachablePresence(member.presence)) return "Unreachable";
  const activity = resolveAgentActivity({ member });
  // an agent waiting for sign-in is not offline.
  if (isSignInRequiredPresence(member.presence)) return SIGN_IN_REQUIRED_LABEL;
  if (activity.inactiveVeto) return "Offline";
  const work = member.currentWork?.trim();
  if (work) return work;
  if (waiting > 0 || activity.laneState.id === "waiting") return "Waiting on you";
  return activity.working ? "Working" : "Quiet";
}

function SwitcherRow({ member, current, waiting, unread, offline, onPick, onSettings }: RowProps) {
  const node = remoteNodeOf(member);
  const remote = isRemoteMember(member);
  const activity = resolveAgentActivity({ member, readOnly: offline });
  const dim = offline || isUnreachablePresence(member.presence) || !isLivePresence(member.presence);
  const state = offline ? "offline"
    : isUnreachablePresence(member.presence) ? "unreachable"
    : waiting > 0 ? "needs-you"
    : activity.inactiveVeto ? "offline"
    : activity.working ? "working" : "idle";
  const line = switcherRowLine(member, waiting, offline);
  const presenceOnly = ["Working", "Quiet", "Offline", "Unreachable"].includes(line);
  const activate = () => onPick(member);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    activate();
  };
  return (
    <div className="lens-agent-switcher-row" data-current={current || undefined} data-dim={dim || undefined}
      data-state={state} data-remote={remote || undefined}>
      {/* A div, not a button: a swipe down that starts on a row still closes the sheet. */}
      <div className="lens-agent-switcher-pick" role="button" tabIndex={0}
        aria-label={presenceOnly ? member.name + ", " + line + (unread ? unread.kind === "count" ? `, ${unread.count} unread` : ", Unread messages" : "") : undefined} aria-current={current ? "true" : undefined} onClick={activate} onKeyDown={onKeyDown}>
        <span className="nx-agent-ident-wrap">
          <span className="nx-agent-ident"><Identicon name={member.name} /></span>
          {waiting > 0 ? <span className="nx-agent-waiting-dot" aria-hidden="true" />
            : remote ? <RemoteMachineMark node={node} />
            : !offline ? <span className="nx-av-mark" data-presence={activity.presenceTone} aria-hidden="true"><Rings when={activity.presenceTone} of={member.name} /></span>
            : null}
          {waiting > 0 && remote && <RemoteMachineMark node={node} />}
        </span>
        <span className="lens-agent-switcher-stack">
          <span className="lens-agent-switcher-name">
            {node ? <>{memberShortName(member)}<span className="nx-at-machine">@{node}</span></> : member.name}
          </span>
          {!presenceOnly && <span className="lens-agent-switcher-line">{line}</span>}
        </span>
        <span className="lens-agent-switcher-trail">
          <NewsRings count={!unread ? 0 : unread.kind === "count" ? unread.count : 1}>
          {unread ? unread.kind === "count"
            ? <span className="lens-agent-switcher-pill" aria-label={`${unread.count} unread`}><bdi>{unread.count}</bdi></span>
            : <span className="lens-agent-switcher-dot" aria-label="Unread messages" />
            : null}
          </NewsRings>
          {waiting > 0 && <AgentWaitingMark count={waiting} />}
          {current && <span className="lens-agent-switcher-now"><Check aria-hidden="true" /><span>Now</span></span>}
        </span>
      </div>
      {current && (
        <button type="button" className="lens-agent-switcher-settings" aria-label="Agent settings"
          title="Agent settings" onClick={onSettings}>
          <Settings2 aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
