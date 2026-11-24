// Nexus THREAD-lane filler for the shared session brief renderer (the third
// lane besides egregore sessions and nexus agent sessions). HONEST DATA ONLY:
// everything here is a projection over gateway thread/history/member feeds —
// traffic bars derive from real post timestamps; there is no unread feed, so
// no unread pill renders (plan non-goal: never fabricate unread counts).
import { useEffect, useMemo, useState } from "react";
import {
  SessionBrief,
  type SessionBriefArtifact,
  type SessionBriefContract,
  type SessionBriefMemberRow,
} from "@/ui/features/sessionBrief";
import type { NexusMember, NexusThread } from "./model";
import { harnessKind, isLivePresence, memberIdentity } from "./model";
import type { NexusUi } from "./runtime";
import { useNexusSnapshot } from "./hooks";

export const THREAD_BRIEF_HISTORY_LIMIT = 200;

export type ThreadHistoryEntry = {
  messageId?: string | null;
  from: string;
  when: number;
  summary: string | null;
  body: string;
};

export function ThreadBrief({ ui, name }: { ui: NexusUi; name: string }) {
  const snapshot = useNexusSnapshot(ui.store);
  const thread =
    snapshot.threads.find((candidate) => candidate.name === name) ?? null;
  const revision = snapshot.conversationRevisions[`thread:${name}`] ?? 0;
  const [history, setHistory] = useState<readonly ThreadHistoryEntry[]>([]);

  useEffect(() => {
    if (!snapshot.status) void ui.store.refresh();
  }, [snapshot.status, ui.store]);

  useEffect(() => {
    let cancelled = false;
    void ui.store
      .threadHistory(name, THREAD_BRIEF_HISTORY_LIMIT)
      .then((entries) => {
        if (!cancelled) {
          setHistory(
            entries.map((entry) => ({
              messageId: entry.messageId ?? null,
              from: entry.from,
              when: entry.when,
              summary: entry.summary,
              body: entry.body,
            })),
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [name, revision, ui.store]);

  const contract = useMemo(
    () =>
      buildThreadBriefContract({
        thread: thread ?? { name, members: [], lastAt: null },
        members: snapshot.members,
        history,
        historyLimit: THREAD_BRIEF_HISTORY_LIMIT,
        localOperatorName: snapshot.status?.localOperatorName ?? null,
        openThread: () => ui.openConversation("thread", name),
        openAgentBrief: (agentName) => ui.openAgentBrief(agentName),
      }),
    [
      history,
      name,
      snapshot.members,
      snapshot.status?.localOperatorName,
      thread,
      ui,
    ],
  );

  return <SessionBrief contract={contract} testId="nexus-thread-brief" />;
}

export function buildThreadBriefContract({
  thread,
  members,
  history,
  historyLimit = THREAD_BRIEF_HISTORY_LIMIT,
  localOperatorName = null,
  openThread,
  openAgentBrief,
}: {
  thread: NexusThread;
  members: readonly NexusMember[];
  history: readonly ThreadHistoryEntry[];
  historyLimit?: number;
  localOperatorName?: string | null;
  openThread: () => void;
  openAgentBrief: (agentName: string) => void;
}): SessionBriefContract {
  const memberNames = uniqueNames(thread.members);
  const memberRows: SessionBriefMemberRow[] = memberNames.map((name) => {
    const member = members.find((candidate) => candidate.name === name);
    if (member) {
      const isHuman =
        member.kind === "human" || harnessKind(member.agent) === "human";
      return {
        id: member.name,
        name: member.name,
        handle: isHuman ? "human" : harnessKind(member.agent),
        role: member.role ?? undefined,
        presence:
          member.presence === "busy"
            ? "running"
            : isLivePresence(member.presence)
              ? "online"
              : "offline",
        detail: member.currentWork ?? undefined,
        avatarSeed: memberIdentity(member),
        ...(isHuman ? {} : { openBrief: () => openAgentBrief(member.name) }),
      };
    }
    const isLocalHuman = Boolean(
      localOperatorName && name === localOperatorName,
    );
    return {
      id: name,
      name,
      ...(isLocalHuman ? { handle: "human" } : {}),
      presence: isLocalHuman ? "online" : "offline",
      avatarSeed: name,
    };
  });

  // Gateway GET /threads/:name/history returns chronological (oldest-first)
  // rows; sort newest-first with reverse-index tiebreaking so Latest, latestAt,
  // Earlier, and search always surface the freshest posts first.
  const orderedHistory = sortNewestFirst(history);
  const latestEntries = orderedHistory.slice(0, 4);
  const latestSet = new Set(latestEntries);
  const latest = latestEntries.map((entry, index) =>
    historyArtifact(entry, "latest", index, openThread),
  );
  const dayAgo = Date.now() - 86_400_000;
  const recent = orderedHistory.filter((entry) => entry.when >= dayAgo);
  const trafficCapped =
    historyLimit > 0 &&
    orderedHistory.length >= historyLimit &&
    recent.length === orderedHistory.length;
  const newestAt = orderedHistory[0]?.when ?? thread.lastAt ?? null;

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
          newestAt != null && Date.now() - newestAt < 86_400_000
            ? "online"
            : "idle",
        label:
          newestAt != null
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
      bars: trafficBars(recent),
      countLabel: `${recent.length}${trafficCapped ? "+" : ""} msgs · 24h`,
      // No unread feed exists on the gateway — no pill, no mark-read
      // (fabricating either violates the honesty rule).
    },
    drilldown: {
      ...(orderedHistory[0] ? { latestAt: orderedHistory[0].when } : {}),
      latest,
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
                      historyArtifact(entry, "earlier", index + 4, openThread),
                    ),
                },
              ]
            : [],
        total: orderedHistory.length,
      },
      search: async (query) => {
        const needle = query.trim().toLowerCase();
        if (!needle) return [];
        return orderedHistory
          .filter((entry) =>
            `${entry.from} ${entry.summary ?? ""} ${entry.body}`
              .toLowerCase()
              .includes(needle),
          )
          .map((entry, index) =>
            historyArtifact(
              entry,
              latestSet.has(entry) ? "latest" : "earlier",
              index,
              openThread,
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
): SessionBriefArtifact {
  return {
    id: entry.messageId || `${entry.when}:${entry.from}:${index}`,
    name: entry.from,
    kind: "post",
    recency,
    createdAt: entry.when,
    sub: entry.summary ?? entry.body,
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
