// Lives with the Nerve Center (extension UI may not import feature modules);
// src/ui/features/projects/rail/projectNerveIndex.ts re-exports it for the bar.
//
// The project bar's Nerve Center band (C-016 to C-018): the project's document
// kinds with their page counts and, for the open kind, its page titles. Read
// with the same reader the Nerve Center tab uses (one list per kind).
// Iteration 6 (C-017): the same pages grouped by Nerve Center section
// (Briefs, Reports, Plans, Designs, Runbooks, Contracts), for the bar and the
// Nerve Center home. The sections come from the project's sections.json, so
// every visible section shows (0 when it has no pages) and a hidden one does
// not; without that file the seeded six stand in.
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { LENS_COMMENT_THREADS_REFRESH_EVENT, LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { missedEvents } from "@/runtime/lanes/laneChannel";
import { listProjectDocs, type ProjectDocSummary } from "@/ui/extensions/host";
import {
  PROJECT_WIKI_KINDS,
  flattenNerveDocs,
  groupNerveDocsBySection,
  sortProjectDocs,
  type ProjectWikiKind,
} from "./projectWikiModel";
import { NERVE_SECTION_IDS, nerveSectionLabel } from "./sections";

export type NerveKindIndex = Readonly<{
  kind: ProjectWikiKind;
  label: string;
  failed?: boolean;
  /** Null while unread or when the read failed. */
  docs: readonly ProjectDocSummary[] | null;
}>;

/** One Nerve Center section with its pages, newest first. */
export type NerveSectionIndex = Readonly<{
  /** A seeded section id (`specs` shows as "Designs") or a project's own. */
  id: string;
  label: string;
  /** Null until every kind is read (or when a read failed). */
  docs: readonly ProjectDocSummary[] | null;
}>;

export type ProjectNerveIndex = Readonly<{
  kinds: readonly NerveKindIndex[];
  /** Pages across every kind, or null until every kind is read. */
  total: number | null;
  /** True once a read finished with a kind it could not read (the home says so and offers Refresh). */
  failed?: boolean;
  /**
   * The project's visible sections in their order (present with no pages),
   * then any section a page names that is not listed. Pages are grouped by
   * `nerveSectionOfDoc`. Always set by `useProjectNerveIndex`; optional only so
   * hand-built indexes (tests) stay valid.
   */
  sections?: readonly NerveSectionIndex[];
}>;

/** A section as the project's sections.json lists it (A2's `readProjectSections`). */
export type NerveSectionRecordLike = Readonly<{ id: string; label: string; hidden?: boolean }>;

const LABELS: Record<ProjectWikiKind, string> = { reports: "Reports", plans: "Plans", docs: "Docs" };
/** order: what was reported first, then plans, then the reference docs. */
export const NERVE_KIND_ORDER: readonly ProjectWikiKind[] = ["reports", "plans", "docs"];

function listedSections(records: readonly NerveSectionRecordLike[] | null | undefined): NerveSectionRecordLike[] {
  if (records?.length) return records.filter((record) => !record.hidden);
  return NERVE_SECTION_IDS.map((id) => ({ id, label: nerveSectionLabel(id) }));
}

function emptySections(records?: readonly NerveSectionRecordLike[] | null): NerveSectionIndex[] {
  return listedSections(records).map(({ id, label }) => ({ id, label, docs: null }));
}

function emptyIndex(): ProjectNerveIndex {
  return {
    kinds: NERVE_KIND_ORDER.map((kind) => ({ kind, label: LABELS[kind], docs: null })),
    total: null,
    sections: emptySections(),
  };
}

/**
 * Groups read kinds into sections; every section stays unread until every kind
 * is read. `records` is the project's section list: its visible sections show
 * in its order and labels, each even with no pages; a hidden one (and its
 * pages) is left out. Without records, the seeded six.
 */
export function nerveSectionsOf(
  kinds: readonly NerveKindIndex[],
  records?: readonly NerveSectionRecordLike[] | null,
): NerveSectionIndex[] {
  if (!kinds.every((entry) => entry.docs)) return emptySections(records);
  const listed = listedSections(records);
  const labels = new Map(listed.map((record) => [record.id, record.label]));
  const hidden = new Set((records ?? []).filter((record) => record.hidden).map((record) => record.id));
  const groups = groupNerveDocsBySection(
    flattenNerveDocs(kinds.map((entry) => entry.docs)),
    listed.map((record) => record.id),
  );
  return [...groups.entries()]
    .filter(([id]) => !hidden.has(id))
    .map(([id, docs]) => ({ id, label: labels.get(id) ?? nerveSectionLabel(id), docs }));
}

export function nerveKindLabel(kind: ProjectWikiKind): string {
  return LABELS[kind];
}

const unread = emptyIndex();
type Entry = {
  value: ProjectNerveIndex;
  dirty: Set<ProjectWikiKind>;
  pending: Map<ProjectWikiKind, symbol>;
  listeners: Map<() => void, ProjectWikiKind | undefined>;
};
const projects = new Map<string, Entry>();

// The projection contains summaries only. Never evict an observer's current
// snapshot, and never let a completion from an old project visit fill a new one.
function subscribe(projectId: string, notify: () => void, only?: ProjectWikiKind) {
  let entry = projects.get(projectId);
  if (!entry) {
    entry = { value: unread, dirty: new Set(PROJECT_WIKI_KINDS), pending: new Map(), listeners: new Map() };
  }
  projects.delete(projectId);
  projects.set(projectId, entry);
  entry.listeners.set(notify, only);
  readDirty(projectId, entry);
  return () => {
    entry.listeners.delete(notify);
    for (const [key, item] of projects) {
      if (projects.size <= 16) break;
      if (!item.listeners.size) projects.delete(key);
    }
  };
}

function readDirty(projectId: string, entry: Entry) {
  if (!entry.listeners.size) return;
  for (const kind of entry.dirty) {
    if (![...entry.listeners.values()].some(watched => !watched || watched === kind)) continue;
    entry.dirty.delete(kind);
    const request = Symbol();
    entry.pending.set(kind, request);
    void Promise.resolve().then(() => listProjectDocs(projectId, kind)).then(result => {
      if ((result.project_id && result.project_id !== projectId) || (result.kind && result.kind !== kind)) {
        throw new Error("Page list returned a different project or folder.");
      }
      return sortProjectDocs(kind, result.docs ?? []);
    }).catch(() => null).then(docs => {
      if (projects.get(projectId) !== entry || entry.pending.get(kind) !== request) return;
      entry.pending.delete(kind);
      const kinds = entry.value.kinds.map(item => item.kind === kind ? { ...item, docs: docs ?? item.docs, failed: docs === null } : item);
      const total = kinds.every(item => item.docs)
        ? kinds.reduce((sum, item) => sum + (item.docs?.length ?? 0), 0)
        : null;
      entry.value = { kinds, total, failed: kinds.some(item => item.failed) && !entry.pending.size };
      if (!docs) entry.dirty.add(kind);
      entry.listeners.forEach((_, listener) => listener());
    });
  }
}

export function refreshNerveIndex(projectId: string, kinds: readonly ProjectWikiKind[] = PROJECT_WIKI_KINDS) {
  const entry = projects.get(projectId);
  if (!entry) return;
  for (const kind of kinds) {
    entry.pending.delete(kind);
    entry.dirty.add(kind);
  }
  readDirty(projectId, entry);
}

// Listen even between visits. A change while a project is hidden marks only
// its affected folders dirty. Reopening paints the prior snapshot immediately.
function changed(event: Event) {
  const detail = (event as CustomEvent).detail ?? {};
  const id = detail.id ?? detail.project_id;
  const kinds = PROJECT_WIKI_KINDS.filter(kind => kind === detail.doc_kind || kind === detail.source_kind);
  const foldersChanged = detail.resource_added || detail.resource_removed || detail.resource_updated;
  const fullRefresh = Boolean(missedEvents(detail) || detail.sections);
  if (!kinds.length && !foldersChanged && !fullRefresh && !detail.commit && !detail.page_saved &&
      Object.keys(detail).some(key => key !== "id" && key !== "project_id")) return;
  for (const key of projects.keys()) {
    if (id && id !== key) continue;
    refreshNerveIndex(key, kinds.length ? kinds : foldersChanged ? ["reports"] : PROJECT_WIKI_KINDS);
  }
}
function ownerChanged(event: Event) {
  const detail = (event as CustomEvent).detail;
  if (detail?.change !== "file_owner_changed" || !detail.subjectKey) return;
  for (const [project, entry] of projects) {
    const kinds = entry.value.kinds.filter(row => row.docs?.some(doc => doc.path === detail.subjectKey));
    if (kinds.length) refreshNerveIndex(project, kinds.map(row => row.kind));
  }
}
if (typeof window !== "undefined") {
  window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, changed);
  window.addEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, ownerChanged);
}
if (import.meta.hot) import.meta.hot.dispose(() => {
  window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, changed);
  window.removeEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, ownerChanged);
});

export function resetNerveIndexForTests() {
  projects.clear();
}

export function useProjectNerveIndex(
  projectId: string | null,
  revision = 0,
  sections?: readonly NerveSectionRecordLike[],
  only?: ProjectWikiKind,
): ProjectNerveIndex {
  const watch = useCallback((notify: () => void) => projectId ? subscribe(projectId, notify, only) : () => {}, [projectId, only]);
  const snapshot = useSyncExternalStore(watch, () => projectId ? projects.get(projectId)?.value ?? unread : unread);
  const last = useRef(revision);
  useEffect(() => {
    if (projectId && revision !== last.current) refreshNerveIndex(projectId, only ? [only] : undefined);
    last.current = revision;
  }, [projectId, revision, only]);
  return useMemo(() => sections ? { ...snapshot, sections: nerveSectionsOf(snapshot.kinds, sections) } : snapshot,
    [snapshot, sections]);
}
