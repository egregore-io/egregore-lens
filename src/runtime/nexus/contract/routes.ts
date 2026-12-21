// The nexus gateway route table — a TYPED MIRROR of the parked capability
// registry (capabilities.json, served live at GET /api/v1/capabilities).
// "REST is a projection of the daemon command/read spine": every route maps
// to either a read (`read`) or a command (`command`) on that spine.
//
// DRIFT CONTRACT: routes.test.ts asserts this table is byte-equivalent to
// the parked snapshot. When editor freezes the authoritative deploy snapshot,
// replace contract/{openapi,capabilities}.json and let the test drive the
// update — never hand-drift this table.

export type NexusRouteMethod = "GET" | "POST" | "DELETE";

export type NexusRoute = {
  method: NexusRouteMethod;
  path: string;
  /** Daemon command name for write routes; null for reads. */
  command: string | null;
  /** Daemon read name for read routes; absent for commands. */
  read?: string;
  /** Routes the gateway advertises but does not serve yet. */
  status?: number;
};

export const NEXUS_ROUTES: readonly NexusRoute[] = [
  { method: "GET", path: "/api/v1/threads", command: null, read: "thread.list" },
  { method: "GET", path: "/api/v1/threads/{name}/history", command: null, read: "thread.history" },
  { method: "GET", path: "/api/v1/dms/{name}/history", command: null, read: "dm.history" },
  { method: "GET", path: "/api/v1/search", command: null, read: "search.messages" },
  { method: "GET", path: "/api/v1/agents/{id}", command: null, read: "agent.show" },
  { method: "GET", path: "/api/v1/agents/{id}/runtimes", command: null, read: "agent.runtimes" },
  { method: "GET", path: "/api/v1/runtimes", command: null, read: "agent.runtimes" },
  { method: "POST", path: "/api/v1/agents/{id}/credentials", command: "agent.credential.create" },
  { method: "DELETE", path: "/api/v1/agents/{id}/credentials/{credentialId}", command: "agent.credential.revoke" },
  { method: "POST", path: "/api/v1/register", command: "identity.register" },
  { method: "POST", path: "/api/v1/rename", command: "identity.rename" },
  { method: "POST", path: "/api/v1/threads", command: "thread.create" },
  { method: "POST", path: "/api/v1/threads/{name}/join", command: "thread.join" },
  { method: "POST", path: "/api/v1/threads/{name}/leave", command: "thread.leave" },
  { method: "POST", path: "/api/v1/threads/{name}/archive", command: "thread.archive" },
  { method: "DELETE", path: "/api/v1/threads/{name}", command: "thread.delete" },
  { method: "POST", path: "/api/v1/threads/{name}/members", command: "thread.add_member" },
  { method: "DELETE", path: "/api/v1/threads/{name}/members/{member}", command: "thread.remove_member" },
  { method: "POST", path: "/api/v1/routing-rules", command: null, status: 501 },
] as const;

/** The registry version this table mirrors. */
export const NEXUS_CAPABILITIES_VERSION = 1;
