// Shared Nexus home hooks and the featured "Needs your input" card, kept
// for PhoneNexusHome and GatewaySettings after the desktop start page went.
import { useEffect, useState, useSyncExternalStore } from "react";
import { MessageCircleQuestion } from "lucide-react";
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
import { StatusPill } from "./kit";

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

function questionTitle(row: LaneHookRequest): string {
  return row.method === "elicitation/create"
    ? row.message
    : `Allow ${row.toolCall.title}?`;
}

/** The oldest question an agent is waiting on, featured on phone home. */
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
