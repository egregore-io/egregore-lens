import {
  LENS_ACTION_ITEMS_REFRESH_EVENT,
  LENS_PROJECTS_REFRESH_EVENT,
} from "@/lib/protocol";
import type { LensRuntimeContract, RefLookupResult } from "@/runtime";
import type { DiscussionOwner } from "../discussionOwners";
import { referenceKind } from "../references";
import type { DiscussionReference } from "./discussionReference";
import { onReferenceDataInvalidate, onReferenceDataResetForTests } from "./referenceData";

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

export function onlyRecord(found: RefLookupResult, key: "thread" | "task" | "decision"): boolean {
  const fields = ["thread", "task", "decision", "track", "comment"] as const;
  return fields.every((field) => field === key || found[field] == null);
}

/** Tickets and decisions: the Board says what they are now, and opens their discussions. */
export const boardDiscussions: DiscussionOwner = {
  async find(thread, { runtime, visit, fresh, current }) {
    const { subject_kind: kind, subject_key: ownerId, subject_ref: ownerRef, subject } = thread;
    if ((kind !== "task" && kind !== "decision") || !ownerRef || (subject as { v?: unknown }).v !== 1) return null;
    const subjectId = subject.kind === "task" ? subject.taskId : subject.kind === "decision" ? subject.decisionId : null;
    if (subjectId !== ownerId || !ownerRef.startsWith(kind === "task" ? "T-" : "D-")) return null;
    const compound = `${ownerRef}/${thread.ref}`;
    if (referenceKind("discussion")?.exact(compound)?.text !== compound) return null;
    const owner = await lookupOwnerCached(runtime, visit, ownerRef, fresh);
    if (!current() || owner?.ref !== ownerRef || owner.kind !== kind || !onlyRecord(owner, kind)) return null;
    const record = owner[kind];
    if (!record || record.id !== ownerId || record.ref !== ownerRef) return null;
    const projectId = kind === "task" ? owner.task?.egregoreProjectId : owner.decision?.project_id;
    const asker = kind === "decision" ? owner.decision?.asker ?? null : null;
    const shown: Omit<DiscussionReference, "ownerKind" | "ownerId" | "threadId" | "threadRef"> = {
      ownerRef, ownerTitle: record.title, projectId: projectId || null, threadTitle: thread.title,
      assigneeId: kind === "task" ? owner.task?.assignee?.id?.trim() || null : null,
      decisionAsker: asker ? { kind: asker.kind, id: asker.id } : null,
    };
    return shown;
  },
  peek: (target) => target as DiscussionReference,
  async open(target, layout, current) {
    const { ownerRef, threadRef } = target;
    const { openTaskDiscussionSide, requestDiscussionReselection } = await import("@/plugin/taskDiscussionSideOpen");
    if (!current()) return false;
    if (target.ownerKind === "task") {
      try {
        openTaskDiscussionSide(layout, "lens.action-board", "action-board-task", { taskRef: ownerRef, threadRef });
        return true;
      } catch {
        // The Action Board can be unregistered between rendering and this click.
        return false;
      }
    }
    const { buildExtensionSurfaceOpenInputs } = await import("@/stores/extensions/extensionStore");
    if (!current()) return false;
    const [input] = buildExtensionSurfaceOpenInputs({
      extensionId: "lens.action-board",
      surfaceId: "action-board-decision",
      params: { decisionRef: ownerRef, threadRef },
    });
    if (!input?.surfaceId) return false;
    const { floating, maximized, surfaces } = layout.state;
    const previous = surfaces[input.surfaceId]?.params;
    const sameAddress = previous?.decisionRef === ownerRef && previous?.threadRef === threadRef;
    const overlay = floating.find(candidate => candidate.ref.surfaceId === input.surfaceId);
    if (overlay) {
      if (sameAddress) requestDiscussionReselection(layout, input.surfaceId);
      else layout.updateSurfaceParams(input.surfaceId, { decisionRef: ownerRef, threadRef });
      layout.focusFloatingSurface(overlay.id);
      return true;
    }
    const id = layout.openSurface(input);
    if (!id) return false;
    if (sameAddress) requestDiscussionReselection(layout, id);
    if (maximized && maximized.surfaceId !== id) {
      // Opening another tab can restore the maximized region. Keep the source
      // maximized and use the floating decision for its discussion.
      if (!layout.state.maximized) layout.maximizeSurface(maximized.surfaceId);
      layout.floatSurface(id);
    }
    return true;
  },
};
