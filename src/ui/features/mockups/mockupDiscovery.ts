import { readExperimentalSettings } from "@/stores/workbench/appChrome/experimentalSettings";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { FileTreeNode } from "@/lib/types";
import type { ProjectActionItemsSource } from "@/ports/extensions/ProjectIntegrationPort";
import { useLensRuntimeOptional } from "@/runtime";
import {
  ensureProjectSurfaceLinks,
  getProjectLinksVersion,
  getTicketByIdOrRef,
  subscribeProjectLinks,
  upsertTicketEntities,
} from "@/stores/entities/boardEntityStore";
import type { ActionItemDocument, PersistedActionItem, ProjectMeta, ProjectResource } from "@/runtime/types/projects";
import {
  deriveMockupState,
  normalizeMockupPath,
  approvalForTicket,
  runApprovalDecisions,
  ticketMockupLinks,
  sameMockupFamily,
  type MockupApprovalRecord,
  type MockupReviewState,
} from "./mockupApproval";
import { mockupFolder, mockupName } from "./mockupHeader";
import { isMockupPath } from "./mockupPaths";
import { parseMockupVersionStem, type ParsedMockupVersion } from "./mockupVersions";

export type MockupCatalogEntry = Readonly<{
  id: string;
  name: string;
  path: string;
  folder: string;
  relativePath: string;
  versionLabel: string;
  versionCount: number;
  siblingPaths: readonly string[];
  ticket: PersistedActionItem | null;
  approval: MockupApprovalRecord | null;
  state: MockupReviewState;
  /** C47 R6: a run's approved decisions, verified against current scopes by the pane. */
  runApprovals?: readonly { root: string; revision: string; hash: string }[];
}>;

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "target",
  ".next",
  "coverage",
  "__pycache__",
  ".venv",
]);

const STATE_ORDER: Record<MockupReviewState, number> = {
  "in-review": 0,
  approved: 1,
  superseded: 2,
};

function basenameOf(filePath: string): string {
  return filePath.split(/[\\/]/).pop() ?? filePath;
}

function parentDirOf(normalizedPath: string): string {
  const index = normalizedPath.lastIndexOf("/");
  if (index < 0) return "";
  return index === 0 ? "/" : normalizedPath.slice(0, index);
}

function isHtmlPath(filePath: string): boolean {
  return /\.html?$/i.test(filePath);
}

function ticketMockupPaths(ticket: PersistedActionItem): string[] {
  if (ticket.boardLinks !== undefined) return ticketMockupLinks(ticket).map(link => link.toRef.trim()).filter(isHtmlPath);
  const paths: string[] = [];
  const approved = ticket.metadata?.mockup_approved_path;
  const linked = ticket.metadata?.mockup_path;
  if (typeof approved === "string" && approved.trim().length > 0 && isHtmlPath(approved.trim())) {
    paths.push(approved.trim());
  }
  if (typeof linked === "string" && linked.trim().length > 0 && isHtmlPath(linked.trim())) {
    paths.push(linked.trim());
  }
  return paths;
}

function computeRelativePath(filePath: string, rootPaths: readonly string[] | undefined): string {
  const normFile = normalizeMockupPath(filePath);
  if (rootPaths && rootPaths.length > 0) {
    const sortedRoots = [...rootPaths]
      .map(normalizeMockupPath)
      .filter((root) => root.length > 0)
      .sort((a, b) => b.length - a.length);
    for (const root of sortedRoots) {
      const prefix = root === "/" ? "/" : `${root}/`;
      if (normFile.startsWith(prefix)) {
        return normFile.slice(prefix.length);
      }
    }
  }
  const folder = mockupFolder(filePath);
  const base = basenameOf(normFile);
  return folder ? `${folder}/${base}` : base;
}

export function isProjectWorkspaceResource(resource: ProjectResource): boolean {
  return (
    (resource.kind === "repo" || resource.kind === "folder") &&
    resource.role !== "internal" &&
    resource.role !== "session_internal" &&
    resource.metadata?.lens_internal !== true &&
    typeof resource.path === "string" &&
    resource.path.trim().length > 0
  );
}

export function collectMockupFilesFromTree(
  root: FileTreeNode,
  // C47 R6: with the run reader off, a run's boards are listed as ordinary mock-ups.
  { runs = readExperimentalSettings().designRuns }: { runs?: boolean } = {},
): string[] {
  const results: string[] = [];
  const seen = new Set<string>();

  const walk = (node: FileTreeNode, ancestorInMockupFolder: boolean) => {
    if (!node.is_dir) {
      if (isHtmlPath(node.name) && (ancestorInMockupFolder || isMockupPath(node.path))) {
        const norm = normalizeMockupPath(node.path);
        if (!seen.has(norm)) {
          seen.add(norm);
          results.push(node.path);
        }
      }
      return;
    }
    if (SKIP_DIRS.has(node.name)) return;
    const children = node.children ?? [];
    // C47 R (6.2): a design run is listed once, by its manifest; its boards are not mock-ups of their own.
    const manifest = children.find((child) => !child.is_dir && child.name === "design-run.json");
    if (manifest && runs) {
      const norm = normalizeMockupPath(manifest.path);
      if (!seen.has(norm)) {
        seen.add(norm);
        results.push(manifest.path);
      }
      return;
    }
    const hasOwnerMarker = children.some((child) => !child.is_dir && child.name === ".mockup-owner");
    const isMockupDir = node.name === "mockups" || /.-mockups$/.test(node.name) || hasOwnerMarker;
    const nextInMockupFolder = ancestorInMockupFolder || isMockupDir;
    // a plain mock-up folder opens as one set of boards (derived at read time), so it is
    // listed once, by its folder's manifest path; no manifest is written. Subfolders list on their own.
    const page = runs
      ? children.find((child) => !child.is_dir && isHtmlPath(child.name) && (nextInMockupFolder || isMockupPath(child.path)))
      : undefined;
    if (page) {
      const folderPath = page.path.slice(0, page.path.length - page.name.length) + "design-run.json";
      const norm = normalizeMockupPath(folderPath);
      if (!seen.has(norm)) {
        seen.add(norm);
        results.push(folderPath);
      }
    }
    for (const child of children) {
      if (page && !child.is_dir) continue;
      walk(child, nextInMockupFolder);
    }
  };

  walk(root, false);
  return results;
}

export function buildProjectMockupCatalog(params: {
  files: readonly string[];
  tickets: readonly PersistedActionItem[];
  rootPaths?: readonly string[];
}): readonly MockupCatalogEntry[] {
  const uniquePaths = new Map<string, string>();
  const addPath = (rawPath: string) => {
    const trimmed = rawPath.trim();
    if (!trimmed || !(isHtmlPath(trimmed) || /(^|[\\/])design-run\.json$/.test(trimmed))) return;
    const norm = normalizeMockupPath(trimmed);
    if (!uniquePaths.has(norm)) {
      uniquePaths.set(norm, trimmed);
    }
  };

  for (const file of params.files) addPath(file);
  // a folder listed by its manifest path (a design run, or a plain folder read as one)
  // is one entry; its pages linked from tickets are not listed again on their own.
  const runFolders = new Set(
    params.files.filter((file) => /(^|[\\/])design-run\.json$/.test(file.trim()))
      .map((file) => parentDirOf(normalizeMockupPath(file.trim()))),
  );
  for (const ticket of params.tickets) {
    for (const ticketPath of ticketMockupPaths(ticket)) {
      if (runFolders.has(parentDirOf(normalizeMockupPath(ticketPath.trim())))) continue;
      addPath(ticketPath);
    }
  }

  type Candidate = {
    rawPath: string;
    normPath: string;
    baseName: string;
    parsed: ParsedMockupVersion | null;
  };

  const groups = new Map<string, Candidate[]>();
  for (const [normPath, rawPath] of uniquePaths.entries()) {
    const baseName = basenameOf(normPath);
    const parent = parentDirOf(normPath);
    const parsed = parseMockupVersionStem(baseName);
    const groupKey = parsed ? `${parent}::${parsed.stem}` : `single::${normPath}`;
    const list = groups.get(groupKey) ?? [];
    list.push({ rawPath, normPath, baseName, parsed });
    groups.set(groupKey, list);
  }

  const entries: MockupCatalogEntry[] = [];

  for (const group of groups.values()) {
    const isSiblingGroup = group.length > 1 && group[0]!.parsed !== null;
    if (isSiblingGroup) {
      group.sort(
        (a, b) =>
          a.parsed!.order - b.parsed!.order ||
          a.parsed!.suffix.localeCompare(b.parsed!.suffix) ||
          a.parsed!.edit - b.parsed!.edit ||
          a.baseName.localeCompare(b.baseName),
      );
    }
    // an edit sits under its version; the newest version (not an edit of it) leads the group.
    const primary = [...group].reverse().find((item) => !item.parsed?.edit) ?? group[group.length - 1]!;
    // A design run is named by its folder (its manifest is the one entry, C47 R).
    const name = isSiblingGroup ? primary.parsed!.stem
      : /(^|[\\/])design-run\.json$/.test(primary.rawPath) ? mockupFolder(primary.rawPath) : mockupName(primary.rawPath);
    const siblingPaths = group.map((item) => item.rawPath);
    const normSiblings = new Set(group.map((item) => item.normPath));

    const runRoot = /(^|[\\/])design-run\.json$/.test(primary.rawPath) ? primary.rawPath.replace(/[\\/]design-run\.json$/, "") : null;
    if (runRoot) {
      const decided = params.tickets
        .map((ticket) => ({ ticket, decisions: runApprovalDecisions(ticket, runRoot) }))
        .find((row) => row.decisions.length > 0);
      const approved = decided?.decisions.filter((d) => d.approved) ?? [];
      // a plain folder's approvals are on its pages (as a single page's are), not on scopes.
      const folderRoot = normalizeMockupPath(runRoot);
      const pageTickets = decided ? [] : params.tickets.filter((ticket) =>
        ticketMockupPaths(ticket).some((ticketPath) => parentDirOf(normalizeMockupPath(ticketPath)) === folderRoot));
      const pageApproval = pageTickets.flatMap((ticket) => ticketMockupPaths(ticket)
        .filter((ticketPath) => parentDirOf(normalizeMockupPath(ticketPath)) === folderRoot)
        .map((ticketPath) => ({ ticket, approval: approvalForTicket(ticket, ticketPath) }))
        .filter((row) => row.approval && parentDirOf(normalizeMockupPath(row.approval.path)) === folderRoot))[0] ?? null;
      entries.push({
        id: primary.normPath,
        name,
        path: primary.rawPath,
        folder: mockupFolder(primary.rawPath),
        // The folder, not its manifest file (a plain folder has none on disk).
        relativePath: computeRelativePath(primary.rawPath, params.rootPaths).replace(/[\\/]?design-run\.json$/, "") || mockupFolder(primary.rawPath),
        versionLabel: "",
        versionCount: 1,
        siblingPaths: [primary.rawPath],
        ticket: decided?.ticket ?? pageApproval?.ticket ?? pageTickets[0] ?? null,
        approval: pageApproval?.approval ?? null,
        state: approved.length || pageApproval ? "approved" : "in-review",
        runApprovals: approved.map((d) => ({ root: runRoot, revision: d.revision, hash: d.hash })),
      });
      continue;
    }
    const matchingTickets = params.tickets.filter((ticket) =>
      ticketMockupPaths(ticket).some(
        (ticketPath) =>
          normSiblings.has(normalizeMockupPath(ticketPath)) || sameMockupFamily(ticketPath, primary.rawPath),
      ),
    );
    const ticket =
      matchingTickets.find((candidate) => approvalForTicket(candidate, primary.rawPath) !== null) ??
      matchingTickets[0] ??
      null;
    const approval = ticket ? approvalForTicket(ticket, primary.rawPath) : null;
    const versionLabel = isSiblingGroup
      ? primary.parsed!.tag
      : approval && normalizeMockupPath(approval.path) === primary.normPath
        ? approval.version
        : "v1";
    const state = deriveMockupState({
      path: primary.rawPath,
      versionLabel,
      approval,
    });

    entries.push({
      id: primary.normPath,
      name,
      path: primary.rawPath,
      folder: mockupFolder(primary.rawPath),
      relativePath: computeRelativePath(primary.rawPath, params.rootPaths),
      versionLabel,
      versionCount: group.length,
      siblingPaths,
      ticket,
      approval,
      state,
    });
  }

  entries.sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.name.localeCompare(b.name));
  return entries;
}

export function filterMockupCatalog(
  entries: readonly MockupCatalogEntry[],
  query: string,
): readonly MockupCatalogEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return entries;
  return entries.filter((entry) => {
    if (entry.name.toLowerCase().includes(needle)) return true;
    if (entry.relativePath.toLowerCase().includes(needle)) return true;
    if (entry.folder.toLowerCase().includes(needle)) return true;
    if (entry.ticket?.ref && entry.ticket.ref.toLowerCase().includes(needle)) return true;
    if (entry.ticket?.title && entry.ticket.title.toLowerCase().includes(needle)) return true;
    return false;
  });
}

const EMPTY_DOCUMENTS: readonly ActionItemDocument[] = Object.freeze([]);
const MAX_CONCURRENT_ASSOCIATION_READS = 4;

type ListAssociationsFn = NonNullable<
  NonNullable<ReturnType<typeof useLensRuntimeOptional>>["actionItems"]
>["listAssociations"];

// Keyed by the runtime's `listAssociations` door so tests and runtime restarts
// stay isolated, while repeated mounts and single-ticket documentCount updates
// reuse already-fetched per-ticket documents instead of re-bursting all tickets.
// Clearing prior-visit entries when `visit` advances keeps memory bounded in
// long-lived desktop sessions.
const ticketDocsCache = new WeakMap<
  ListAssociationsFn,
  { visit: number; entries: Map<string, readonly ActionItemDocument[]> }
>();
const ticketDocsInFlight = new WeakMap<
  ListAssociationsFn,
  Map<string, Promise<readonly ActionItemDocument[] | null>>
>();

function cacheMapFor(fn: ListAssociationsFn, visit: number): Map<string, readonly ActionItemDocument[]> {
  let bucket = ticketDocsCache.get(fn);
  if (!bucket || bucket.visit !== visit) {
    bucket = { visit, entries: new Map() };
    ticketDocsCache.set(fn, bucket);
  }
  return bucket.entries;
}

function inFlightMapFor(
  fn: ListAssociationsFn,
): Map<string, Promise<readonly ActionItemDocument[] | null>> {
  let map = ticketDocsInFlight.get(fn);
  if (!map) {
    map = new Map();
    ticketDocsInFlight.set(fn, map);
  }
  return map;
}

function fetchTicketDocumentsDeduped(
  fn: ListAssociationsFn,
  visit: number,
  cacheKey: string,
  ticketId: string,
): Promise<readonly ActionItemDocument[] | null> {
  const cache = cacheMapFor(fn, visit);
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return Promise.resolve(cached);

  const inFlightKey = `${visit}:${cacheKey}`;
  const inFlight = inFlightMapFor(fn);
  const existing = inFlight.get(inFlightKey);
  if (existing) return existing;

  const promise = Promise.resolve()
    .then(() => fn(ticketId))
    .then(
      (res) => {
        const docs = Array.isArray(res?.documents) ? res.documents : EMPTY_DOCUMENTS;
        const currentBucket = ticketDocsCache.get(fn);
        if (currentBucket && currentBucket.visit === visit) {
          currentBucket.entries.set(cacheKey, docs);
        }
        return docs;
      },
      () => null,
    )
    .finally(() => {
      inFlight.delete(inFlightKey);
    });
  inFlight.set(inFlightKey, promise);
  return promise;
}

async function readTicketDocumentsBounded(
  fn: ListAssociationsFn,
  visit: number,
  tickets: readonly PersistedActionItem[],
  isCancelled: () => boolean,
): Promise<ActionItemDocument[]> {
  const cache = cacheMapFor(fn, visit);
  const perTicket: Array<readonly ActionItemDocument[] | null> = new Array(tickets.length).fill(null);
  const pendingIndices: number[] = [];

  for (let i = 0; i < tickets.length; i += 1) {
    const ticket = tickets[i];
    const cacheKey = `${ticket.id}:${ticket.documentCount ?? 0}`;
    const cached = cache.get(cacheKey);
    if (cached !== undefined) {
      perTicket[i] = cached;
    } else {
      pendingIndices.push(i);
    }
  }

  let cursor = 0;
  const workerCount = Math.min(MAX_CONCURRENT_ASSOCIATION_READS, pendingIndices.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (!isCancelled()) {
      const nextPos = cursor;
      cursor += 1;
      if (nextPos >= pendingIndices.length) return;
      const idx = pendingIndices[nextPos];
      const ticket = tickets[idx];
      const cacheKey = `${ticket.id}:${ticket.documentCount ?? 0}`;
      perTicket[idx] = await fetchTicketDocumentsDeduped(fn, visit, cacheKey, ticket.id);
    }
  });
  await Promise.all(workers);

  const combined: ActionItemDocument[] = [];
  for (const docs of perTicket) {
    if (docs && docs.length > 0) combined.push(...docs);
  }
  return combined;
}

/**
 * the files attached to these tickets on the board, read through the board's own
 * associations door (as the ticket's Documents section reads them), only for tickets the board
 * counts documents on. Cached per (visit, ticketId, documentCount), deduped in flight, and
 * bounded in concurrency so large boards never flood the Electron bridge invoke queue.
 */
export function useTicketDocuments(
  tickets: readonly PersistedActionItem[],
  visit: number | null,
  enabled: boolean,
): readonly ActionItemDocument[] {
  const listAssociations = useLensRuntimeOptional()?.actionItems?.listAssociations;
  const withDocuments = useMemo(() => tickets.filter((ticket) => (ticket.documentCount ?? 0) > 0), [tickets]);
  const key =
    enabled && visit !== null && typeof listAssociations === "function" && withDocuments.length > 0
      ? JSON.stringify([visit, withDocuments.map((ticket) => [ticket.id, ticket.documentCount])])
      : null;
  const latest = useRef(withDocuments);
  latest.current = withDocuments;
  const [read, setRead] = useState<{ key: string; documents: readonly ActionItemDocument[] } | null>(null);
  useEffect(() => {
    if (!key || visit === null || typeof listAssociations !== "function") return;
    let cancelled = false;
    void readTicketDocumentsBounded(
      listAssociations,
      visit,
      latest.current,
      () => cancelled,
    ).then((documents) => {
      if (cancelled) return;
      setRead({ key, documents });
    });
    return () => {
      cancelled = true;
    };
  }, [key, visit, listAssociations]);
  return read && read.key === key ? read.documents : EMPTY_DOCUMENTS;
}

import {
  getCachedMockupDiscovery,
  getCachedProjectsList,
  readProjectDetailCached,
  readProjectsListCached,
  seedMockupDiscoveryCache,
} from "@/stores/projects/projectReadCache";

const EMPTY_TICKETS: readonly PersistedActionItem[] = Object.freeze([]);
const readEmptyTickets = () => EMPTY_TICKETS;
const subscribeNever = () => () => {};

export function useProjectMockups(
  activeProjectId: string | null,
  visit: number | null,
  showTickets: boolean,
  ticketSource?: ProjectActionItemsSource,
) {
  const runtime = useLensRuntimeOptional();
  const projectsSource = runtime?.projects;
  const listProjects = projectsSource?.list;
  const getProject = projectsSource?.get;
  const readMockupsPath = projectsSource?.mockupsPath;
  const readTree = runtime?.workspace?.readTree;

  const [projects, setProjects] = useState<readonly ProjectMeta[]>(
    () => getCachedProjectsList(projectsSource) ?? [],
  );
  const [manualProjectId, setManualProjectId] = useState<string | null>(null);
  const cachedTickets = useSyncExternalStore(
    ticketSource?.subscribe ?? subscribeNever,
    ticketSource?.getSnapshot ?? readEmptyTickets,
    readEmptyTickets,
  );
  const rawTickets = showTickets ? cachedTickets : EMPTY_TICKETS;
  const selectedProjectId = manualProjectId ?? activeProjectId ?? projects[0]?.id ?? null;
  const hasLeanProjectTickets = useMemo(
    () =>
      Boolean(
        selectedProjectId &&
          rawTickets.some((item) => item.egregoreProjectId === selectedProjectId && item.lean),
      ),
    [rawTickets, selectedProjectId],
  );
  const subscribeLinks = useCallback(
    (listener: () => void) =>
      selectedProjectId ? subscribeProjectLinks(selectedProjectId, listener) : () => undefined,
    [selectedProjectId],
  );
  const linksVersion = useSyncExternalStore(subscribeLinks, getProjectLinksVersion, getProjectLinksVersion);
  useEffect(() => {
    if (!selectedProjectId || !hasLeanProjectTickets) return;
    upsertTicketEntities(rawTickets);
    void ensureProjectSurfaceLinks(
      selectedProjectId,
      "mockups",
      ["documented_by", "documents", "mockup", "approved_mockup"],
      runtime?.actionItems ?? null,
    );
  }, [selectedProjectId, hasLeanProjectTickets, rawTickets, runtime]);
  const tickets = useMemo(() => {
    void linksVersion;
    if (!hasLeanProjectTickets) return rawTickets;
    return rawTickets.map((item) => getTicketByIdOrRef(item.id) ?? item);
  }, [rawTickets, hasLeanProjectTickets, linksVersion]);
  const initialMockups = getCachedMockupDiscovery(projectsSource, selectedProjectId);
  const [files, setFiles] = useState<readonly string[]>(() => initialMockups?.files ?? []);
  const [rootPaths, setRootPaths] = useState<readonly string[]>(() => initialMockups?.rootPaths ?? []);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [reloadNonce, setReloadNonce] = useState(0);

  const refresh = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (ticketSource) void ticketSource.refresh().catch(() => undefined);
  }, [ticketSource, visit, reloadNonce]);

  useEffect(() => {
    if (!projectsSource || !listProjects) {
      setProjects([]);
      return;
    }
    let cancelled = false;
    void readProjectsListCached(projectsSource).then(({ projects: next }) => {
      if (!cancelled) setProjects(next);
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [listProjects, projectsSource, reloadNonce]);

  useEffect(() => {
    if (!selectedProjectId || !projectsSource || !getProject) {
      setFiles([]);
      setRootPaths([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    const cached = getCachedMockupDiscovery(projectsSource, selectedProjectId);
    if (cached) {
      setFiles(cached.files);
      setRootPaths(cached.rootPaths);
      setLoading(false);
    } else {
      setLoading(true);
    }
    setError("");
    // the project's own mock-ups folder is a built-in root: no resource registration needed.
    const builtInRoot = readMockupsPath
      ? readMockupsPath(selectedProjectId).then((result) => (result.exists ? result.path : null), () => null)
      : Promise.resolve(null);
    void Promise.all([readProjectDetailCached(projectsSource, selectedProjectId), builtInRoot])
      .then(async ([detail, projectMockupsRoot]) => {
        if (cancelled) return;
        const roots: string[] = [];
        const seenRoots = new Set<string>();
        if (projectMockupsRoot) {
          seenRoots.add(normalizeMockupPath(projectMockupsRoot));
          roots.push(projectMockupsRoot);
        }
        for (const resource of detail.resources) {
          if (!isProjectWorkspaceResource(resource) || !resource.path) continue;
          const norm = normalizeMockupPath(resource.path);
          if (!seenRoots.has(norm)) {
            seenRoots.add(norm);
            roots.push(resource.path);
          }
        }
        setRootPaths(roots);
        if (!readTree || roots.length === 0) {
          setFiles([]);
          seedMockupDiscoveryCache(projectsSource, selectedProjectId, { files: [], rootPaths: roots });
          setLoading(false);
          return;
        }
        const treeResults = await Promise.allSettled(roots.map((root) => readTree(root, { maxDepth: 4 })));
        if (cancelled) return;
        const collected: string[] = [];
        let firstError = "";
        let fulfilledCount = 0;
        for (const result of treeResults) {
          if (result.status === "fulfilled" && result.value.root) {
            fulfilledCount += 1;
            collected.push(...collectMockupFilesFromTree(result.value.root));
          } else if (result.status === "rejected" && !firstError) {
            firstError = result.reason instanceof Error ? result.reason.message : String(result.reason);
          }
        }
        setFiles(collected);
        if (fulfilledCount > 0 || !firstError) {
          seedMockupDiscoveryCache(projectsSource, selectedProjectId, { files: collected, rootPaths: roots });
        }
        if (fulfilledCount === 0 && firstError) {
          setError(firstError);
        }
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (!cached) {
          setFiles([]);
          setRootPaths([]);
        }
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedProjectId, projectsSource, getProject, readMockupsPath, readTree, reloadNonce]);

  const projectTickets = useMemo(
    () => (selectedProjectId ? tickets.filter((item) => item.egregoreProjectId === selectedProjectId) : tickets),
    [tickets, selectedProjectId],
  );

  const catalog = useMemo(
    () => buildProjectMockupCatalog({ files, tickets: projectTickets, rootPaths }),
    [files, projectTickets, rootPaths],
  );

  const selectedProjectName = useMemo(
    () => projects.find((project) => project.id === selectedProjectId)?.name,
    [projects, selectedProjectId],
  );

  return {
    projects,
    selectedProjectId,
    setSelectedProjectId: setManualProjectId,
    selectedProjectName,
    tickets,
    projectTickets,
    catalog,
    loading,
    error,
    refresh,
  };
}
