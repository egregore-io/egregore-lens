import {
  LENS_ACTION_ITEMS_REFRESH_EVENT,
  LENS_PROJECTS_REFRESH_EVENT,
} from "@/lib/protocol";
import {
  lensRuntimeVisit,
  lensRuntimeVisitFor,
  type CommentEntry,
  type LensRuntimeContract,
  type RefLookupResult,
} from "@/runtime";
import { referenceKind } from "../references";
import { onReferenceDataInvalidate, onReferenceDataResetForTests } from "./referenceData";

export type DiscussionReference = Readonly<{
  ownerKind: "task" | "decision";
  ownerId: string;
  ownerRef: string;
  ownerTitle: string;
  projectId: string | null;
  threadId: string;
  threadRef: string;
  threadTitle: string | null;
  /** The ticket's assignee id (its owner), for sending a reply; `null`: unassigned or a decision. */
  assigneeId?: string | null;
  /** The decision's recorded asker, for sending a reply; `null`: none or a ticket. */
  decisionAsker?: { kind: string; id: string } | null;
}>;

// Opaque ids and aliases both belong to the runtime installation that supplied them.
const visits = new WeakMap<DiscussionReference, number>();
const runtimes = new WeakMap<DiscussionReference, LensRuntimeContract>();

// Share owner (T-*/D-*) lookups across sibling TH-* discussion chips within one
// runtime visit (short TTL) so a DM with dozens of TH-* chips on the same tasks
// doesn't issue duplicate `projects.ref_lookup` calls for the same owner.
// Invalidate immediately on board/project refresh or reference cache reset so
// deleted or updated owners are never served from a stale promise.
const OWNER_CACHE_TTL_MS = 60_000;
const OWNER_CACHE_MAX = 256;
type OwnerLookupEntry = { at: number; promise: Promise<RefLookupResult | null> };
type OwnerCacheBucket = { epoch: number; entries: Map<string, OwnerLookupEntry> };
const ownerLookupCache = new WeakMap<LensRuntimeContract, OwnerCacheBucket>();
let ownerCacheEpoch = 0;
let ownerRefreshListening = false;

function invalidateOwnerLookupCache(): void {
  ownerCacheEpoch += 1;
}

onReferenceDataInvalidate((prefixes) => {
  if (prefixes.some((p) => "ref:discussion:".startsWith(p) || p.startsWith("ref:discussion:"))) {
    invalidateOwnerLookupCache();
  }
});
onReferenceDataResetForTests(invalidateOwnerLookupCache);

function listenForOwnerChanges(): void {
  if (ownerRefreshListening || typeof window === "undefined") return;
  ownerRefreshListening = true;
  window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, invalidateOwnerLookupCache);
  window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, invalidateOwnerLookupCache);
}

function lookupOwnerCached(
  runtime: LensRuntimeContract,
  visit: number,
  ownerRef: string,
  fresh = false,
): Promise<RefLookupResult | null> {
  listenForOwnerChanges();
  if (fresh) {
    return runtime.projects.lookupRef(ownerRef).catch(() => null);
  }
  const epoch = ownerCacheEpoch;
  let bucket = ownerLookupCache.get(runtime);
  if (!bucket || bucket.epoch !== epoch) {
    bucket = { epoch, entries: new Map() };
    ownerLookupCache.set(runtime, bucket);
  }
  const cache = bucket.entries;
  const key = `${visit}\0${ownerRef}`;
  const existing = cache.get(key);
  const now = Date.now();
  if (existing && now - existing.at <= OWNER_CACHE_TTL_MS) {
    return existing.promise;
  }
  const promise = runtime.projects.lookupRef(ownerRef).catch(() => {
    // Do not poison cache on transient transport failure.
    if (cache.get(key)?.promise === promise) cache.delete(key);
    return null;
  });
  cache.set(key, { at: now, promise });
  while (cache.size > OWNER_CACHE_MAX) {
    cache.delete(cache.keys().next().value as string);
  }
  return promise;
}

export function isCurrentDiscussion(target: DiscussionReference): boolean {
  return visits.get(target) === lensRuntimeVisit();
}

export function discussionRuntime(target: DiscussionReference): LensRuntimeContract | null {
  return runtimes.get(target) ?? null;
}

function current(visit: number, signal?: AbortSignal): boolean {
  return !signal?.aborted && visit === lensRuntimeVisit();
}

function onlyRecord(found: RefLookupResult, key: "thread" | "task" | "decision"): boolean {
  const fields = ["thread", "task", "decision", "track", "comment"] as const;
  return fields.every((field) => field === key || found[field] == null);
}

/** Resolve the written thread first, then independently check its subject against the current owner. */
export async function loadDiscussionReference(
  written: string,
  runtime: LensRuntimeContract | null | undefined,
  signal?: AbortSignal,
  options?: { fresh?: boolean },
): Promise<DiscussionReference | null> {
  const grammar = referenceKind("discussion");
  if (signal?.aborted || grammar?.exact(written)?.text !== written) return null;
  const visit = lensRuntimeVisitFor(runtime);
  if (!runtime || visit === null) return null;
  const slash = written.indexOf("/");
  const threadRef = written.slice(slash + 1);
  try {
    const { projects } = runtime;
    const found = await projects.lookupRef(threadRef);
    if (!current(visit, signal) || found?.ref !== threadRef || found.kind !== "comment_thread" || !onlyRecord(found, "thread")) return null;

    const thread = found.thread;
    if (!thread || thread.ref !== threadRef || !thread.id || !thread.subject_key || !thread.subject_ref) return null;
    const { subject_kind: kind, subject_key: ownerId, subject_ref: ownerRef, subject } = thread;
    if ((kind !== "task" && kind !== "decision") || subject?.kind !== kind || subject.v !== 1) return null;
    const subjectId = subject.kind === "task" ? subject.taskId : subject.kind === "decision" ? subject.decisionId : null;
    if (subjectId !== ownerId || !ownerRef.startsWith(kind === "task" ? "T-" : "D-")) return null;
    const compound = `${ownerRef}/${threadRef}`;
    if (grammar.exact(compound)?.text !== compound) return null;
    if (slash >= 0 && written.slice(0, slash) !== ownerRef) return null;

    const owner = await lookupOwnerCached(runtime, visit, ownerRef, Boolean(options?.fresh));
    if (!current(visit, signal) || owner?.ref !== ownerRef || owner.kind !== kind || !onlyRecord(owner, kind)) return null;
    const record = owner[kind];
    if (!record || record.id !== ownerId || record.ref !== ownerRef) return null;
    const projectId = kind === "task" ? owner.task?.egregoreProjectId : owner.decision?.project_id;
    const assigneeId = kind === "task" ? owner.task?.assignee?.id?.trim() || null : null;
    const asker = kind === "decision" ? owner.decision?.asker ?? null : null;
    const target = Object.freeze({
      ownerKind: kind, ownerId, ownerRef, ownerTitle: record.title, projectId: projectId || null,
      threadId: thread.id, threadRef, threadTitle: thread.title,
      assigneeId, decisionAsker: asker ? { kind: asker.kind, id: asker.id } : null,
    });
    visits.set(target, visit);
    runtimes.set(target, runtime);
    return target;
  } catch {
    return null;
  }
}

export type DiscussionRecent =
  /** `entries`: the newest authored comments, oldest first (at most two).
   * `replies`: authored comments after the opening post; `null` when not every page could be read. */
  | { status: "entries"; entries: CommentEntry[]; replies: number | null }
  | { status: "empty" }
  | { status: "unavailable" };

const RECENT_PAGE = 50;
const RECENT_MAX_PAGES = 40;

/** The scoped entries reader returns the newest page oldest first. System
 * (lifecycle) rows are neither shown nor counted; any other unknown row makes
 * the read unavailable rather than guessed. */
export async function loadDiscussionRecent(target: DiscussionReference, signal?: AbortSignal): Promise<DiscussionRecent> {
  const visit = visits.get(target);
  const runtime = runtimes.get(target);
  if (visit === undefined || !runtime || !current(visit, signal)) return { status: "unavailable" };
  try {
    const { comments } = runtime;
    const newestFirst: CommentEntry[] = [];
    let before: number | undefined;
    for (let pages = 0; ; pages++) {
      if (pages >= RECENT_MAX_PAGES) {
        // Too long to count here: show what was read, and no count.
        return newestFirst.length ? { status: "entries", entries: newestFirst.slice(0, 2).reverse(), replies: null } : { status: "unavailable" };
      }
      const page = await comments.listEntries(target.threadId, { limit: RECENT_PAGE, ...(before === undefined ? {} : { before }) });
      if (!current(visit, signal) || page?.thread_id !== target.threadId || !Array.isArray(page.entries)) return { status: "unavailable" };
      for (let i = page.entries.length - 1; i >= 0; i--) {
        const row = page.entries[i];
        if (row.thread_id !== target.threadId || row.ref !== `${target.threadRef}#${row.number}`) return { status: "unavailable" };
        if (row.kind === "note" || row.kind === "ask" || row.kind === "reply") newestFirst.push(row);
        else if (row.kind !== "system") return { status: "unavailable" };
      }
      const cursor = page.before;
      if (cursor === null) break;
      if (!Number.isSafeInteger(cursor) || cursor < 1 || (before !== undefined && cursor >= before)) return { status: "unavailable" };
      before = cursor;
    }
    if (!newestFirst.length) return { status: "empty" };
    return { status: "entries", entries: newestFirst.slice(0, 2).reverse(), replies: newestFirst.length - 1 };
  } catch {
    return { status: "unavailable" };
  }
}

export type DiscussionThreadState = Readonly<{ state: "open" | "closed"; closedReason: string | null }>;

/** The referenced thread's own open/closed state, read fresh; `null` when it cannot be read here. */
export async function loadDiscussionThreadState(target: DiscussionReference, signal?: AbortSignal): Promise<DiscussionThreadState | null> {
  const visit = visits.get(target);
  const runtime = runtimes.get(target);
  if (visit === undefined || !runtime || !current(visit, signal)) return null;
  try {
    const found = await runtime.projects.lookupRef(target.threadRef);
    const thread = found?.thread;
    if (!current(visit, signal) || found?.kind !== "comment_thread" || !thread || thread.id !== target.threadId || thread.ref !== target.threadRef) return null;
    if (thread.state !== "open" && thread.state !== "closed") return null;
    return { state: thread.state, closedReason: thread.closed_reason ?? null };
  } catch {
    return null;
  }
}
