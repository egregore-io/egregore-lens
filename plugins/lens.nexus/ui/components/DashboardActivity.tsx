// dashboard pieces: the hero, the unread inbox list, recent conversations
// and the featured "Needs your input" question.
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { Hash, Inbox, MessageCircleQuestion, Plus } from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import { remoteNodeOf, visibleMembers } from "../model";
import type { RailConversation, RailUnreadMark } from "../railUnread";
import type { NexusUi } from "../runtime";
import {
  isRosterCurrentForAuthority,
  isThreadsCurrentForAuthority,
  type NexusSnapshot,
} from "../store";
import { createPeerLinksApi, formatRelativeSeen } from "../linksApi";
import type { LaneHookRequest } from "../hookRequestTypes";
import { NexusNetwork } from "./NexusNetwork";
import { Avatar } from "./NexusDirectory";
import { ListRow, Panel, StatePanel, StatusPill } from "./kit";

const noop = () => () => {};
const zero = () => 0;
const NO_PENDING: readonly LaneHookRequest[] = [];

type UnreadRow = {
  key: string;
  label: string;
  lane: RailConversation;
  open: () => void;
  mark: RailUnreadMark;
  thread?: string;
  agent?: string;
};

/** Every conversation with unread messages on the connected Gateway. */
export function useUnreadConversations(ui: NexusUi, snapshot: NexusSnapshot) {
  const gateway =
    snapshot.status?.connected && !snapshot.gatewayOffline
      ? snapshot.status.gatewayUrl
      : null;
  const tracker = ui.unread;
  useSyncExternalStore(
    tracker?.subscribe ?? noop,
    tracker?.getVersion ?? zero,
    zero,
  );
  const archived = ui.archivedThreadNames?.();
  const rows: Omit<UnreadRow, "mark">[] = [];
  if (isThreadsCurrentForAuthority(snapshot))
    for (const t of snapshot.threads) {
      if (archived?.has(t.name)) continue;
      rows.push({
        key: "t:" + t.name,
        label: t.name,
        thread: t.name,
        lane: { kind: "thread", name: t.name },
        open: () => ui.openConversation("thread", t.name),
      });
    }
  if (isRosterCurrentForAuthority(snapshot))
    for (const m of visibleMembers(snapshot.members)) {
      if (!m.agentId || !m.sessionId) continue;
      const authority = { agentId: m.agentId, sessionId: m.sessionId };
      rows.push({
        key: "a:" + m.agentId + ":" + m.sessionId,
        label: m.name,
        agent: m.name,
        lane: { kind: "agent", ...authority },
        open: () => ui.openAgentSession(m.name, authority),
      });
    }
  // Keep subscriptions stable through activity updates and unrelated renders.
  const lanes = JSON.stringify(rows.map((r) => r.lane));
  useEffect(() => {
    if (gateway && tracker && lanes !== "[]")
      return tracker.track(gateway, JSON.parse(lanes));
  }, [gateway, tracker, lanes]);
  const unread: UnreadRow[] =
    gateway && tracker
      ? rows.flatMap((r) => {
          const mark = tracker.mark(gateway, r.lane);
          return mark ? [{ ...r, mark }] : [];
        })
      : [];
  return { gateway, unread };
}

/** This machine's node name, read once per Gateway (links_list). */
export function useLocalNode(ui: NexusUi, gateway: string | null) {
  const [node, setNode] = useState<{ gateway: string; name: string | null } | null>(null);
  useEffect(() => {
    if (!gateway) return;
    let active = true;
    void createPeerLinksApi(ui.ctx.backend, gateway)
      .listLinks()
      .then((r) => active && setNode({ gateway, name: r.node?.trim() || null }))
      .catch(() => active && setNode({ gateway, name: null }));
    return () => {
      active = false;
    };
  }, [ui, gateway]);
  return node && node.gateway === gateway ? node.name : null;
}

export function unreadLabel(mark: RailUnreadMark) {
  return mark.kind === "count" ? String(mark.count) : "New";
}

export function DashboardActivity({
  ui,
  snapshot,
  onGateway,
}: {
  ui: NexusUi;
  snapshot: NexusSnapshot;
  onGateway: () => void;
}) {
  const [inbox, setInbox] = useState(false);
  const panel = useId();
  const { gateway, unread } = useUnreadConversations(ui, snapshot);
  const connected = Boolean(
    snapshot.status?.connected && !snapshot.gatewayOffline,
  );
  const localNode = useLocalNode(ui, gateway ?? null);
  const machine =
    localNode ||
    gateway?.replace(/^https?:\/\//i, "").replace(/\/+$/, "") ||
    "local";
  const count = unread.length;
  return (
    <>
      <header className="nx-signal">
        <NexusNetwork />
        <button
          type="button"
          className="nx-connection"
          data-live={connected}
          data-testid="gateway-settings"
          title="Configure Gateway connection"
          onClick={onGateway}
        >
          {connected ? "Connected" : snapshot.loading ? "Connecting" : "Offline"} ·{" "}
          {machine}
        </button>
        <h1>Nexus</h1>
        <p>
          {count
            ? count === 1
              ? "One conversation is waiting for your reply."
              : count + " conversations are waiting for your reply."
            : "Your agents, channels and scheduled jobs."}
        </p>
        <div className="nx-hero-acts">
          <Button
            variant="primary"
            aria-expanded={inbox}
            aria-controls={panel}
            onClick={() => setInbox(!inbox)}
          >
            <Inbox size={16} aria-hidden="true" />{" "}
            {inbox ? "Close inbox" : "Open inbox"}
          </Button>
          <Button
            variant="outline"
            disabled={!connected || !snapshot.status?.writeAuthenticated}
            onClick={() => ui.ctx.nav.openSurface("nexus", { view: "new-agent" }, { title: "Nexus" })}
          >
            <Plus size={16} aria-hidden="true" /> Launch agent
          </Button>
        </div>
      </header>
      <Panel
        id={panel}
        hidden={!inbox}
        aria-label="Unread conversations"
        title="Unread conversations"
      >
        {unread.map((r) => (
          <ListRow
            key={r.key}
            onClick={r.open}
            leading={r.thread ? <Hash size={17} aria-hidden="true" /> : undefined}
            title={r.label}
            trailing={<StatusPill tone="strong">{unreadLabel(r.mark)}</StatusPill>}
          />
        ))}
        {!count && (
          <StatePanel
            tone={gateway ? "empty" : "offline"}
            title={gateway ? "You're all caught up" : "Nexus is offline"}
            body={
              gateway
                ? "No unread conversations to show."
                : "Reconnect to check unread conversations."
            }
          />
        )}
      </Panel>
    </>
  );
}

/** Unread conversations first, then the channels with the latest posts. */
export function useRecentConversations(ui: NexusUi, snapshot: NexusSnapshot) {
  const { unread } = useUnreadConversations(ui, snapshot);
  const members = visibleMembers(snapshot.members);
  const archived = ui.archivedThreadNames?.();
  const seen = new Set(unread.map((r) => r.thread).filter(Boolean));
  const quiet = snapshot.threads
    .filter((t) => !archived?.has(t.name) && t.lastAt && !seen.has(t.name))
    .sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
  return [
    ...unread.map((r) => ({ ...r, lastAt: null as number | null })),
    ...quiet.map((t) => ({
      key: "t:" + t.name,
      label: t.name,
      thread: t.name,
      agent: undefined,
      mark: null as RailUnreadMark | null,
      lastAt: t.lastAt,
      open: () => ui.openConversation("thread", t.name),
    })),
  ].slice(0, 4).map((r) => {
    const thread = r.thread ? snapshot.threads.find((t) => t.name === r.thread) : undefined;
    const member = r.agent ? members.find((m) => m.name === r.agent) : undefined;
    const facts = member
      ? [member.currentWork?.trim() || "Direct conversation"]
      : [
          thread ? `${thread.members.length} ${thread.members.length === 1 ? "member" : "members"}` : null,
          r.lastAt ? formatRelativeSeen(r.lastAt, Date.now(), "words") : null,
        ].filter((fact) => fact !== null);
    return { ...r, member, facts };
  });
}

export function RecentConversations({ ui, snapshot }: { ui: NexusUi; snapshot: NexusSnapshot }) {
  const rows = useRecentConversations(ui, snapshot);
  return (
    <Panel
      title="Recent conversations"
      aria-label="Recent conversations"
      action={
        <Button
          variant="outline"
          disabled={!snapshot.threads.length}
          onClick={() => ui.openConversation("thread", snapshot.threads[0]?.name)}
        >
          <Hash size={14} aria-hidden="true" />
          Channels
        </Button>
      }
    >
      {rows.map((r) => {
        const { member } = r;
        return (
          <ListRow
            key={r.key}
            onClick={r.open}
            leading={
              member ? (
                <Avatar m={member} snapshot={snapshot} />
              ) : (
                <Hash size={17} aria-hidden="true" />
              )
            }
            title={r.label}
            subtitle={r.facts.join(" · ")}
            trailing={
              r.mark ? (
                <StatusPill tone={member ? "strong" : "default"}>
                  {unreadLabel(r.mark)}
                </StatusPill>
              ) : undefined
            }
          />
        );
      })}
      {!rows.length && (
        <StatePanel
          tone={snapshot.gatewayOffline ? "offline" : "empty"}
          title={snapshot.gatewayOffline ? "Nexus is offline" : "No conversations yet"}
          body={
            snapshot.gatewayOffline
              ? "Reconnect to see recent conversations."
              : "Message an agent or create a channel to start one."
          }
        />
      )}
    </Panel>
  );
}

function questionTitle(row: LaneHookRequest): string {
  return row.method === "elicitation/create"
    ? row.message
    : `Allow ${row.toolCall.title}?`;
}

/** The oldest question an agent is waiting on, featured on the dashboard. */
export function NeedsInputCard({
  ui,
  snapshot,
}: {
  ui: NexusUi;
  snapshot: NexusSnapshot;
}) {
  const store = ui.hookRequests;
  const pending = useSyncExternalStore(
    store?.subscribe ?? noop,
    store?.getPendingSnapshot ?? (() => NO_PENDING),
    () => NO_PENDING,
  );
  if (snapshot.gatewayOffline) return null;
  const open = pending
    .filter((row) => row.state === "pending")
    .sort((a, b) => a.createdAtMs - b.createdAtMs);
  const row = open[0];
  if (!row) return null;
  const member = visibleMembers(snapshot.members).find(
    (m) =>
      m.agentId === row.agentId &&
      m.sessionId === row.sessionId &&
      (remoteNodeOf(m) ?? undefined) === (row.node ?? undefined),
  );
  const name = member?.name ?? "An agent";
  return (
    <section className="nx-panel nx-call" data-testid="nexus-needs-input">
      <div className="nx-panel-head">
        <StatusPill tone="warning">Needs your input</StatusPill>
        <span className="nx-call-time">
          {formatRelativeSeen(row.createdAtMs, Date.now(), "words")}
        </span>
      </div>
      <h2>{questionTitle(row)}</h2>
      <p>
        {name} is waiting for your answer
        {open.length > 1 ? `, with ${open.length - 1} more waiting` : ""}.
      </p>
      <Button
        variant="outline"
        disabled={!member}
        onClick={() =>
          member &&
          ui.openAgentSession(member.name, {
            agentId: row.agentId,
            sessionId: row.sessionId,
            ...(row.node ? { node: row.node } : {}),
          })
        }
      >
        <MessageCircleQuestion size={15} aria-hidden="true" />
        Review question
      </Button>
    </section>
  );
}

