import { validateAttachments } from "@/threads/storage/attachments";
import type { FirstComment } from "@/threads/storage/open";
import { projectFiles } from "./projectFiles";
import type { LensCommentsRuntime } from "@/runtime/LensRuntimeContract";
import type { CommentEntry, CommentSendInput, CommentThread, CommentThreadsListResult } from "@/runtime/types/comments";
import { threadCommands, type ThreadAuthority, type ThreadRequest } from "@/threads/commands";
import { decisionSummaryCommands } from "@/threads/decisionSummaries";
import { elementOwner } from "@/threads/elementOwner";
import { discussionChanges } from "@/threads/discussionChanges";
import { discussionLookup } from "@/threads/lookup";
import { taskSummaryCommands } from "@/threads/taskSummaries";
import { subjectFilter } from "@/threads/subjects";
import { giveWay, LensStoreError, WRITE_TRIES, type LensStoreTransport } from "@/threads/storage/transport";
import { fileOwnership } from "@/files/ownership";
import type { FileReference } from "@/files/identity";
import type { OpenReview, reviewCommands } from "@/reviews/commands";
import { REVIEW_OPERATIONS, type ReviewOperation } from "@/reviews/operations";
import { locationKey } from "@/files/location";
import { bindBoardThreads } from "../actionColumns/threadAccess";
import { fileDiscussions, fileMoved, type FileHost } from "./fileDiscussions";
import { boardOwner, boardPlace, type OwnerBoard } from "./boardOwner";

type Registry = Parameters<typeof bindBoardThreads>[1] & { subscribe(listener: () => void): () => void };
/** `earlierIn`: the project that kept a file's comments when the file left it. `at`: where a pin's file was. */
type Subject = { kind: string; key: string; earlierIn?: string; shownProject?: string | null; at?: FileReference };
type Reviews = ReturnType<typeof reviewCommands>;
type OpenThread = LensCommentsRuntime["openThread"];
type ListOptions = Parameters<LensCommentsRuntime["listThreads"]>[1];

export type DiscussionHost = {
  /** The runtime installation these discussions belong to, or null once it is replaced. */
  visit(): number | null;
  /** Calls back whenever `visit` answers differently: it began, ended or was replaced. */
  onVisitChange(listener: () => void): () => void;
  board: OwnerBoard;
  registry: Registry;
  projects: ThreadAuthority["source"]["projects"] & Parameters<typeof fileDiscussions>[1];
  files: FileHost;
  /** One store connection for one visit. */
  connect(visit: () => number | null): LensStoreTransport;
  /** The reviews of files over that connection: only where the files are. */
  reviews?(store: LensStoreTransport, source: ThreadAuthority["source"]): Reviews;
  /** Names the version of a file that a comment goes out with. */
  sentVersion?: ThreadAuthority["source"]["sentVersion"];
  /** Calls back with the ticket or decision that changed on the Board, or null when any may have. */
  onBoardChange(listener: (id: string | null) => void): () => void;
  /** Where an agent finds what its message leaves out, when it is not the command. */
  more?(thread: string): string;
  /** Where the file of a comment is on this computer, for the agent that reads it. */
  fileAt?(id: string, name: string): string | null;
  /** Who writes: the person at this computer or at its phone, by the ID that Nexus proves. */
  author?(): Promise<{ id: string; name: string | null }>;
  /** Optional custom reply command and instruction line (from Lens settings). */
  replyInstruction?: ThreadAuthority["source"]["replyInstruction"];
  /** Optional worktree resolver at send time for revision-anchored file comments. */
  worktreeAt?: ThreadAuthority["source"]["worktreeAt"];
};

/** What still answers from the former store. None of it is a discussion on a ticket or a file. */
export type FormerComments = Pick<LensCommentsRuntime, "review">;

// A refused batch was rolled back whole, so the same request may be made again.
// A lost answer, a restart or a changed owner is never in these lists: nothing
// proves that such a write did not happen.
const REFUSED_WRITE = ["stale_revision"];
// Opening a thread and recording a message also move a counter that every
// subject shares. The store refuses the loser of that race with these two.
// "forbidden" means that the client may not do this: never tried again.
const REFUSED_COUNTER = [...REFUSED_WRITE, "constraint_violation", "ref_counter_conflict", "file_identity_conflict"];
const CHANGED_READ = ["conflict"];

const QUIET_MS = 200;
const LONGEST_MS = 1000;
/** A comment is several writes, and each is told more than once. The screens read when it is quiet, or after a second. */
function whenQuiet(run: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let first = 0;
  function told() {
    const now = Date.now();
    if (timer === undefined) first = now;
    clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; run(); }, Math.max(0, Math.min(QUIET_MS, first + LONGEST_MS - now)));
  }
  return { told, stop: () => { clearTimeout(timer); timer = undefined; } };
}

async function again<T>(kinds: readonly string[], run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      // A read meets nobody. What changed twice under it is another connection, and that is told at once.
      if (attempt >= (kinds === CHANGED_READ ? 3 : WRITE_TRIES) || !(error instanceof LensStoreError) || !kinds.includes(error.kind)) throw error;
      await giveWay(attempt);
    }
  }
}

/** An opening that never got its first comment is no discussion to anybody. */
const written = <T extends CommentThreadsListResult>(page: T): T =>
  ({ ...page, threads: page.threads.filter(({ thread }) => thread.entry_count > 0) });

const placed = (subject: CommentThread["subject"], path: string) =>
  "kind" in subject && subject.kind === "file" ? { ...subject, path } as CommentThread["subject"] : subject;

const unsupported = (what: string) => async (): Promise<never> => {
  throw new LensStoreError("unsupported", what + " is not available in the shared discussions");
};

type OwnedPage = { path: string; project_id: string; page_owner?: string | null; page_owner_source?: string | null; contributors?: string[] };

/** The discussions kept in Nexus. Only `comments` leaves the host. */
export type SharedDiscussions = {
  /** The runtime's `comments`. What the shared store does not offer refuses. */
  comments: LensCommentsRuntime;
  /** Where a send of an earlier start of Lens belongs, for the host that finishes it. */
  sentBefore(send: { threadId: string; kind: string; key: string; projectId: string | null; entryId: string; snapshotId: string }): void;
  /** The review commands for the windows, by name. None where the files are not. */
  reviews: Partial<Pick<Reviews, ReviewOperation>>;
  /** The rename that Lens does, with the file's discussions following once it succeeded. */
  renaming<A extends unknown[], R extends { status: string; path: string }>(
    rename: (path: string, ...args: A) => Promise<R>): (path: string, ...args: A) => Promise<R & { comments_stayed?: true }>;
  /** Move a file's discussions and ownership after Python renamed a page on disk. */
  moved(fromPath: string, toPath: string): Promise<boolean>;
  /** What a rename leaves with the old name. The comments are kept by the file's ID and go along. */
  records(read: (path: string) => Promise<{ earlier_versions: boolean | null }>):
    (path: string) => Promise<{ comments: number; earlier_versions: boolean | null }>;
  /** Project pages as Python lists them, each with the owner that somebody set. */
  owned<P extends OwnedPage>(pages: P[]): Promise<P[]>;
};

export function sharedDiscussions(host: DiscussionHost, former: FormerComments): SharedDiscussions {
  // Commands name a thread, a comment or a delivery by its ID only. Where each
  // one belongs is remembered from the answers that showed it. It is a hint:
  // the store read under that subject still has to find the thread.
  const threads = new Map<string, Subject>();
  const entries = new Map<string, string>();
  const deliveries = new Map<string, string>();
  // A list can be older than the visit it is answered in.
  const renames = new Map<string, number>();

  function seenEntry(entry: CommentEntry) {
    entries.set(entry.id, entry.thread_id);
    for (const { id } of entry.recipients) deliveries.set(id, entry.thread_id);
    return entry;
  }
  function seenThread<T extends CommentThread>(thread: T, earlierIn?: string) {
    // Only a review knows where a pin is. Another list that shows its discussion must not lose that.
    const at = threads.get(thread.id)?.at;
    threads.set(thread.id, { kind: thread.subject_kind, key: thread.subject_key, shownProject: thread.project_id,
      ...(at && { at }), ...(earlierIn === undefined ? {} : { earlierIn }) });
    return thread;
  }
  function seenPage<T extends CommentThreadsListResult>(page: T, earlierIn?: string) {
    for (const item of page.threads) {
      seenThread(item.thread, earlierIn);
      item.entries.forEach(seenEntry);
    }
    return page;
  }

  function threadOf(request: ThreadRequest) {
    if ("threadId" in request) return request.threadId;
    if ("entryId" in request) return entries.get(request.entryId);
    if ("snapshotId" in request) return deliveries.get(request.snapshotId);
    return undefined;
  }

  function subjectOf(request: ThreadRequest, threadId: string | undefined): Subject {
    if ("subject" in request) return request.subject;
    if ("fileId" in request) return { kind: "file", key: request.fileId };
    // Only comments that stayed behind are asked for by their project.
    if ("kind" in request) return { kind: request.kind, key: request.key, earlierIn: request.projectId };
    const known = threadId === undefined ? undefined : threads.get(threadId);
    if (known) return known;
    throw new LensStoreError("not_found", "Discussion not found");
  }

  function bind(visit: number | null) {
    const store = host.connect(host.visit);
    const files = fileDiscussions(store, host.projects, host.files, host.visit, renames);
    // Tickets and decisions belong to the Board, so they need it installed and enabled.
    const boardThreads = () => bindBoardThreads({ generation: host.visit, actionItems: host.board }, host.registry);
    async function resolve(request: ThreadRequest, { kind, key, earlierIn, shownProject, at }: Subject) {
      if (kind === "task" || kind === "decision") {
        return boardOwner(host.board, boardThreads().generation, kind, key);
      }
      if (kind === "element") return elementOwner(host.visit, key);
      if (kind === "file_mark") {
        // Only a review makes a pin.
        if (request.operation === "comments.thread_open") throw new LensStoreError("unsupported", "Open the review of this file first");
        if (at) files.remember(at);
        else if (shownProject !== undefined) await files.known(key, shownProject);
        return files.owner(key, kind, false);
      }
      if (kind !== "file" && kind !== "file_range") throw new LensStoreError("unsupported", "These discussions are not available yet");
      if (earlierIn !== undefined) return files.stayed(key, earlierIn);
      // A new discussion on a file has its own commands (`openOn`).
      if (request.operation === "comments.thread_open") throw fileMoved();
      // A reconnect can precede the first folder refresh. Resolve the ID in
      // the new visit before the normal owner and on-disk checks run.
      if (shownProject !== undefined) await files.known(key, shownProject);
      return files.owner(key, kind, threadOf(request) === undefined);
    }
    const source: ThreadAuthority["source"] = {
      generation: host.visit, projects: host.projects, dataHome: host.files.dataHome, realpath: host.files.realpath,
      more: host.more,
      fileAt: host.fileAt,
      author: host.author,
      ...(host.replyInstruction && { replyInstruction: host.replyInstruction }),
      ...(host.worktreeAt && { worktreeAt: host.worktreeAt }),
      ...(host.sentVersion && { sentVersion: host.sentVersion }),
    };
    const commands = threadCommands(store, {
      source,
      async resolve(request) {
        const threadId = threadOf(request);
        const owner = await resolve(request, subjectOf(request, threadId));
        return threadId === undefined ? owner : { ...owner, threadId };
      },
    });
    /** Commands for one new discussion: nothing it checks is shared with another. */
    function openOn(kind: "file" | "file_range", opening: ReturnType<typeof files.opening>) {
      return threadCommands(opening.store, { source, resolve: request => {
        if (request.operation !== "comments.thread_open") throw new LensStoreError("unsupported", "Not for this command");
        return opening.owner(request.subject.key, kind);
      } }).openThread;
    }
    return {
      looked: new Map<string, string>(),
      projectFiles: (id: string, options: ListOptions) => projectFiles(store, files, host.visit, id, options),
      visit, commands, files, openOn, reviews: host.reviews?.(store, source), ownership: fileOwnership(store, { ...host.files, ...source }), changes: discussionChanges(store, host.visit),
      decisions: () => decisionSummaryCommands(store, boardThreads()),
      tickets: () => taskSummaryCommands(store, boardThreads()),
      lookup: discussionLookup(store, { generation: host.visit, resolve: async ({ kind, key, projectId }) => {
        if (kind === "task" || kind === "decision") return boardOwner(host.board, boardThreads().generation, kind, key);
        if (kind === "element") return elementOwner(host.visit, key);
        if (kind !== "file" && kind !== "file_range" && kind !== "file_mark") throw new LensStoreError("unsupported", "These discussions are not available yet");
        await files.known(key, projectId);
        return files.owner(key, kind, false);
      } }),
    };
  }

  type Bound = ReturnType<typeof bind>;
  let bound: Bound | undefined;
  /** A replaced runtime ends the old commands for good. */
  function current() {
    const visit = host.visit();
    if (bound?.visit !== visit) {
      bound?.files.end();
      bound = bind(visit);
    }
    return bound;
  }
  const commands = () => current().commands;

  async function listFile(subject: { path: string; earlier?: { fileId: string; projectId: string } }, options: ListOptions) {
    const { files, commands } = current();
    if (subject.earlier) {
      const { fileId, projectId } = subject.earlier;
      return seenPage(await commands.listThreads({ subject: { kind: "file", fileId }, project_id: projectId }, options), projectId);
    }
    const file = await files.find(subject.path);
    const page = file.file_id === null ? { threads: [], threads_before: null, last_sent: null, subject_closed: null }
      : seenPage(await commands.listThreads({ subject: { kind: "file", fileId: file.file_id } }, options));
    // Through a link the place is the one that was asked for.
    for (const { thread } of page.threads) thread.subject = placed(thread.subject, subject.path);
    return { ...page, file };
  }

  /** Everything the write is for is taken here, before anything is awaited. */
  function openFile(asked: Extract<Parameters<OpenThread>[0], { kind: "file" | "file_range" }>, options: Parameters<OpenThread>[1], first?: FirstComment, deliver?: CommentSendInput) {
    const { files, openOn, looked } = current();
    const { path } = asked;
    const { expect_file_id: id, expect_file_target: seenTarget, expect_file_renames: seenRenames, expect_project_id: project, ...settings } = structuredClone(options ?? {});
    const shown = { id, target: seenTarget, project, renames: seenRenames };
    const opening = asked.kind === "file"
      ? files.opening(() => files.find(path), asked.revision ? { target: seenTarget, project } : shown, undefined, asked.revision !== undefined)
      : files.opening(((subject) => () => files.range(subject))({ path, projectId: asked.projectId, fileId: asked.fileId }), shown,
        structuredClone({ range: asked.range, quote: asked.quote }));
    const open = openOn(asked.kind, opening);
    // The window's own project says nothing about the file.
    const { fileId: _named, projectId: _window, ...capture } = structuredClone(asked);
    return async function attempt(): ReturnType<OpenThread> {
      const found = await opening.look();
      const { target, project_id, file_id, content } = found;
      try {
        const thread = await open({
          ...capture, ...(capture.kind === "file" ? { path: target } : { contentHash: content }),
          ...(file_id === null ? {} : { fileId: file_id }), ...(project_id === null ? {} : { projectId: project_id }),
        }, settings, capture.kind === "file_range" ? found : undefined, first, deliver);
        seenThread(thread);
        // The new place in the text is compared with the file at the next look.
        looked.delete(thread.subject_key);
        files.opened(thread.subject_key, { projectId: thread.project_id, path: target });
        return { ...thread, subject: placed(thread.subject, path) };
      } catch (error) {
        // Say it is another file now, rather than that something changed.
        if (error instanceof LensStoreError && error.kind === "conflict") {
          const now = await opening.look();
          // Refused because somebody else's first comment gave this very file its ID.
          if (capture.kind === "file_range" && file_id === null && now.file_id !== null) return attempt();
        }
        throw error;
      }
    };
  }

  async function openDecision(subject: Extract<Parameters<OpenThread>[0], { kind: "decision" }>, options: Parameters<OpenThread>[1],
    commands: Bound["commands"], first?: FirstComment, deliver?: CommentSendInput) {
    try {
      return seenThread(await commands.openThread(subject, options, undefined, first, deliver));
    } catch (error) {
      const expected = options?.expect_project_id;
      if (expected == null) throw error;
      const { projectId, subjectRef } = await boardPlace(host.board, "decision", subject.decisionId);
      if (projectId === expected) throw error;
      throw new LensStoreError("invalid_request", subjectRef + " belongs to another project");
    }
  }

  async function listRange(subject: { path: string; projectId?: string; fileId?: string }, options: ListOptions) {
    const { files, commands } = current();
    const file = await files.range(subject);
    const { file_id: fileId } = file;
    const page = fileId === null ? { threads: [], threads_before: null, last_sent: null, subject_closed: null }
      : seenPage(await commands.listThreads({ subject: { kind: "file_range", fileId } }, options));
    return { ...page, file };
  }

  /**
   * A watch belongs to one visit. A screen can be opened before there is one, and
   * outlive several: it is watched anew in each, and told to read again.
   */
  function eachVisit(start: (told: () => void) => () => void, notify: () => void) {
    let stop = () => {};
    const burst = whenQuiet(notify);
    function begin() {
      stop();
      burst.stop();
      stop = host.visit() === null ? () => {} : start(burst.told);
    }
    const leave = host.onVisitChange(() => {
      begin();
      // Also when it ended: what is shown was read with a right that is gone.
      notify();
    });
    begin();
    return () => {
      leave();
      stop();
      burst.stop();
    };
  }

  // The panel, the margin and the marks on one subject share one watch.
  const watches = new Map<string, { listeners: Set<() => void>; stop: () => void }>();
  function share(key: string, listener: () => void, start: (notify: () => void) => () => void) {
    let watch = watches.get(key);
    if (!watch) {
      const listeners = new Set<() => void>();
      watch = { listeners, stop: () => {} };
      watches.set(key, watch);
      listeners.add(listener);
      const notify = () => [...listeners].forEach(run => run());
      watch.stop = eachVisit(start, notify);
    } else watch.listeners.add(listener);
    const mine = watch;
    return () => {
      if (!mine.listeners.delete(listener) || mine.listeners.size) return;
      if (watches.get(key) === mine) watches.delete(key);
      mine.stop();
    };
  }

  function followBoard(filter: { kind: "task"; taskId: string } | { kind: "decision"; decisionId: string }, notify: () => void) {
    const id = filter.kind === "task" ? filter.taskId : filter.decisionId;
    let stop = commands().subscribeSubject(filter, notify);
    // The watch gives up when the Board is refused, and starts again with it.
    const leaveRegistry = host.registry.subscribe(() => {
      stop();
      stop = commands().subscribeSubject(filter, notify);
    });
    // A finished or reopened ticket or decision changes what may be written here without
    // a change in the store.
    // The watch also gives up on a deleted one, which can come back.
    const leaveBoard = host.onBoardChange(changed => {
      if (changed !== null && changed !== id) return;
      stop();
      stop = commands().subscribeSubject(filter, notify);
      notify();
    });
    return () => {
      leaveBoard();
      leaveRegistry();
      stop();
    };
  }

  const comments: LensCommentsRuntime = {
    review: former.review,
    getFileOwner: path => current().ownership.getFileOwner(path),
    setFileOwner: (path, owner) => current().ownership.setFileOwner(path, owner),
    // A write keeps the commands it began with: a replaced window makes no second
    // attempt. What it writes is copied before anything is awaited.
    openWithEntry: async (subject, options, input) => {
      const now = commands();
      const [asked, settings, { body, requestId, deliver, attachments }] = structuredClone([subject, options, input] as const);
      if (typeof requestId !== "string" || !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(requestId)) {
        throw new LensStoreError("invalid_request", "Invalid comment request ID");
      }
      let entry: CommentEntry | undefined;
      const first: FirstComment = { requestId: requestId.replaceAll("-", ""), body, author: { id: "user", label: "User" },
        ...(attachments?.length ? { attachments: validateAttachments(attachments) } : {}),
        saved(value) { entry = value; } };
      const run = asked.kind === "file" || asked.kind === "file_range" ? openFile(asked, settings, first, deliver)
        : () => asked.kind === "decision" ? openDecision(asked, settings, now, first, deliver)
          : now.openThread(asked, settings, undefined, first, deliver);
      if (host.author) first.author.id = (await host.author()).id;
      const thread = await again(REFUSED_COUNTER, run);
      if (!entry) throw new LensStoreError("invalid_response", "Missing first comment");
      return { thread: seenThread(thread), entry: seenEntry(entry) };
    },
    openThread: async (subject, options) => {
      if (subject.kind === "file" || subject.kind === "file_range") return again(REFUSED_COUNTER, openFile(subject, options));
      const now = commands();
      const [asked, settings] = structuredClone([subject, options] as const);
      return again(REFUSED_COUNTER, async () => asked.kind === "decision" ? openDecision(asked, settings, now)
        : seenThread(await now.openThread(asked, settings)));
    },
    append: async (threadId, input) => {
      const now = commands();
      const text = structuredClone(input);
      if (host.author) text.author = { id: (await host.author()).id, label: "User" };
      // It gives out the next address, and starts over by itself when another client took that.
      return seenEntry(await now.append(threadId, text));
    },
    closeThread: async threadId => {
      const now = commands();
      return again(REFUSED_WRITE, () => now.closeThread(threadId));
    },
    reopenThread: async threadId => {
      const now = commands();
      return again(REFUSED_WRITE, () => now.reopenThread(threadId));
    },
    addRecipient: async (...args) => {
      const now = commands();
      const asked = structuredClone(args);
      return again(REFUSED_WRITE, () => now.addRecipient(...asked));
    },
    removeRecipient: async (...args) => {
      const now = commands();
      return again(REFUSED_WRITE, () => now.removeRecipient(...args));
    },
    listRecipients: (...args) => again(CHANGED_READ, async () => commands().listRecipients(...args)),
    address: async (entryId, recipients) => {
      const result = await commands().address(entryId, recipients);
      const threadId = entries.get(entryId);
      if (threadId !== undefined) for (const { snapshot_id } of result.recipients) deliveries.set(snapshot_id, threadId);
      return result;
    },
    addressTogether: async (sends) => {
      const results = await commands().addressTogether(sends);
      for (const { entry_id, recipients } of results) {
        const threadId = entries.get(entry_id);
        if (threadId !== undefined) for (const { snapshot_id } of recipients) deliveries.set(snapshot_id, threadId);
      }
      return results;
    },
    recordReceipt: async (snapshotId, receipt) => {
      const now = commands();
      const answer = structuredClone(receipt);
      return again(REFUSED_COUNTER, () => now.recordReceipt(snapshotId, answer));
    },
    listEntries: async (threadId, options) => {
      const page = await again(CHANGED_READ, async () => commands().listEntries(threadId, options));
      page.entries.forEach(seenEntry);
      return page;
    },
    listThreads: async (filter, options) => written(await again(CHANGED_READ, async () => {
      const { subject } = filter;
      if (!subject && filter.project_id) return seenPage(await current().projectFiles(filter.project_id, options));
      if (subject?.kind === "file") return listFile(subject, options);
      if (subject?.kind === "file_range") return listRange(subject, options);
      return seenPage(await commands().listThreads({ ...filter, subject }, options));
    })),
    // It writes where the comments are now, so another attempt could not be for another file.
    observeFile: async path => {
      const { files, commands, looked } = current();
      const file = await files.find(path);
      if (file.file_id !== null) {
        // The same file on disk as at the last look: Nexus knows it already.
        const { file_id: id, target, project_id } = file;
        const written = await host.files.stat(target).then(stat => stat && JSON.stringify([target, stat.size, stat.identity]));
        if (written && looked.get(id) === written) return { path, tracked: true, exists: true, project_id, changed: false, change: null };
        const seen = await commands.observeFile(id);
        if (written && seen.tracked) looked.set(id, written);
        return { ...seen, path };
      }
      return { path, tracked: false, exists: true, project_id: file.project_id, changed: false, change: null };
    },
    listFileChanges: (path, options) => again(CHANGED_READ, async () => {
      const { files, commands } = current();
      const file = await files.find(path);
      return file.file_id === null ? { path, changes: [], before: null } : { ...await commands.listFileChanges(file.file_id, options), path };
    }),
    listFileUnsent: (path, options) => again(CHANGED_READ, async () => {
      const { files, commands } = current();
      const file = await files.find(path);
      if (file.file_id === null) return { path, items: [] };
      const { items } = await commands.listFileUnsent(file.file_id, options);
      for (const { thread, entry } of items) {
        seenThread(thread);
        seenEntry(entry);
        thread.subject = placed(thread.subject, path);
      }
      return { path, items };
    }),
    subscribeSubject(subject, invalidate) {
      if (subject.kind === "task") return share("task:" + subject.taskId, invalidate, notify => followBoard(subject, notify));
      if (subject.kind === "decision") return share("decision:" + subject.decisionId, invalidate, notify => followBoard(subject, notify));
      if (subject.kind === "element") {
        return share("element:" + subjectFilter(subject)[1], invalidate, notify => commands().subscribeSubject(subject, notify));
      }
      if (subject.kind === "file_range") {
        return share(JSON.stringify([subject.kind, subject.projectId, subject.path, subject.fileId]), invalidate, notify => {
          const { files, commands } = current();
          return files.follow(() => files.range(subject), notify,
            (fileId, changed) => commands.subscribeSubject({ kind: "file_range", fileId }, changed));
        });
      }
      // Comments that stayed behind are read when they are asked for.
      if (subject.earlier) return () => {};
      return share("file:" + locationKey(subject.path), invalidate, notify => {
        const { files, commands } = current();
        return files.follow(() => files.find(subject.path), notify, (fileId, changed) => commands.subscribeSubject({ kind: "file", fileId }, changed));
      });
    },
    subscribeChanges: invalidate => eachVisit(told => current().changes(told), invalidate),
    lookup: async ref => {
      const { files, lookup } = current();
      const { thread, entry } = await again(CHANGED_READ, () => lookup({ ref }));
      const path = files.place(thread.subject_key);
      return { thread: { ...seenThread(thread), subject: path === undefined ? thread.subject : placed(thread.subject, path) }, entry: entry && { id: entry.id } };
    },
    listTaskSummaries: ids => again(CHANGED_READ, async () => current().tickets().listTaskSummaries(ids)),
    listDecisionSummaries: ids => again(CHANGED_READ, async () => current().decisions().listDecisionSummaries(ids)),
    listProjectDecisionSummaries: project => again(CHANGED_READ, async () => current().decisions().listProjectDecisionSummaries(project)),
    latestEntryId: unsupported("The newest comment"),
    getReplyStatus: unsupported("The reply status"),
  };

  /** What a review shows is known from then on: whose discussion each pin is, and where its file is. */
  function seenReview(answer: unknown) {
    const review = answer as Partial<OpenReview> | null;
    if (!review?.file_id || !review.path || !review.marks) return;
    const at = { fileId: review.file_id, projectId: review.project_id ?? null, path: review.path };
    for (const { thread, entries: shown } of review.marks) {
      threads.set(thread.id, { kind: "file_mark", key: at.fileId, at });
      shown.forEach(seenEntry);
    }
  }
  const reviews = Object.fromEntries((host.reviews ? REVIEW_OPERATIONS : []).map(name => [name, async (...args: unknown[]) => {
    if (host.author && (name === "note" || name === "edit" || name === "sendEntry")) {
      const at = name === "sendEntry" ? 2 : 1;
      const given = args[at] as { author?: { label?: string } } | undefined;
      args[at] = { ...given, author: { id: (await host.author()).id, label: given?.author?.label ?? "User" } };
    }
    const answer = await (current().reviews![name] as (...args: unknown[]) => Promise<unknown>)(...structuredClone(args));
    if (name === "sendEntry") seenEntry(answer as CommentEntry);
    else seenReview(answer);
    return answer;
  }])) as SharedDiscussions["reviews"];

  return {
    comments, reviews,
    sentBefore({ threadId, kind, key, projectId, entryId, snapshotId }) {
      if (!threads.has(threadId)) threads.set(threadId, { kind, key, shownProject: projectId });
      entries.set(entryId, threadId);
      deliveries.set(snapshotId, threadId);
    },
    records: read => async path => ({
      comments: 0, earlier_versions: await read(path).then(({ earlier_versions }) => earlier_versions, () => null),
    }),
    owned: async pages => {
      const owners = await current().ownership.setOwners(pages);
      return pages.map(page => {
        const owner = owners.get(page.path);
        if (owner === undefined) return page;
        if (owner === null) return { ...page, page_owner: null, page_owner_source: "none" };
        const others = page.contributors ?? [];
        return { ...page, page_owner: owner, page_owner_source: "record",
          contributors: others.some(name => name.toLowerCase() === owner.toLowerCase()) ? others : [...others, owner] };
      });
    },
    renaming: rename => async (path, ...args) => {
      const { files } = current();
      // The rename must not wait for Nexus: without it the comments stay with the old name.
      let from: Awaited<ReturnType<typeof files.reference>> | undefined;
      const old = await files.isLink(path).then(async link => link ? null : files.entry(path)).catch(() => undefined);
      try { from = await files.reference(path); } catch { /* Said with the result. */ }
      const result = await rename(path, ...args);
      if (result.status !== "renamed") return result;
      if (old === null) return result;
      const destination = await files.entry(result.path).catch(() => undefined);
      if (old) files.renamedHere(old, destination ?? result.path);
      if (from !== undefined && old !== undefined) {
        try {
          // Something else put a link there at once. The renamed file is not behind it.
          if (!destination || await files.isLink(result.path)) throw fileMoved();
          const file = from ?? await files.leftBehind(path);
          const to = file && await files.renamedTo(file, result.path);
          if (file && (!to || locationKey(to.path) !== locationKey(destination))) throw fileMoved();
          if (to) await again(REFUSED_COUNTER, () => files.renamed(file, to));
          return result;
        } catch { /* The file has its new name either way. */ }
      }
      return { ...result, comments_stayed: true };
    },
    moved: async (fromPath, toPath) => {
      const { files } = current();
      const old = await files.entry(fromPath).catch(() => undefined);
      const destination = await files.entry(toPath).catch(() => undefined);
      if (old) files.renamedHere(old, destination ?? toPath);
      if (!old || !destination) return false;
      try {
        if (await files.isLink(toPath)) throw fileMoved();
        const file = await files.leftBehind(fromPath);
        const to = file && await files.renamedTo(file, toPath);
        if (file && (!to || locationKey(to.path) !== locationKey(destination))) throw fileMoved();
        if (to) await again(REFUSED_COUNTER, () => files.renamed(file, to));
        return true;
      } catch {
        return false;
      }
    },
  };
}
