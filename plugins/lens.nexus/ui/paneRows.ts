import type { PanePickerRow, PanePickerSource, PanePickerTarget } from "@lens/plugin";
import { relativeTimeWords } from "@/ui/design/utils/relativeTime";
import { resolveAgentActivity } from "./agentActivity";
import { agentAttentionEndpoint, laneWaitingCount, subscribeLaneAttention } from "./laneAttention";
import { agentMembers, isSignInRequiredPresence, remoteNodeOf, type NexusMember, type NexusThread } from "./model";
import type { NexusUi } from "./runtime";
import { avatarForMember, type NexusSnapshot } from "./store";

const SHOWN = 3;

const together = (...stops: Array<() => void>) => () => { for (const stop of stops) stop(); };
const allOf = (count: number, what: string) => (count > SHOWN ? `All ${count} ${what}` : `All ${what}`);

/** The channels that are not put away, those with something new first, then the latest. */
export function openChannels(ui: NexusUi, snapshot: NexusSnapshot) {
  const archived = ui.archivedThreadNames();
  const gateway = snapshot.status?.gatewayUrl ?? null;
  return snapshot.threads
    .filter(({ name }) => !archived.has(name))
    .map((thread) => {
      const mark = gateway ? ui.unread.mark(gateway, { kind: "thread", name: thread.name }) : null;
      return { thread, fresh: mark ? (mark.kind === "count" ? mark.count : mark.atLeast || 1) : 0, exact: mark?.kind === "count" };
    })
    .sort((a, b) => Number(b.fresh > 0) - Number(a.fresh > 0) || (b.thread.lastAt ?? 0) - (a.thread.lastAt ?? 0));
}

export function channelState({ thread, fresh, exact }: { thread: NexusThread; fresh: number; exact: boolean }): string | undefined {
  if (fresh) return exact ? `${fresh} new` : "New";
  return thread.lastAt ? relativeTimeWords(thread.lastAt) : undefined;
}

export const membersSaid = ({ members }: NexusThread) => `${members.length} ${members.length === 1 ? "member" : "members"}`;

/** The page "New pane": the channels, and the chat of the chosen one. */
export function createChannelRows(ui: NexusUi): PanePickerSource {
  const all = () => openChannels(ui, ui.store.getSnapshot());
  const rowOf = (channel: ReturnType<typeof all>[number]): PanePickerRow => ({
    id: channel.thread.threadId ?? channel.thread.name,
    label: channel.thread.name,
    note: membersSaid(channel.thread),
    state: channelState(channel),
    open: () => (all().some(({ thread }) => thread.name === channel.thread.name) ? ui.chatOfChannel(channel.thread.name) : null),
  });
  return {
    choosesOne: true,
    read() {
      const channels = all();
      return {
        rows: channels.slice(0, SHOWN).map(rowOf),
        count: channels.reduce((sum, { fresh }) => sum + fresh, 0),
        all: allOf(channels.length, "channels"),
      };
    },
    find: (text) => all().filter(({ thread }) => thread.name.toLowerCase().includes(text)).map(rowOf),
    subscribe: (_place, listener) => together(ui.store.subscribe(listener), ui.unread.subscribe(listener), ui.onArchiveChange(listener)),
  };
}

type Standing = Readonly<{ rank: number; state: string; tone: NonNullable<PanePickerRow["tone"]> }>;

function standingOf(member: NexusMember, snapshot: NexusSnapshot): Standing {
  const offline = Boolean(snapshot.gatewayOffline);
  const asks = !offline && laneWaitingCount(agentAttentionEndpoint(snapshot.status?.gatewayUrl, member)) > 0;
  const { laneState, working } = resolveAgentActivity({ member, attention: asks ? "waiting" : null, readOnly: offline, gatewayOffline: offline });
  if (!offline && isSignInRequiredPresence(member.presence)) return { rank: 0, state: "Needs to sign in", tone: "waiting" };
  if (laneState.id === "waiting") return { rank: 0, state: "Waits for you", tone: "waiting" };
  if (laneState.id === "held") return { rank: 0, state: "Held", tone: "waiting" };
  if (working) return { rank: 1, state: "Working", tone: "working" };
  if (laneState.id === "idle") return { rank: 2, state: "Quiet", tone: "quiet" };
  return { rank: 3, state: "Offline", tone: "quiet" };
}

/** The page "New pane": who waits, then who works, and the chat of the chosen one. */
export function createAgentRows(ui: NexusUi): PanePickerSource {
  const all = () => {
    const snapshot = ui.store.getSnapshot();
    return agentMembers(snapshot.members, snapshot.runtimes)
      .map((member) => ({ member, seed: avatarForMember(member, snapshot.avatars).seed, standing: standingOf(member, snapshot) }))
      .sort((a, b) => a.standing.rank - b.standing.rank || a.member.name.localeCompare(b.member.name));
  };
  const rowOf = ({ member, seed, standing }: ReturnType<typeof all>[number]): PanePickerRow => ({
    id: `${remoteNodeOf(member) ?? ""}/${member.agentId ?? member.name}`,
    label: member.name,
    note: member.currentWork?.trim() || member.role?.trim() || undefined,
    state: standing.state,
    tone: standing.tone,
    face: seed,
    open: () => chatOfMember(ui, member),
  });
  return {
    choosesOne: true,
    read() {
      const agents = all();
      return {
        rows: agents.slice(0, SHOWN).map(rowOf),
        count: agents.filter(({ standing }) => standing.tone === "working").length,
        all: allOf(agents.length, "agents"),
      };
    },
    find: (text) => all()
      .filter(({ member }) => `${member.name} ${member.currentWork ?? ""} ${member.role ?? ""}`.toLowerCase().includes(text))
      .map(rowOf),
    subscribe: (_place, listener) => together(ui.store.subscribe(listener), subscribeLaneAttention(listener)),
  };
}

/** The chat of the agent as it is now: it may have begun a new session since the row was drawn. */
function chatOfMember(ui: NexusUi, drawn: NexusMember): PanePickerTarget | null {
  const { members, status } = ui.store.getSnapshot();
  const same = (member: NexusMember) => remoteNodeOf(member) === remoteNodeOf(drawn) &&
    (drawn.agentId ? member.agentId === drawn.agentId : member.name === drawn.name);
  const matching = members.filter(same);
  const member = matching.find(({ sessionId }) => sessionId === drawn.sessionId) ?? matching[0];
  if (!member) return null;
  const node = remoteNodeOf(member);
  return ui.chatOfAgent(member.name, member.agentId && member.sessionId ? {
    agentId: member.agentId,
    sessionId: member.sessionId,
    ...(status?.gatewayUrl ? { gatewayUrl: status.gatewayUrl } : {}),
    ...(node ? { node } : {}),
  } : undefined);
}
