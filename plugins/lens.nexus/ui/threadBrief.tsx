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
} from "@/ui/features/sessionBrief";
import type { NexusMember, NexusThread } from "./model";
import { harnessKind, isLivePresence, memberIdentity } from "./model";
import type { NexusUi } from "./runtime";
import { useNexusSnapshot } from "./hooks";

export type ThreadHistoryEntry = {
  from: string;
  when: number;
  summary: string | null;
  body: string;
};

export function ThreadBrief({ ui, name }: { ui: NexusUi; name: string }) {
  const snapshot = useNexusSnapshot(ui.store);
  const thread =
    snapshot.threads.find((candidate) => candidate.name === name) ?? null;
  const [history, setHistory] = useState<readonly ThreadHistoryEntry[]>([]);

  useEffect(() => {
    let cancelled = false;
    void ui.store.threadHistory(name, 50).then((entries) => {
      if (!cancelled) {
        setHistory(
          entries.map((entry) => ({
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
  }, [name, ui.store]);

  const contract = useMemo(
    () =>
      buildThreadBriefContract({
        thread: thread ?? { name, members: [], lastAt: null },
        members: snapshot.members,
        history,
        openThread: () => ui.openConversation("thread", name),
        openAgentBrief: (agentName) => ui.openAgentBrief(agentName),
      }),
    [history, name, snapshot.members, thread, ui],
  );

  return <SessionBrief contract={contract} testId="nexus-thread-brief" />;
}

export function buildThreadBriefContract({
  thread,
  members,
  history,
  openThread,
  openAgentBrief,
}: {
  thread: NexusThread;
  members: readonly NexusMember[];
  history: readonly ThreadHistoryEntry[];
  openThread: () => void;
  openAgentBrief: (agentName: string) => void;
}): SessionBriefContract {
  const memberRows = thread.members
    .map((name) => members.find((member) => member.name === name))
    .filter((member): member is NexusMember => Boolean(member));
  const latestEntries = history.slice(0, 4);
  const latest = latestEntries.map((entry) => historyArtifact(entry, "latest"));
  const dayAgo = Date.now() - 86_400_000;
  const recent = history.filter((entry) => entry.when >= dayAgo);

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
          thread.lastAt != null && Date.now() - thread.lastAt < 86_400_000
            ? "online"
            : "idle",
        label:
          thread.lastAt != null
            ? `active · last post ${relTime(thread.lastAt)}`
            : "idle",
      },
      model: { id: "thread" },
      project: projectForThread(thread.name),
      worktree: `${thread.members.length} members`,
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
      countLabel: `${recent.length} msgs · 24h`,
      // No unread feed exists on the gateway — no pill, no mark-read
      // (fabricating either violates the honesty rule).
    },
    drilldown: {
      ...(history[0] ? { latestAt: history[0].when } : {}),
      latest,
      history: {
        initial:
          history.length > 4
            ? [
                {
                  id: "earlier",
                  label: "EARLIER",
                  artifacts: history
                    .slice(4, 20)
                    .map((entry) => historyArtifact(entry, "earlier")),
                },
              ]
            : [],
        total: history.length,
      },
      search: async (query) => {
        const needle = query.trim().toLowerCase();
        if (!needle) return [];
        return history
          .filter((entry) =>
            `${entry.from} ${entry.summary ?? ""} ${entry.body}`
              .toLowerCase()
              .includes(needle),
          )
          .map((entry) =>
            historyArtifact(
              entry,
              latestEntries.includes(entry) ? "latest" : "earlier",
            ),
          );
      },
    },
    tasks: { subagents: [], background: [] },
    members: {
      rows: memberRows.map((member) => ({
        id: member.name,
        name: member.name,
        handle: harnessKind(member.agent),
        role: member.role ?? undefined,
        presence:
          member.presence === "busy"
            ? "running"
            : isLivePresence(member.presence)
              ? "online"
              : "offline",
        detail: member.currentWork ?? undefined,
        avatarSeed: memberIdentity(member),
        openBrief: () => openAgentBrief(member.name),
      })),
    },
    session: [
      {
        kind: "chips",
        id: "members",
        label: "Members",
        items: thread.members.map((name) => ({ name, on: true })),
      },
    ],
    details: [
      {
        id: "thread",
        title: "Thread",
        rows: [
          { label: "Name", value: `#${thread.name}`, mono: true },
          { label: "Members", value: thread.members.length },
          {
            label: "Last post",
            value: thread.lastAt != null ? relTime(thread.lastAt) : "—",
          },
        ],
        actions: [{ label: "Open", run: openThread }],
      },
    ],
  };
}

function historyArtifact(
  entry: ThreadHistoryEntry,
  recency: SessionBriefArtifact["recency"],
): SessionBriefArtifact {
  return {
    id: `${entry.when}:${entry.from}`,
    name: entry.from,
    kind: "post",
    recency,
    createdAt: entry.when,
    sub: entry.summary ?? entry.body,
    actions: { primary: "view" },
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

function projectForThread(name: string): string {
  const parts = name.split("-");
  return parts.length > 1 ? parts.slice(0, -1).join("-") : "global";
}

function relTime(ms: number): string {
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}
