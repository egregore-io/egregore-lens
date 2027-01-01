import type { PaletteItem, PaletteItemSource, PaletteItemTone } from "@/ports/palette";
import { memberHealthKind } from "./agentHealth";
import {
  agentAttentionEndpoint,
  laneWaitingCount,
  subscribeLaneAttention,
} from "./laneAttention";
import {
  harnessLabel,
  isHumanMember,
  isLivePresence,
  isRemoteMember,
  isUnreachablePresence,
  isWaitingPresence,
  remoteMachineUnreachableLabel,
  remoteNodeOf,
  visibleMembers,
  type NexusMember,
  type NexusThread,
} from "./model";
import type { NexusUi } from "./runtime";
import { HarnessMark } from "./shared";
import { avatarForMember, type NexusSnapshot } from "./store";

const NO_ITEMS: readonly PaletteItem[] = [];
const RECENT_LANES_KEY = "palette.recentLanes";
const MAX_RECENT_LANES = 100;

type RecentMap = Record<string, number>;

function normalizeEpochMs(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  // Gateway timestamps may be seconds or milliseconds; normalize to ms.
  return value < 1_000_000_000_000 ? Math.round(value * 1000) : Math.round(value);
}

function readRecentMap(ui: NexusUi): Map<string, number> {
  const raw = ui.ctx.storage?.get<unknown>(RECENT_LANES_KEY, null);
  const map = new Map<string, number>();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return map;
  for (const [key, value] of Object.entries(raw as RecentMap)) {
    const ms = normalizeEpochMs(typeof value === "number" ? value : null);
    if (key && ms !== null) map.set(key, ms);
  }
  return map;
}

function persistRecentMap(ui: NexusUi, map: Map<string, number>): void {
  if (!ui.ctx.storage || typeof ui.ctx.storage.set !== "function") return;
  const entries = [...map.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_RECENT_LANES);
  const record: RecentMap = {};
  for (const [key, value] of entries) record[key] = value;
  void Promise.resolve(ui.ctx.storage.set(RECENT_LANES_KEY, record)).catch(() => {
    // Non-critical preference cache; never fail navigation on storage error.
  });
}

function recentAgentKey(gateway: string, member: Pick<NexusMember, "agentId" | "name">): string {
  const identity = member.agentId?.trim() || member.name.trim().toLowerCase();
  return `agent:${gateway}:${identity}`;
}

function recentChannelKey(gateway: string, name: string): string {
  return `channel:${gateway}:${name.trim()}`;
}

function currentPaletteSource(store: NexusUi["store"]): {
  gateway: string;
  sourceEpoch: number | undefined;
  offline: boolean;
  snapshot: NexusSnapshot;
} | null {
  const snapshot = store.getSnapshot();
  if (store.replacingPublishedAuthority) return null;
  const gateway = snapshot.status?.gatewayUrl?.trim() || "";
  if (!gateway) return null;
  const connected = snapshot.status?.connected === true;
  const offline = Boolean(snapshot.gatewayOffline);
  if (!connected && !offline) return null;
  if (
    (snapshot.sourceEpoch !== undefined || snapshot.rosterEpoch !== undefined) &&
    snapshot.rosterEpoch !== (snapshot.sourceEpoch ?? 0)
  ) {
    return null;
  }
  return {
    gateway,
    sourceEpoch: snapshot.sourceEpoch,
    offline,
    snapshot,
  };
}

function memberState(
  member: NexusMember,
  waitingCount: number,
  offline: boolean,
): { label: string; tone: PaletteItemTone } {
  if (!offline && waitingCount > 0) {
    return { label: "waiting", tone: "warning" };
  }
  const health = memberHealthKind(member);
  if (health === "setup") return { label: "setup", tone: "warning" };
  if (health === "unreachable") return { label: "unreachable", tone: "danger" };
  if (isRemoteMember(member) && isUnreachablePresence(member.presence)) {
    return { label: remoteMachineUnreachableLabel(remoteNodeOf(member)), tone: "neutral" };
  }
  const presence = member.presence?.trim().toLowerCase() ?? "";
  if (presence === "busy") return { label: "working", tone: "positive" };
  if (isLivePresence(presence)) return { label: "quiet", tone: "positive" };
  if (isWaitingPresence(presence)) return { label: "waiting", tone: "warning" };
  if (presence === "offline") return { label: "offline", tone: "neutral" };
  return { label: presence || "unknown", tone: "neutral" };
}

function memberHarness(member: NexusMember): PaletteItem["harness"] {
  const raw = member.agent?.trim() ?? "";
  if (!raw && !isHumanMember(member)) return undefined;
  if (isHumanMember(member)) {
    return { label: "Human", mark: <HarnessMark kind="human" /> };
  }
  return {
    label: harnessLabel(raw),
    ...(raw === "agy" ? {} : { mark: <HarnessMark kind={raw} /> }),
  };
}

function memberKey(gateway: string, member: NexusMember): string {
  if (isHumanMember(member)) {
    return `human:${gateway}:${member.sessionId.trim() || member.name}`;
  }
  const durable = member.agentId?.trim() || member.sessionId.trim() || member.name;
  return `agent:${gateway}:${durable}`;
}

function channelKey(gateway: string, thread: NexusThread): string {
  return `channel:${gateway}:${thread.name}`;
}

function samePaletteItems(
  a: readonly PaletteItem[],
  b: readonly PaletteItem[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.id !== right.id ||
      left.kind !== right.kind ||
      left.label !== right.label ||
      left.hint !== right.hint ||
      left.avatarSeed !== right.avatarSeed ||
      left.leadingGlyph !== right.leadingGlyph ||
      left.harness?.label !== right.harness?.label ||
      left.state?.label !== right.state?.label ||
      left.state?.tone !== right.state?.tone ||
      left.recentAt !== right.recentAt
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Window-lifetime projection of Nexus commands, people and channels into the
 * workbench Command Palette (Ctrl/Cmd+K).
 */
export function createPaletteItemSource(ui: NexusUi): PaletteItemSource & {
  dispose(): void;
} {
  const { store } = ui;
  const listeners = new Set<() => void>();
  const recent = readRecentMap(ui);
  let lastConversationRevisions: Readonly<Record<string, number>> =
    store.getSnapshot().conversationRevisions;
  let snapshot: readonly PaletteItem[] = NO_ITEMS;
  let active = true;
  let dirty = true;
  let request = 0;
  // Adding the first account must work before the roster has loaded.
  const commands: readonly PaletteItem[] = [{
    id: "add-account",
    kind: "command",
    label: "Add account",
    hint: "Nexus",
    keywords: ["Nexus", "accounts", "sign in", "login"],
    run() {
      if (!active) return;
      ui.ctx.nav.openSurface("nexus", {
        view: "manager",
        section: "accounts",
        addAccountRequest: String(++request),
      }, { title: "Nexus" });
    },
  }];

  function emit(): void {
    for (const listener of listeners) listener();
  }

  function scheduleRebuild(): void {
    if (!active) return;
    if (listeners.size === 0) {
      dirty = true;
      return;
    }
    dirty = false;
    rebuild();
  }

  function noteRecent(key: string, at: number, persist: boolean): boolean {
    const prev = recent.get(key) ?? 0;
    if (at <= prev) return false;
    recent.set(key, at);
    if (recent.size > MAX_RECENT_LANES) {
      const sorted = [...recent.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_RECENT_LANES);
      recent.clear();
      for (const [k, v] of sorted) recent.set(k, v);
    }
    if (persist) persistRecentMap(ui, recent);
    return true;
  }

  function syncConversationRevisions(live: ReturnType<typeof currentPaletteSource>): void {
    const current = store.getSnapshot().conversationRevisions;
    if (current === lastConversationRevisions) return;
    const prev = lastConversationRevisions;
    lastConversationRevisions = current;
    if (!live) return;
    const now = Date.now();
    for (const [key, rev] of Object.entries(current)) {
      if ((prev[key] ?? 0) >= rev) continue;
      if (key.startsWith("thread:")) {
        const name = key.slice("thread:".length).trim();
        if (name) noteRecent(recentChannelKey(live.gateway, name), now, false);
      } else if (key.startsWith("dm:")) {
        const name = key.slice("dm:".length).trim();
        if (name) {
          const matched = visibleMembers(live.snapshot.members).find(
            (m) => m.name.toLowerCase() === name.toLowerCase(),
          );
          if (matched) {
            noteRecent(recentAgentKey(live.gateway, matched), now, false);
          }
        }
      }
    }
  }

  function recordActiveLane(): void {
    if (!active) return;
    const lane = ui.activeLane();
    const live = currentPaletteSource(store);
    if (!lane || !live) return;
    const now = Date.now();
    let changed = false;
    if (lane.mode === "thread") {
      changed = noteRecent(recentChannelKey(live.gateway, lane.target), now, false);
    } else if (lane.mode === "session" || lane.mode === "dm") {
      changed = noteRecent(
        recentAgentKey(live.gateway, { agentId: lane.agentId, name: lane.target }),
        now,
        false,
      );
      // Also record under name when agentId was present so pre-agentId lookups match.
      if (lane.agentId) {
        if (noteRecent(recentAgentKey(live.gateway, { name: lane.target }), now, false)) {
          changed = true;
        }
      }
    }
    if (changed) {
      persistRecentMap(ui, recent);
      scheduleRebuild();
    }
  }

  function rebuild(): void {
    if (!active) return;
    dirty = false;
    const live = currentPaletteSource(store);
    syncConversationRevisions(live);
    if (!live) {
      if (snapshot !== commands) {
        snapshot = commands;
        emit();
      }
      return;
    }

    const { gateway, sourceEpoch, offline, snapshot: nexusSnapshot } = live;
    const archived = ui.archivedThreadNames();
    const items: PaletteItem[] = [];

    if (nexusSnapshot.errors.members === undefined) {
      for (const member of visibleMembers(nexusSnapshot.members)) {
        const waiting = offline
          ? 0
          : laneWaitingCount(agentAttentionEndpoint(gateway, member));
        const harness = memberHarness(member);
        const state = memberState(member, waiting, offline);
        const avatarSeed = avatarForMember(member, nexusSnapshot.avatars).seed;
        const recentById = recent.get(recentAgentKey(gateway, member)) ?? 0;
        const recentByName = member.agentId
          ? recent.get(recentAgentKey(gateway, { name: member.name })) ?? 0
          : 0;
        const recentAt = Math.max(recentById, recentByName) || null;
        const capturedIsHuman = isHumanMember(member);
        const capturedMemberId = member.agentId?.trim() || null;
        const capturedSessionId = member.sessionId;
        const capturedName = member.name;
        const capturedNode = remoteNodeOf(member);

        const keywords = [
          member.agent,
          harness?.label ?? "",
          state.label,
          member.role ?? "",
          member.project ?? "",
          "nexus",
        ].filter(Boolean);

        items.push({
          id: memberKey(gateway, member),
          kind: "person",
          label: member.name,
          exactNames: [member.name],
          keywords,
          avatarSeed,
          harness,
          state,
          recentAt,
          run: () => {
            if (!active) return;
            const currentLive = currentPaletteSource(store);
            if (
              !currentLive ||
              currentLive.gateway !== gateway ||
              currentLive.sourceEpoch !== sourceEpoch
            ) {
              return;
            }
            const currentMembers = visibleMembers(currentLive.snapshot.members);
            if (capturedIsHuman) {
              const currentHuman =
                currentMembers.find(
                  (entry) =>
                    isHumanMember(entry) &&
                    entry.sessionId === capturedSessionId &&
                    entry.name === capturedName,
                ) ??
                currentMembers.find(
                  (entry) =>
                    isHumanMember(entry) && entry.name === capturedName,
                );
              if (!currentHuman) return;
              ui.openConversation("dm", currentHuman.name);
              return;
            }
            // Durable agent IDs must match that exact agent AND locality/node;
            // never fall back across local vs peer or another same-name member.
            const currentAgent = capturedMemberId
              ? currentMembers.find(
                  (entry) =>
                    !isHumanMember(entry) &&
                    entry.agentId?.trim() === capturedMemberId &&
                    remoteNodeOf(entry) === capturedNode,
                )
              : currentMembers.find(
                  (entry) =>
                    !isHumanMember(entry) &&
                    !entry.agentId?.trim() &&
                    entry.sessionId === capturedSessionId &&
                    entry.name === capturedName &&
                    remoteNodeOf(entry) === capturedNode,
                );
            if (!currentAgent) return;
            const exact =
              currentAgent.agentId && currentAgent.sessionId
                ? {
                    agentId: currentAgent.agentId,
                    sessionId: currentAgent.sessionId,
                    ...(capturedNode ? { node: capturedNode } : {}),
                  }
                : undefined;
            ui.openAgentSession(currentAgent.name, exact);
          },
        });
      }
    }

    if (nexusSnapshot.errors.threads === undefined) {
      for (const thread of nexusSnapshot.threads) {
        if (archived.has(thread.name)) continue;
        const threadRecent = Math.max(
          recent.get(recentChannelKey(gateway, thread.name)) ?? 0,
          normalizeEpochMs(thread.lastAt) ?? 0,
        );
        const capturedName = thread.name;

        items.push({
          id: channelKey(gateway, thread),
          kind: "channel",
          label: `#${thread.name}`,
          exactNames: [thread.name, `#${thread.name}`],
          keywords: ["nexus", "#nexus", "channel"],
          hint: "Nexus",
          leadingGlyph: "hash",
          recentAt: threadRecent || null,
          run: () => {
            if (!active) return;
            const currentLive = currentPaletteSource(store);
            if (
              !currentLive ||
              currentLive.gateway !== gateway ||
              currentLive.sourceEpoch !== sourceEpoch
            ) {
              return;
            }
            if (ui.archivedThreadNames().has(capturedName)) return;
            const current = currentLive.snapshot.threads.find(
              (entry) => entry.name === capturedName,
            );
            if (!current) return;
            ui.openConversation("thread", current.name);
          },
        });
      }
    }

    const next = items.length ? [...items, ...commands] : commands;
    if (samePaletteItems(snapshot, next)) return;
    snapshot = next;
    emit();
  }

  const offStore = store.subscribe(scheduleRebuild);
  const offAttention = subscribeLaneAttention(scheduleRebuild);
  const offArchive = ui.onArchiveChange(scheduleRebuild);
  const offLane = ui.onLaneChange(recordActiveLane);

  return {
    getSnapshot: () => {
      if (active && dirty) rebuild();
      return snapshot;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (active && dirty) rebuild();
      return () => {
        listeners.delete(listener);
      };
    },
    refresh() {
      if (!active || store.replacingPublishedAuthority) return;
      return store.refresh();
    },
    dispose() {
      active = false;
      dirty = false;
      offStore();
      offAttention();
      offArchive();
      offLane();
      snapshot = NO_ITEMS;
      emit();
      listeners.clear();
    },
  };
}
