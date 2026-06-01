import type { ProjectMeta, SessionMeta } from "@/ports";

export interface SessionGroup {
  id: string;
  name: string;
  sessions: SessionMeta[];
}

export interface SessionTreeNode {
  session: SessionMeta;
  children: SessionTreeNode[];
}

export function groupByProvider(sessions: SessionMeta[]): SessionGroup[] {
  const groups = new Map<string, SessionGroup>();
  for (const s of sessions) {
    const id = s.provider || "unknown";
    if (!groups.has(id)) {
      groups.set(id, { id, name: prettyProvider(id), sessions: [] });
    }
    groups.get(id)!.sessions.push(s);
  }
  return Array.from(groups.values()).sort((a, b) => {
    const ma = Math.max(...a.sessions.map((s) => s.updated_at), 0);
    const mb = Math.max(...b.sessions.map((s) => s.updated_at), 0);
    return mb - ma;
  });
}

export function isPlaceholderSessionTitle(title: string): boolean {
  const normalized = title.trim();
  return (
    normalized === "" ||
    normalized === "New session" ||
    normalized.startsWith("session ")
  );
}

export function prettyProvider(id: string): string {
  const head = id.split(":")[0] ?? id;
  return head.replace(/-oauth$/, "").replace(/-/g, " ");
}

export function normalizeProjectName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

export function findProjectByName(projects: ProjectMeta[], name: string) {
  const normalized = normalizeProjectName(name).toLocaleLowerCase();
  return projects.find(
    (project) => normalizeProjectName(project.name).toLocaleLowerCase() === normalized,
  );
}

export function projectFolderResourceInput(projectName: string, folderPath: string) {
  const normalizedPath = folderPath.trim().replace(/\/+$/, "") || folderPath.trim();
  if (!normalizedPath) return null;
  const pathParts = normalizedPath.split("/").filter(Boolean);
  const label = pathParts[pathParts.length - 1] || projectName;
  return {
    kind: "folder",
    label,
    uri: normalizedPath.startsWith("/") ? `file://${normalizedPath}` : normalizedPath,
    path: normalizedPath,
    external_source: null,
    external_id: null,
    role: "supporting",
    trust_level: "ask",
    metadata: {},
  };
}

export function upsertProject(projects: ProjectMeta[], project: ProjectMeta) {
  const byId = new Map(projects.map((item) => [item.id, item]));
  byId.set(project.id, project);
  return Array.from(byId.values()).sort((a, b) => {
    if (b.updated_at !== a.updated_at) return b.updated_at - a.updated_at;
    return a.name.localeCompare(b.name);
  });
}

export function traceProjectsRail(
  message: string,
  details?: Record<string, unknown>,
): void {
  const debugWindow = window as typeof window & {
    __lensDevTrace?: (level: string, message: string, details?: unknown) => void;
  };
  debugWindow.__lensDevTrace?.("projects", message, details);
  console.info(`[lens-projects] ${message}`, details ?? {});
}

export function buildSessionTree(sessions: SessionMeta[]): SessionTreeNode[] {
  const nodes = new Map<string, SessionTreeNode>();
  for (const session of sessions) {
    nodes.set(session.id, { session, children: [] });
  }

  const roots: SessionTreeNode[] = [];
  for (const node of nodes.values()) {
    const parentId = node.session.parent_id;
    const parent = parentId ? nodes.get(parentId) : undefined;
    if (parent && !isPrimaryContinuationSession(node.session)) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  sortSessionTree(roots);
  return roots;
}

function sortSessionTree(nodes: SessionTreeNode[]) {
  for (const node of nodes) sortSessionTree(node.children);
  nodes.sort((a, b) => latestSessionTreeTimestamp(b) - latestSessionTreeTimestamp(a));
}

function latestSessionTreeTimestamp(node: SessionTreeNode): number {
  return Math.max(
    node.session.updated_at,
    ...node.children.map((child) => latestSessionTreeTimestamp(child)),
  );
}

export function isAuxiliarySession(session: SessionMeta): boolean {
  return session.branch_kind === "auxiliary";
}

function forkRefString(session: SessionMeta, key: string): string {
  const value = session.fork_ref?.[key];
  return typeof value === "string" ? value : "";
}

export function isPrimaryContinuationSession(session: SessionMeta): boolean {
  if (!session.parent_id || isAuxiliarySession(session)) return false;
  const kind = forkRefString(session, "kind").toLowerCase();
  if (kind === "edit_rerun" || kind === "undo") return true;
  const reason = forkRefString(session, "reason").toLowerCase();
  return reason.includes("edit rerun") || reason.includes("undo branch");
}

export function collectAncestorSessionIds(
  sessions: SessionMeta[],
  activeSessionId: string | null,
): Set<string> {
  const ancestors = new Set<string>();
  if (!activeSessionId) return ancestors;
  const byId = new Map(sessions.map((session) => [session.id, session]));
  let cursor = byId.get(activeSessionId);
  const seen = new Set<string>();
  while (cursor?.parent_id && !seen.has(cursor.parent_id)) {
    seen.add(cursor.parent_id);
    ancestors.add(cursor.parent_id);
    cursor = byId.get(cursor.parent_id);
  }
  return ancestors;
}

export function formatRelative(ms: number): string {
  if (!ms) return "--";
  const diff = Date.now() - ms;
  if (diff < 60_000) return "now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d`;
  return new Date(ms).toLocaleDateString();
}
