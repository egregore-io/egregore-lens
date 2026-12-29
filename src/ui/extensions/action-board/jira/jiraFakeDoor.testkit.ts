import { vi } from "vitest";
import type { JiraBoardDoor } from "./jiraBoard";

/** Test-only: an in-memory board.jira_* door with two connections and three projects. */
export const FAKE_TOKEN = "FAKE-token-zz-9917-not-real";

export function fakeJiraDoor() {
  const now = Date.now();
  const state = {
    connections: [
      { connectionId: "c1", label: "egregore.atlassian.net", siteUrl: "https://egregore.atlassian.net", email: "host@example.com",
        tokenSet: true, authState: "ok", tokenRejected: false, polling: true, lastSyncAt: now - 120_000, linkedProjectsCount: 2,
        pushedCount: 0, pulledCount: 0, linkedCount: 3 },
      { connectionId: "c2", label: "studio.atlassian.net", siteUrl: "https://studio.atlassian.net", email: "ops@example.com",
        tokenSet: true, authState: "token_rejected", tokenRejected: true, authError: "Jira rejected the token (HTTP 401)",
        polling: false, lastSyncAt: now - 47 * 60_000, linkedProjectsCount: 0, pushedCount: 0, pulledCount: 0, linkedCount: 0 },
    ] as Array<Record<string, unknown>>,
    links: [
      link("a", "Atlas", "c1", "DEMO", "Demo project"),
      link("b", "Bravo", "c1", "UX", "Design"),
      link("c", "Charlie", null, null, null),
    ] as Array<Record<string, unknown>>,
    users: [
      { accountId: "acc-op", displayName: "Samira Patel" },
      { accountId: "acc-1", displayName: "Jordan Lee" },
      { accountId: "acc-2", displayName: "Devon Brooks" },
      { accountId: "acc-3", displayName: "Avery Quinn" },
      { accountId: "acc-4", displayName: "Morgan Ellis" },
    ] as Array<{ accountId: string; displayName: string; avatarUrl?: string }>,
    peopleByProject: new Map<string, {
      you: { personId: string; name: string; kind: "member"; jiraLinked: boolean; jiraAccountId: string; jiraDisplayName: string; jiraAvatarUrl: string };
      people: Array<{ personId: string; name: string; kind: "contact" | "member"; jiraLinked: boolean; jiraAccountId: string; jiraDisplayName: string; jiraAvatarUrl: string }>;
    }>(),
  };
  const peopleFor = (projectId: string) => {
    let entry = state.peopleByProject.get(projectId);
    if (!entry) {
      entry = {
        you: { personId: "you", name: "You", kind: "member", jiraLinked: false, jiraAccountId: "", jiraDisplayName: "", jiraAvatarUrl: "" },
        people: [],
      };
      state.peopleByProject.set(projectId, entry);
    }
    return entry;
  };
  const door = {
    jiraConnections: vi.fn(async () => ({ ok: true, connections: state.connections.map(c => ({ ...c })) })),
    // Like the backend: peers on the same (connection, Jira project) are computed on read.
    jiraProjectLinks: vi.fn(async () => ({ ok: true, links: state.links.map(l => {
      const peers = state.links.filter(o => o !== l && l.jiraProjectKey && o.connectionId === l.connectionId
        && o.jiraProjectKey === l.jiraProjectKey).map(o => o.projectId as string);
      const recv = state.links.find(o => l.jiraProjectKey && o.connectionId === l.connectionId
        && o.jiraProjectKey === l.jiraProjectKey && o.inboundReceiver === true);
      const receiverId = (recv?.projectId as string | undefined) ?? null;
      return {
        ...l,
        sharedJiraProjectWarning: peers.length > 0,
        sharedWithProjectIds: peers,
        sharedInboundReceiverProjectId: receiverId,
        needsInboundReceiverChoice: peers.length > 0 && receiverId === null,
      };
    }) })),
    jiraConnect: vi.fn(async (input: Record<string, unknown>) => {
      if (input.connectionId) {
        const c = state.connections.find(row => row.connectionId === input.connectionId)!;
        if (input.label !== undefined) c.label = input.label;
        if (input.token) Object.assign(c, { tokenRejected: false, authState: "ok", authError: undefined });
        return { ok: true, connectionId: c.connectionId };
      }
      const id = `c${state.connections.length + 1}`;
      state.connections.push({ connectionId: id, label: "team.atlassian.net", siteUrl: `https://${String(input.siteUrl).replace(/^https?:\/\//, "")}`,
        email: input.email, tokenSet: true, authState: "ok", tokenRejected: false, polling: false, linkedProjectsCount: 0 });
      return { ok: true, connectionId: id };
    }),
    jiraListProjects: vi.fn(async () => ({ ok: true, projects: [
      { key: "DEMO", name: "Demo project" }, { key: "SUP", name: "Support desk" }, { key: "UX", name: "Design" },
    ] })),
    jiraLinkProject: vi.fn(async (input: { projectId: string; connectionId: string | null; jiraProjectKey: string | null; jiraProjectName?: string; inboundEnabled?: boolean; inboundReceiver?: boolean }) => {
      const row = state.links.find(l => l.projectId === input.projectId)!;
      Object.assign(row, { connectionId: input.connectionId, jiraProjectKey: input.jiraProjectKey, jiraProjectName: input.jiraProjectName ?? null,
        statusMapping: {}, statusMappingErrors: [] });
      if (input.inboundEnabled !== undefined) row.inboundEnabled = input.inboundEnabled;
      if (input.inboundReceiver === true && input.connectionId && input.jiraProjectKey) {
        for (const o of state.links) {
          if (o.connectionId === input.connectionId && o.jiraProjectKey === input.jiraProjectKey) {
            o.inboundReceiver = o.projectId === input.projectId;
          }
        }
      }
      const peers = state.links.filter(l => l.projectId !== input.projectId && l.connectionId === input.connectionId
        && l.jiraProjectKey === input.jiraProjectKey && input.jiraProjectKey).map(l => l.projectId as string);
      return { ok: true, projectId: input.projectId, linked: Boolean(input.jiraProjectKey), sharedJiraProjectWarning: peers.length > 0, sharedWithProjectIds: peers };
    }),
    jiraSetInbound: vi.fn(async (input: { projectId: string; inboundEnabled?: boolean; inboundReceiver?: boolean }) => {
      const row = state.links.find(l => l.projectId === input.projectId)!;
      if (input.inboundEnabled !== undefined) {
        row.inboundEnabled = input.inboundEnabled;
        row.inboundSinceAt = input.inboundEnabled ? now : null;
      }
      if (input.inboundReceiver === true && row.connectionId && row.jiraProjectKey) {
        for (const o of state.links) {
          if (o.connectionId === row.connectionId && o.jiraProjectKey === row.jiraProjectKey) {
            o.inboundReceiver = o.projectId === input.projectId;
          }
        }
      }
      return { ok: true, projectId: input.projectId, inboundEnabled: row.inboundEnabled, inboundReceiver: row.inboundReceiver };
    }),
    jiraResolveConflict: vi.fn(async () => ({ ok: true, resolved: true, pushed: false })),
    jiraListStatuses: vi.fn(async () => ({ ok: true, statuses: [
      { id: "1", name: "Open", category: "new" }, { id: "3", name: "In progress", category: "indeterminate" },
      { id: "4", name: "Review", category: "indeterminate" }, { id: "5", name: "Resolved", category: "done" },
    ] })),
    jiraSetStatusMapping: vi.fn(async (input: { projectId: string; statusMapping: Record<string, string> }) => {
      const row = state.links.find(l => l.projectId === input.projectId)!;
      row.statusMapping = input.statusMapping;
      row.statusMappingErrors = [];
      return { ok: true, statusMapping: input.statusMapping, statusMappingErrors: [] };
    }),
    jiraListUsers: vi.fn(async (input: { projectId?: string; query?: string } = {}) => {
      const q = (input.query ?? "").trim().toLowerCase();
      return {
        ok: true,
        users: state.users.filter(u => !q || u.displayName.toLowerCase().includes(q)),
      };
    }),
    jiraListPeople: vi.fn(async ({ projectId }: { projectId: string }) => {
      const row = state.links.find(l => l.projectId === projectId);
      const entry = peopleFor(projectId);
      return {
        ok: true,
        projectId,
        jiraConnected: Boolean(row?.connectionId && row?.jiraProjectKey),
        connectionId: (row?.connectionId as string | null) ?? null,
        you: { ...entry.you },
        people: entry.people.map(p => ({ ...p })),
      };
    }),
    jiraUpsertPerson: vi.fn(async (input: { projectId: string; personId?: string; name: string; kind?: "contact" | "member" }) => {
      const entry = peopleFor(input.projectId);
      const pid = input.personId || `p_${entry.people.length + 1}`;
      const existing = entry.people.find(p => p.personId === pid);
      if (existing) {
        existing.name = input.name;
        if (input.kind) existing.kind = input.kind;
      } else {
        entry.people.push({
          personId: pid,
          name: input.name,
          kind: input.kind ?? "contact",
          jiraLinked: false,
          jiraAccountId: "",
          jiraDisplayName: "",
          jiraAvatarUrl: "",
        });
      }
      return { ok: true, personId: pid, you: { ...entry.you }, people: entry.people.map(p => ({ ...p })) };
    }),
    jiraLinkPerson: vi.fn(async (input: {
      projectId: string; personId?: string; jiraAccountId?: string | null; jiraDisplayName?: string; jiraAvatarUrl?: string; personName?: string;
    }) => {
      const entry = peopleFor(input.projectId);
      const acc = (input.jiraAccountId ?? "").trim();
      let target = input.personId === "you" ? entry.you : entry.people.find(p => p.personId === input.personId);
      if (!target && acc && input.personName) {
        const pid = `p_${entry.people.length + 1}`;
        target = {
          personId: pid,
          name: input.personName,
          kind: "contact",
          jiraLinked: false,
          jiraAccountId: "",
          jiraDisplayName: "",
          jiraAvatarUrl: "",
        };
        entry.people.push(target);
      }
      if (!target) return { ok: false, error: "Person not found in this project" };
      if (!acc) {
        target.jiraLinked = false;
        target.jiraAccountId = "";
        target.jiraDisplayName = "";
        target.jiraAvatarUrl = "";
      } else {
        const all = [entry.you, ...entry.people];
        const dup = all.find(p => p !== target && p.jiraAccountId === acc);
        if (dup) return { ok: false, error: `That Jira account is already linked to ${dup.name}.` };
        target.jiraLinked = true;
        target.jiraAccountId = acc;
        target.jiraDisplayName = input.jiraDisplayName || acc;
        target.jiraAvatarUrl = input.jiraAvatarUrl || "";
      }
      return { ok: true, personId: target.personId, you: { ...entry.you }, people: entry.people.map(p => ({ ...p })) };
    }),
    jiraDisconnectImpact: vi.fn(async ({ connectionId }: { connectionId: string }) => ({
      ok: true, connectionId, projectIds: state.links.filter(l => l.connectionId === connectionId && l.jiraProjectKey).map(l => l.projectId),
      linkedTicketCount: connectionId === "c1" ? 3 : 0,
    })),
    jiraDisconnect: vi.fn(async ({ connectionId }: { connectionId?: string }) => {
      state.connections = state.connections.filter(c => c.connectionId !== connectionId);
      for (const l of state.links) if (l.connectionId === connectionId) Object.assign(l, { connectionId: null, jiraProjectKey: null });
      return { ok: true, connectionId };
    }),
    jiraSyncNow: vi.fn(async () => ({ ok: false, pushed: 2, pulled: 1, errors: ["DEMO-9 refused"], errorCount: 1, error: "DEMO-9 refused" })),
  };
  return { door: door as unknown as JiraBoardDoor & typeof door, state };
}

function link(projectId: string, projectName: string, connectionId: string | null, key: string | null, name: string | null) {
  return {
    projectId, projectName, connectionId, connectionLabel: null, siteUrl: null, email: null, accountName: null,
    authState: connectionId ? "ok" : null, tokenRejected: false, jiraProjectKey: key, jiraProjectName: name,
    statusMapping: {}, statusMappingErrors: [], lastSyncAt: null, lastError: null,
    pushedCount: 0, pulledCount: 0, linkedCount: 0, sharedJiraProjectWarning: false, sharedWithProjectIds: [],
  };
}
