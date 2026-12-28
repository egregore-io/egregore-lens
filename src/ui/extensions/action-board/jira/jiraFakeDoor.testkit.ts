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
