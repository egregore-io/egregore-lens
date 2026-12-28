import {
  lensRuntimeVisit,
  lensRuntimeVisitFor,
  type CommentEntry,
  type LensRuntimeContract,
  type RefLookupResult,
} from "@/runtime";
import { discussionOwner } from "../discussionOwners";
import { referenceKind, shownDiscussion } from "../references";
import { onlyRecord } from "./boardDiscussions";

/** What a marker of any discussion knows: the discussion, and whose it is. */
export type DiscussionTarget = Readonly<{
  ownerKind: string;
  ownerId: string;
  /** How the owner is addressed: a ticket's or decision's reference, a file's path. */
  ownerRef: string;
  threadId: string;
  threadRef: string;
  /** The message that was named, by its ID. */
  entryId?: string;
}>;

/** A discussion with what its preview shows, whoever has it. */
export type ShownDiscussion = DiscussionTarget & Readonly<{ ownerTitle: string; projectId: string | null; threadTitle: string | null }>;

/** A ticket's or decision's discussion: its preview also takes a reply. */
export type DiscussionReference = ShownDiscussion & Readonly<{
  ownerKind: "task" | "decision";
  /** The ticket's assignee id (its owner), for sending a reply; `null`: unassigned or a decision. */
  assigneeId?: string | null;
  /** The decision's recorded asker, for sending a reply; `null`: none or a ticket. */
  decisionAsker?: { kind: string; id: string } | null;
}>;

// Opaque ids and aliases both belong to the runtime installation that supplied them.
const visits = new WeakMap<DiscussionTarget, number>();
const runtimes = new WeakMap<DiscussionTarget, LensRuntimeContract>();

export function takesReply(discussion: ShownDiscussion): discussion is DiscussionReference {
  return discussion.ownerKind === "task" || discussion.ownerKind === "decision";
}

export function isCurrentDiscussion(target: DiscussionTarget): boolean {
  return visits.get(target) === lensRuntimeVisit();
}

export function discussionRuntime(target: DiscussionTarget): LensRuntimeContract | null {
  return runtimes.get(target) ?? null;
}

function current(visit: number, signal?: AbortSignal): boolean {
  return !signal?.aborted && visit === lensRuntimeVisit();
}

/** Resolve the written thread first. Then its owner, whoever that is, says what it is about now. */
export async function loadDiscussionReference(
  written: string,
  runtime: LensRuntimeContract | null | undefined,
  signal?: AbortSignal,
  options?: { fresh?: boolean },
): Promise<DiscussionTarget | null> {
  const grammar = referenceKind("discussion");
  if (signal?.aborted || grammar?.exact(written)?.text !== written) return null;
  const visit = lensRuntimeVisitFor(runtime);
  if (!runtime || visit === null) return null;
  const slash = written.indexOf("/");
  const threadRef = shownDiscussion(written.slice(slash + 1));
  const { comments, projects } = runtime;
  try {
    let entryId: string | undefined;
    let found: RefLookupResult;
    if (comments.lookup) {
      const { thread, entry } = await comments.lookup(written);
      entryId = entry?.id;
      found = { ref: threadRef, kind: "comment_thread", thread } as RefLookupResult;
    } else {
      // Only the shared store can say which message this is.
      if (threadRef !== written.slice(slash + 1)) return null;
      found = await projects.lookupRef(threadRef);
    }
    if (!current(visit, signal) || found?.ref !== threadRef || found.kind !== "comment_thread" || !onlyRecord(found, "thread")) return null;

    const thread = found.thread;
    if (!thread || thread.ref !== threadRef || !thread.id || !thread.subject_key || thread.subject?.kind !== thread.subject_kind) return null;
    const { subject_kind: ownerKind, subject_key: ownerId } = thread;
    const owner = await discussionOwner(ownerKind)?.find(thread, {
      runtime, visit, fresh: Boolean(options?.fresh), current: () => current(visit, signal),
    });
    if (!owner || !current(visit, signal) || (slash >= 0 && written.slice(0, slash) !== owner.ownerRef)) return null;
    const target = Object.freeze({
      ...owner, ownerKind, ownerId, threadId: thread.id, threadRef, ...(entryId === undefined ? {} : { entryId }),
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
export async function loadDiscussionRecent(target: DiscussionTarget, signal?: AbortSignal): Promise<DiscussionRecent> {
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
export async function loadDiscussionThreadState(target: DiscussionTarget, signal?: AbortSignal): Promise<DiscussionThreadState | null> {
  const visit = visits.get(target);
  const runtime = runtimes.get(target);
  if (visit === undefined || !runtime || !current(visit, signal)) return null;
  try {
    const { comments, projects } = runtime;
    const thread = comments.lookup ? (await comments.lookup(target.threadRef)).thread
      : await projects.lookupRef(target.threadRef).then((found) => found?.kind === "comment_thread" ? found.thread : null);
    if (!current(visit, signal) || !thread || thread.id !== target.threadId || thread.ref !== target.threadRef) return null;
    if (thread.state !== "open" && thread.state !== "closed") return null;
    return { state: thread.state, closedReason: thread.closed_reason ?? null };
  } catch {
    return null;
  }
}
