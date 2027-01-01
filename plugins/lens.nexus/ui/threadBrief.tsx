// Nexus THREAD-lane filler for the shared session brief renderer (the third
// lane besides egregore sessions and nexus agent sessions). HONEST DATA ONLY:
// everything here is a projection over gateway thread/history/member feeds —
// traffic bars derive from real post timestamps; there is no unread feed, so
// no unread pill renders (plan non-goal: never fabricate unread counts).
import { useEffect, useMemo, useRef, useState } from "react";
import {
  SessionBrief,
  type SessionBriefArtifact,
  type SessionBriefContract,
  type SessionBriefMemberRow,
} from "@/ui/features/sessionBrief";
import type { NexusMember, NexusStatus, NexusThread } from "./model";
import { harnessKind, isHumanMember, isLivePresence, memberIdentity } from "./model";
import type { NexusUi } from "./runtime";
import { isThreadsCurrentForAuthority } from "./store";
import { useNexusSnapshot } from "./hooks";
import { readableMessage } from "./messageThread";

export const THREAD_BRIEF_HISTORY_LIMIT = 200;

export type ThreadHistoryEntry = {
  messageId?: string | null;
  from: string;
  when: number;
  summary: string | null;
  body: string;
};

export type ThreadHistoryStatus =
  | "loading"
  | "ready"
  | "stale"
  | "error"
  | "unavailable";

type OwnedHistoryState = {
  ownerKey: string;
  status: "ready" | "stale" | "error";
  entries: readonly ThreadHistoryEntry[];
};

function channelOwnerKey(
  name: string,
  status: NexusStatus | null,
  capturedGatewayUrl?: string,
): { ownerKey: string; expectedGatewayUrl?: string } | null {
  if (!status?.connected) return null;
  const currentGateway = status.gatewayUrl ?? undefined;
  if (capturedGatewayUrl && currentGateway !== capturedGatewayUrl) {
    return null;
  }
  const effectiveGateway = capturedGatewayUrl ?? currentGateway;
  const principal = `${status.localOperatorName ?? ""}\0${status.writeAuthenticated ? "1" : "0"}`;
  return {
    ownerKey: `${effectiveGateway ?? ""}\0${principal}\0${name}`,
    ...(effectiveGateway ? { expectedGatewayUrl: effectiveGateway } : {}),
  };
}

/** Single exact owner witness for ThreadBrief loads and actions. When a durable
 *  threadId was captured, requires current thread-roster authority, absence of
 *  a deletion tombstone, and positive same-ID proof in the live thread list. */
function resolveThreadBriefOwner(
  ui: NexusUi,
  name: string,
  snapshot: ReturnType<NexusUi["store"]["getSnapshot"]>,
  gatewayUrl: string | undefined,
  threadId: string | undefined,
): {
  ownerKey: string;
  expectedGatewayUrl: string | undefined;
  thread: (typeof snapshot.threads)[number] | null;
} | null {
  const base = channelOwnerKey(name, snapshot.status, gatewayUrl);
  if (!base) return null;
  const live = snapshot.threads.find((candidate) => candidate.name === name) ?? null;
  if (threadId) {
    if (!isThreadsCurrentForAuthority(snapshot)) return null;
    const authorityGateway = base.expectedGatewayUrl ?? snapshot.status?.gatewayUrl ?? null;
    if (ui.isThreadIncarnationDeleted?.(authorityGateway, threadId)) return null;
    if (!live || live.threadId !== threadId) return null;
    return {
      ownerKey: `${base.ownerKey}\0${threadId}`,
      expectedGatewayUrl: base.expectedGatewayUrl,
      thread: live,
    };
  }
  return {
    ownerKey: base.ownerKey,
    expectedGatewayUrl: base.expectedGatewayUrl,
    thread: live,
  };
}

export function ThreadBrief({
  ui,
  name,
  gatewayUrl,
  threadId,
}: {
  ui: NexusUi;
  name: string;
  gatewayUrl?: string;
  threadId?: string;
}) {
  const snapshot = useNexusSnapshot(ui.store);
  const resolvedOwner = resolveThreadBriefOwner(ui, name, snapshot, gatewayUrl, threadId);
  const ownerKey = resolvedOwner?.ownerKey ?? null;
  const expectedGatewayUrl = resolvedOwner?.expectedGatewayUrl;
  const rawThread = resolvedOwner?.thread ?? null;
  const revision = ownerKey
    ? (snapshot.conversationRevisions[`thread:${name}`] ?? 0)
    : 0;
  const [historyState, setHistoryState] = useState<OwnedHistoryState | null>(() => {
    if (!ownerKey || !expectedGatewayUrl || typeof ui.peekChannelEntries !== "function") {
      return null;
    }
    const cached = ui.peekChannelEntries(name, expectedGatewayUrl);
    if (!cached || cached.length === 0) return null;
    return {
      ownerKey,
      status: "ready",
      entries: cached.map((entry) => ({
        messageId: entry.messageId ?? null,
        from: entry.from,
        when: entry.when,
        summary: entry.summary ?? null,
        body: entry.body,
      })),
    };
  });
  const ownerKeyRef = useRef<string | null>(ownerKey);
  ownerKeyRef.current = ownerKey;
  const requestSeqRef = useRef(0);

  useEffect(() => {
    if (!snapshot.status) void ui.store.refresh();
  }, [snapshot.status, ui.store]);

  useEffect(() => {
    if (!ownerKey) return;
    let cancelled = false;
    const capturedOwnerKey = ownerKey;
    const seq = ++requestSeqRef.current;
    const isCurrentOwner = () => {
      if (cancelled || requestSeqRef.current !== seq || ownerKeyRef.current !== capturedOwnerKey) {
        return false;
      }
      return (
        resolveThreadBriefOwner(ui, name, ui.store.getSnapshot(), gatewayUrl, threadId)
          ?.ownerKey === capturedOwnerKey
      );
    };

    // On a known Gateway the brief reads the channel's lane, shared with an
    // open channel pane: only newer messages are asked for.
    const request = expectedGatewayUrl
      ? ui.channelEntries(name, expectedGatewayUrl)
      : ui.store.threadHistory(name, THREAD_BRIEF_HISTORY_LIMIT);

    void request.then(
      (entries) => {
        if (!isCurrentOwner()) return;
        setHistoryState({
          ownerKey: capturedOwnerKey,
          status: "ready",
          entries: entries.map((entry) => ({
            messageId: entry.messageId ?? null,
            from: entry.from,
            when: entry.when,
            summary: entry.summary ?? null,
            body: entry.body,
          })),
        });
      },
      () => {
        if (!isCurrentOwner()) return;
        setHistoryState((prev) => {
          if (
            prev &&
            prev.ownerKey === capturedOwnerKey &&
            (prev.status === "ready" || prev.status === "stale")
          ) {
            return {
              ownerKey: capturedOwnerKey,
              status: "stale",
              entries: prev.entries,
            };
          }
          return {
            ownerKey: capturedOwnerKey,
            status: "error",
            entries: [],
          };
        });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [expectedGatewayUrl, gatewayUrl, name, ownerKey, revision, threadId, ui.store]);

  // Synchronously isolate prior-owner state on channel rebind, gateway switch,
  // disconnect, or login change — never render another owner's posts/search.
  const activeHistory: {
    status: ThreadHistoryStatus;
    entries: readonly ThreadHistoryEntry[];
  } = !ownerKey
    ? { status: "unavailable", entries: [] }
    : historyState && historyState.ownerKey === ownerKey
      ? { status: historyState.status, entries: historyState.entries }
      : { status: "loading", entries: [] };

  const thread = ownerKey ? rawThread : null;
  const members = ownerKey ? snapshot.members : [];

  const contract = useMemo(() => {
    const isOwnerCurrent = () =>
      Boolean(ownerKey) &&
      ownerKeyRef.current === ownerKey &&
      resolveThreadBriefOwner(ui, name, ui.store.getSnapshot(), gatewayUrl, threadId)
        ?.ownerKey === ownerKey;
    return buildThreadBriefContract({
      thread: thread ?? { name, members: [], lastAt: null },
      members,
      history: activeHistory.entries,
      historyStatus: activeHistory.status,
      historyLimit: THREAD_BRIEF_HISTORY_LIMIT,
      localOperatorName: ownerKey
        ? (snapshot.status?.localOperatorName ?? null)
        : null,
      openThread: () => {
        if (!isOwnerCurrent()) return;
        ui.openConversation("thread", name);
      },
      openAgentBrief: (agentName) => {
        if (!isOwnerCurrent()) return;
        ui.openAgentBrief(agentName);
      },
    });
  }, [
    activeHistory.entries,
    activeHistory.status,
    gatewayUrl,
    members,
    name,
    ownerKey,
    snapshot.status?.localOperatorName,
    thread,
    threadId,
    ui,
  ]);

  return (
    <SessionBrief
      key={ownerKey ?? `unbound:${name}`}
      contract={contract}
      testId="nexus-thread-brief"
    />
  );
}

export function buildThreadBriefContract({
  thread,
  members,
  history,
  historyStatus = "ready",
  historyLimit = THREAD_BRIEF_HISTORY_LIMIT,
  localOperatorName = null,
  openThread,
  openAgentBrief,
}: {
  thread: NexusThread;
  members: readonly NexusMember[];
  history: readonly ThreadHistoryEntry[];
  historyStatus?: ThreadHistoryStatus;
  historyLimit?: number;
  localOperatorName?: string | null;
  openThread: () => void;
  openAgentBrief: (agentName: string) => void;
}): SessionBriefContract {
  const memberNames = uniqueNames(thread.members);
  const memberRows: SessionBriefMemberRow[] = memberNames.map((name) => {
    const member = members.find((candidate) => candidate.name === name);
    if (member) {
      const isHuman = isHumanMember(member);
      const presence: SessionBriefMemberRow["presence"] =
        member.presence === "busy"
          ? "running"
          : isLivePresence(member.presence)
            ? "online"
            : member.presence === "offline"
              ? "offline"
              : member.presence === "idle"
                ? "idle"
                : "unknown";
      return {
        id: member.name,
        name: member.name,
        handle: isHuman ? "human" : harnessKind(member.agent),
        role: member.role ?? undefined,
        presence,
        detail: member.currentWork ?? undefined,
        avatarSeed: memberIdentity(member),
        ...(isHuman ? {} : { openBrief: () => openAgentBrief(member.name) }),
      };
    }
    // Membership proves membership only, never presence: localOperatorName
    // identifies the human, and absence from the roster never proves offline.
    const isLocalHuman = Boolean(
      localOperatorName && name === localOperatorName,
    );
    return {
      id: name,
      name,
      ...(isLocalHuman ? { handle: "human" } : {}),
      presence: "unknown",
      avatarSeed: name,
    };
  });

  const hasVerifiedHistory =
    historyStatus === "ready" || historyStatus === "stale";
  // Gateway GET /threads/:name/history returns chronological (oldest-first)
  // rows; sort newest-first with reverse-index tiebreaking so Latest, latestAt,
  // Earlier, and search always surface the freshest posts first.
  const orderedHistory = hasVerifiedHistory ? sortNewestFirst(history) : [];
  const latestEntries = orderedHistory.slice(0, 4);
  const latestSet = new Set(latestEntries);
  const latest = latestEntries.map((entry, index) =>
    historyArtifact(entry, "latest", index, openThread, localOperatorName),
  );
  const dayAgo = Date.now() - 86_400_000;
  const recent = orderedHistory.filter((entry) => entry.when >= dayAgo);
  const trafficCapped =
    historyLimit > 0 &&
    orderedHistory.length >= historyLimit &&
    recent.length === orderedHistory.length;
  const newestAt =
    historyStatus === "unavailable"
      ? null
      : (orderedHistory[0]?.when ?? thread.lastAt ?? null);

  const countLabel =
    historyStatus === "loading"
      ? "loading…"
      : historyStatus === "error"
        ? "history unavailable"
        : historyStatus === "unavailable"
          ? "disconnected"
          : `${recent.length}${trafficCapped ? "+" : ""} msgs · 24h${
              historyStatus === "stale" ? " · last known" : ""
            }`;
  const emptyStateCopy =
    historyStatus === "loading"
      ? "Loading posts…"
      : historyStatus === "error"
        ? "History unavailable."
        : historyStatus === "unavailable"
          ? "Disconnected."
          : undefined;

  return {
    hero: {
      name: `#${thread.name}`,
      avatar: {
        kind: "custom",
        key: `thread:${thread.name}`,
        node: <span className="nx-thread-glyph">#</span>,
      },
      status: {
        state:
          historyStatus === "unavailable"
            ? "unknown"
            : newestAt != null && Date.now() - newestAt < 86_400_000
              ? "online"
              : "idle",
        label:
          historyStatus === "unavailable"
            ? "disconnected"
            : newestAt != null
              ? `active · last post ${relTime(newestAt)}`
              : "idle",
      },
      meta: [{ label: "Members", value: String(memberNames.length) }],
      provenance: {
        id: "nexus-thread",
        logo: { kind: "text", value: "NX" },
        title: "via nexus",
      },
    },
    context: {
      kind: "traffic",
      label: "TRAFFIC",
      bars: hasVerifiedHistory ? trafficBars(recent) : [],
      countLabel,
      // No unread feed exists on the gateway — no pill, no mark-read
      // (fabricating either violates the honesty rule).
    },
    drilldown: {
      ...(orderedHistory[0] ? { latestAt: orderedHistory[0].when } : {}),
      latest,
      ...(emptyStateCopy
        ? { latestEmpty: emptyStateCopy, earlierEmpty: emptyStateCopy }
        : {}),
      history: {
        initial:
          orderedHistory.length > 4
            ? [
                {
                  id: "earlier",
                  label: "EARLIER",
                  artifacts: orderedHistory
                    .slice(4, 20)
                    .map((entry, index) =>
                      historyArtifact(entry, "earlier", index + 4, openThread, localOperatorName),
                    ),
                },
              ]
            : [],
        total: hasVerifiedHistory ? orderedHistory.length : undefined,
      },
      search: async (query) => {
        if (!hasVerifiedHistory) return [];
        const needle = query.trim().toLowerCase();
        if (!needle) return [];
        return orderedHistory
          .filter((entry) =>
            `${entry.from} ${readableMessage(entry.summary ?? "", entry.from === localOperatorName)} ${readableMessage(entry.body, entry.from === localOperatorName)}`
              .toLowerCase()
              .includes(needle),
          )
          .map((entry, index) =>
            historyArtifact(
              entry,
              latestSet.has(entry) ? "latest" : "earlier",
              index,
              openThread, localOperatorName,
            ),
          );
      },
    },
    tasks: { subagents: [], background: [] },
    members: {
      rows: memberRows,
    },
    session: [
      {
        kind: "chips",
        id: "members",
        label: "Members",
        items: memberNames.map((name) => ({ name, on: true })),
      },
    ],
    details: [
      {
        id: "thread",
        title: "Thread",
        rows: [
          { label: "Name", value: `#${thread.name}`, mono: true },
          { label: "Members", value: memberNames.length },
          {
            label: "Last post",
            value: newestAt != null ? relTime(newestAt) : "—",
          },
        ],
        actions: [{ label: "Open", run: openThread }],
      },
    ],
  };
}

function sortNewestFirst(
  entries: readonly ThreadHistoryEntry[],
): ThreadHistoryEntry[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => right.entry.when - left.entry.when || right.index - left.index)
    .map((item) => item.entry);
}

function uniqueNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

function historyArtifact(
  entry: ThreadHistoryEntry,
  recency: SessionBriefArtifact["recency"],
  index: number,
  openThread: () => void,
  localOperatorName: string | null,
): SessionBriefArtifact {
  return {
    id: entry.messageId || `${entry.when}:${entry.from}:${index}`,
    name: entry.from,
    kind: "post",
    recency,
    createdAt: entry.when,
    sub: readableMessage(entry.summary ?? entry.body, entry.from === localOperatorName),
    actions: { primary: "view", view: openThread },
  };
}

function trafficBars(
  entries: readonly ThreadHistoryEntry[],
): readonly number[] {
  const buckets = Array.from({ length: 12 }, () => 0);
  const now = Date.now();
  for (const entry of entries) {
    const age = now - entry.when;
    const index = Math.min(11, Math.max(0, Math.floor(age / 7_200_000)));
    buckets[11 - index] += 1;
  }
  return buckets;
}

function relTime(ms: number): string {
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}
