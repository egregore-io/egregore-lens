import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import "@/ui/extensions/projects-dashboard/projects-dashboard.css";
import { OverviewWidgetFrame } from "@/ui/extensions/projects-dashboard/OverviewWidgetFrame";
import { ProjectActivityPanel } from "@/ui/extensions/projects-dashboard/ProjectActivityPanel";
import type {
  PersistedActionItem,
  ProjectActivityEntry,
  ProjectActivityListInput,
  ProjectActivityListResult,
} from "@/ui/extensions/host";
import type {
  ProjectFleetLinkMember,
  ProjectFleetMember,
  ProjectFleetSessionMember,
} from "@/ui/extensions/projects-dashboard/projectFleet";

const NOW = new Date(2026, 10, 25, 16, 0, 0).getTime();
const TODAY_1 = new Date(2026, 10, 25, 15, 45, 0).getTime();
const TODAY_2 = new Date(2026, 10, 25, 14, 10, 0).getTime();
const YESTERDAY_1 = new Date(2026, 10, 24, 19, 30, 0).getTime();
const OLDER_1 = new Date(2026, 10, 21, 11, 0, 0).getTime();

const MEMBERS: ProjectFleetMember[] = [
  {
    kind: "link",
    id: "link:lens.nexus:nexus:lnk-quartermaster",
    linkId: "lnk-quartermaster",
    extensionId: "lens.nexus",
    integrationId: "nexus",
    label: "quartermaster",
    kindLabel: "Nexus agent",
    providerTitle: "Nexus",
    state: "online",
    activity: "working",
    statusLabel: "online",
    detail: "claude",
    live: true,
    openable: true,
  } as ProjectFleetLinkMember,
  {
    kind: "link",
    id: "link:lens.nexus:nexus:lnk-translator",
    linkId: "lnk-translator",
    extensionId: "lens.nexus",
    integrationId: "nexus",
    label: "translator",
    kindLabel: "Nexus agent",
    providerTitle: "Nexus",
    state: "online",
    activity: "waiting",
    statusLabel: "online",
    detail: "claude",
    live: true,
    openable: true,
  } as ProjectFleetLinkMember,
  {
    kind: "session",
    id: "sess-proctor",
    title: "Verify gateway reconnect stability under load",
    agentLabel: "proctor",
    contextLabel: "repo · codex",
    profileLabel: "codex",
    repoLabel: "repo",
    status: "running",
    statusLabel: "running",
    taskId: "item-305",
    updatedAt: NOW - 4 * 60_000,
    concierge: false,
    session: {
      id: "sess-proctor",
      title: "Verify gateway reconnect stability under load",
      created_at: NOW - 600_000,
      updated_at: NOW - 240_000,
      project_id: "proj-1",
      is_running: true,
    } as ProjectFleetSessionMember["session"],
  },
];

const ACTIONS: PersistedActionItem[] = [
  {
    id: "item-306",
    ref: "T-306",
    title: "Project Overview Activity Feed",
    description: "",
    status: "in_progress",
    priority: "high",
    assignee: { id: "quartermaster", type: "profile" },
    egregoreProjectId: "proj-1",
    createdAt: NOW - 7_200_000,
    updatedAt: NOW - 60_000,
    metadata: {},
  } as PersistedActionItem,
  {
    id: "item-305",
    ref: "T-305",
    title: "Gateway reconnect audit",
    description: "",
    status: "in_progress",
    priority: "medium",
    assignee: { id: "proctor", type: "profile" },
    egregoreProjectId: "proj-1",
    createdAt: NOW - 7_200_000,
    updatedAt: NOW - 120_000,
    metadata: {},
  } as PersistedActionItem,
];

const PAGE_1: ProjectActivityEntry[] = [
  {
    id: "upd:1",
    source_kind: "action_item_update",
    kind: "started",
    auto: false,
    actor: "quartermaster",
    summary:
      "Started building the unified SQLite keyset pagination query across updates, decisions, threads, documents, and links for very long single line truncation verification",
    created_at: TODAY_1,
    target_kind: "ticket",
    target_id: "item-306",
    target_ref: "T-306",
    ticket_id: "item-306",
    ticket_ref: "T-306",
  },
  {
    id: "upd:2",
    source_kind: "action_item_update",
    kind: "status_change",
    auto: true,
    actor: "proctor",
    summary: "Status moved from todo to in_progress",
    created_at: TODAY_2,
    target_kind: "ticket",
    target_id: "item-305",
    target_ref: "T-305",
    ticket_id: "item-305",
    ticket_ref: "T-305",
  },
  {
    id: "dec:1",
    source_kind: "decision_asked",
    kind: "decision_asked",
    auto: false,
    actor: "translator",
    summary: "Asked: Should Working now include Nexus-linked agents alongside native sessions?",
    created_at: YESTERDAY_1,
    target_kind: "decision",
    target_id: "dec-7",
    target_ref: "D-7",
    ticket_id: null,
    ticket_ref: null,
  },
];

const PAGE_2: ProjectActivityEntry[] = [
  {
    id: "th:1",
    source_kind: "discussion_opened",
    kind: "discussion_opened",
    auto: false,
    actor: "Director",
    summary: "Opened discussion: Release checklist for T-306",
    created_at: OLDER_1,
    target_kind: "thread",
    target_id: "th-12",
    target_ref: "TH-12",
    ticket_id: null,
    ticket_ref: null,
  },
];

async function fakeFetcher(input: ProjectActivityListInput): Promise<ProjectActivityListResult> {
  const all = input.before_cursor === "page-2" ? PAGE_2 : PAGE_1;
  const filtered = all.filter((entry) => {
    if (input.actor && entry.actor.toLowerCase() !== input.actor.toLowerCase()) return false;
    if (input.kind && entry.kind !== input.kind) return false;
    return true;
  });
  return {
    items: filtered,
    has_more: !input.before_cursor && !input.actor && !input.kind,
    next_cursor: !input.before_cursor && !input.actor && !input.kind ? "page-2" : null,
    actors: ["Director", "proctor", "quartermaster", "translator"],
    kinds: ["decision_asked", "discussion_opened", "started", "status_change"],
  };
}

function Fixture() {
  const [lastNav, setLastNav] = useState("");
  return (
    <div
      style={{
        background: "#121318",
        color: "#f2f3f5",
        minHeight: "100vh",
        padding: "16px",
        boxSizing: "border-box",
        fontFamily: "system-ui, -apple-system, sans-serif",
      }}
    >
      <div data-testid="last-nav" style={{ fontSize: 12, marginBottom: 8, opacity: 0.7 }}>
        {lastNav}
      </div>
      <OverviewWidgetFrame widgetId="activity" title="Activity">
        <ProjectActivityPanel
          projectId="proj-1"
          members={MEMBERS}
          actions={ACTIONS}
          onOpenSession={(id) => setLastNav(`session:${id}`)}
          onOpenLinkMember={(m) => setLastNav(`link:${m.linkId}`)}
          onOpenDecision={(ref) => setLastNav(`decision:${ref}`)}
          onOpenThread={(id) => setLastNav(`thread:${id}`)}
          onOpenTask={(ref) => setLastNav(`task:${ref}`)}
          fetcher={fakeFetcher}
          nowMs={NOW}
        />
      </OverviewWidgetFrame>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
