// The shared discussions in the desktop's main process. It answers the commands
// that the screens call and takes in the answers of agents. Node only.
import { humanAgentName } from "../lib/humanLabels";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { ReplyInstructionConfig } from "../threads/commentMessage";
import { localFileLocation } from "@/files/localLocation";
import { locationKey } from "@/files/location";
import type { LensCommentsRuntime } from "@/runtime/LensRuntimeContract";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import { boardThreadSubject } from "@/stores/actionColumns/threadLifecycle";
import type { CommentRecipientIdentity, CommentSendInput } from "@/runtime/types/comments";
import { prepareTerminalClose } from "@/threads/storage/lifecycle";
import { subjectClosure } from "@/threads/storage/mutations";
import { agentAnswers } from "./agentAnswers";
import { agentNames } from "./agentNames";
import { boardFacts, type PythonEvents } from "./boardFacts";
import { commentDelivery } from "./commentDelivery";
import { discussionHistory } from "./discussionHistory";
import type { Messages, Taken } from "./nexusMessages";
import { boardOwner } from "@/stores/threads/boardOwner";
import { fileDiscussions, type FileHost } from "@/stores/threads/fileDiscussions";
import { relinkProjectRecipient } from "@/stores/threads/relinkProjectRecipient";
import { sharedDiscussions, type DiscussionHost, type FormerComments } from "@/stores/threads/sharedDiscussions";
import { reviewCommands } from "@/reviews/commands";
import { localDisk, localReviewHost } from "@/reviews/localFiles";
import { sentVersion } from "@/reviews/sends";
import type { ThreadAuthority } from "@/threads/commands";
import { elementOwner } from "@/threads/elementOwner";
import { discussionLookup } from "@/threads/lookup";
import type { fileReply, ReplyPlacement } from "@/threads/storage/replies";
import { storeFeed } from "@/threads/storage/storeFeed";
import { LensStoreError, type LensStoreTransport } from "@/threads/storage/transport";

const MAX_UNPLACED = 500;

async function worktreeForBranch(filePath: string, branch: string): Promise<string | null> {
  if (!filePath.startsWith("/") || !branch) return null;
  let cur = dirname(filePath);
  while (cur !== dirname(cur) && !existsSync(cur)) cur = dirname(cur);
  if (!existsSync(cur)) return null;
  const git = (cwd: string, args: string[]) => new Promise<string | null>(ok =>
    execFile("git", ["-C", cwd, ...args], { timeout: 2000 }, (err, out) => ok(err ? null : out)));
  const top = (await git(cur, ["rev-parse", "--show-toplevel"]))?.trim();
  if (!top) return null;
  const root = realpathSync(top), rel = relative(root, join(realpathSync(cur), relative(cur, filePath)));
  if (rel.startsWith("..")) return null;
  const list = await git(root, ["worktree", "list", "--porcelain"]);
  if (!list) return null;
  let wt: string | null = null;
  for (const line of list.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) wt = line.slice(9).trim();
    else if (line === `branch refs/heads/${branch}` && wt) return join(wt, rel);
    else if (!line.trim()) wt = null;
  }
  return null;
}

export type Parts = {
  storage(access: {
    signal: AbortSignal;
    check(): Promise<void>;
    ask(path: string, mostMs: number, sent?: unknown): Promise<{ status: number; body: unknown }>;
  }): Promise<LensStoreTransport>;
  /** Today's commands of Lens's Python side. */
  invoke(command: string, args: Record<string, unknown>): Promise<unknown>;
  dataHome: string;
  /** The highest TH number that was given out before the discussions lived in Nexus. New ones go on after it. */
  lastNumber?: number;
  /** The files of comments. What a saved comment names stays. */
  commentFiles?: { pathOf(id: string, name: string): string | null; keep(ids: string[]): Promise<unknown> };
  /** Set only when Lens runs on another data folder. */
  /** What Python says by itself: that a ticket, a decision or a project changed. */
  pythonEvents?: PythonEvents;
  /** What the comments ask of Nexus itself, on this computer. */
  messages: Messages;
  /** Who sits at this computer, as Nexus proves it. It refuses in plain words when that is not exactly one. */
  person(): Promise<{ id: string; name: string | null }>;
  platform?: NodeJS.Platform;
  replyPlacement?: (event: ReplyPlacement) => void;
  /**
   * The current source. Local IPC uses no bearer and can have a loopback alias for delivery.
   * Null when Nexus answers but gives this person no access any more. It throws when nobody answers for a moment.
   */
  gateway(): Promise<{ url: string; token: string | null; daemonBootId?: string; localGateway?: string } | null>;
  /** Tells when the Gateway or the access may have changed, so that nobody waits for the next look. */
  onGatewayChange?(listener: () => void): () => void;
  /** The registration of the Action Board, which owns the discussions on tickets. */
  boardManifest: { id: string; uses?: readonly string[] };
  fetch?: typeof fetch;
  /** An event's name for Lens's log, never a text, a name or a token. */
  warn(event: string): void;
  /** Whether the connected bridge advertises delivery settlement capability for 3-state comment status. */
  deliveryStatesEnabled?: boolean | (() => boolean);
};

type Links = readonly ProjectRuntimeLink[];
/** What a discussion belongs to now, for an answer that is filed there. */
export type Destination = NonNullable<Awaited<ReturnType<Parameters<typeof fileReply>[1]["resolve"]>>>;

/** Who a discussion belongs to, as the shared commands ask for it. `path` is set for files. */
export type Owner = Awaited<ReturnType<ThreadAuthority["resolve"]>>;
type Found = Awaited<ReturnType<ReturnType<typeof discussionLookup>>>;

/** One connection to Nexus. It ends with the login, the daemon or Lens. */
export type DiscussionVisit = {
  daemonBootId?: string;
  id: number;
  store: LensStoreTransport;
  /** The Gateway as the recipients of comments name it. */
  source: string;
  localGateway?: string | null;
  ticket(id: string): Promise<Owner>;
  links(projectId: string | null): Promise<Links>;
  /** The agent's name as Nexus knows it, else its ID. */
  name(agentId: string): Promise<string>;
  /** The discussion, the message when the reference names one, and the owner. Refuses with `not_found`. */
  lookup(query: { ref: string } | { threadId: string }): Promise<Found & { owner: Owner }>;
  /** Finds a discussion by its visible reference or its ID, also when nobody has opened it yet. Null when there is none. */
  resolve(discussion: string | { threadId: string }): Promise<Destination | null>;
};

/** What came last to the tables of Nexus. One without these cannot keep the comments. */
const NEEDED = [["comment_entries", "address"], ["comment_entry_attachments", "attachment_id"], ["review_files", "former_mark_numbers"]] as const;
const COUNTER = [{ col: "name", op: "eq", value: "thread" }] as const;
const CHECK_MS = 5000;
const AGAIN_MS = 2000;
const TRIES = 5;
const pause = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
  if (signal?.aborted) return resolve();
  const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  (timer as { unref?(): void }).unref?.();
  signal?.addEventListener("abort", done);
});
const changed = () => new LensStoreError("conflict", "Lens source changed");
const silent = () => new LensStoreError("unavailable", "Nexus did not answer");
const sourceOf = (url: string) => url.replace(/\/+$/, "");

function localFiles(dataHome: string, onProjectsChange: FileHost["onProjectsChange"]): FileHost {
  const pages = locationKey(join(dataHome, "projects")) + "/";
  return {
    dataHome, realpath: localFileLocation,
    isPage(path) {
      const key = locationKey(path);
      return key.startsWith(pages) && key.endsWith(".md");
    },
    async stat(path) {
      const info = await stat(path, { bigint: true }).catch(error => {
        if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
        throw error;
      });
      return info?.isFile() ? { size: Number(info.size), mtimeNs: info.mtimeNs, identity: [info.dev, info.ino, info.ctimeNs].join(":") } : null;
    },
    async read(path, maxBytes) {
      const file = await open(path, "r").catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!file) return null;
      try {
        const bytes = new Uint8Array(Math.min(maxBytes, Number((await file.stat()).size)));
        let at = 0;
        while (at < bytes.length) {
          const { bytesRead } = await file.read(bytes, at, bytes.length - at, at);
          if (!bytesRead) break;
          at += bytesRead;
        }
        return bytes.subarray(0, at);
      } finally {
        await file.close();
      }
    },
    onProjectsChange,
  };
}

export function sharedDiscussionsHost(parts: Parts) {
  const { invoke, warn } = parts;
  // Never put a phone caller on the shared visit or in renderer-supplied arguments.
  const phoneAuthor = new AsyncLocalStorage<string>();
  async function personNow() {
    const person = await parts.person().catch(error => {
      throw error instanceof LensStoreError ? error : new LensStoreError("unavailable", "Nexus could not say who you are. Try again.");
    });
    if (!/^h_[a-f0-9]{32}$/.test(person.id)) throw new LensStoreError("person_unknown", "Nexus could not identify your account. Check your sign-in and try again.");
    return person;
  }
  const ownerId = async () => (await personNow()).id;
  const send = parts.fetch ?? fetch;
  let visits = 0;
  let visit: DiscussionVisit | null = null;
  let running = false;
  let old = false;
  let pluginRequired = false;
  let wakePlugin: (() => void) | undefined;
  let changes = 0;
  function retryPlugin() { wakePlugin?.(); }
  const visitListeners = new Set<() => void>();
  const currentId = () => visit?.id ?? null;

  const facts = boardFacts(invoke, parts.pythonEvents);
  const { board, projects } = facts;
  const files = localFiles(parts.dataHome, facts.onProjectsChange);
  const extension = {};

  function setVisit(next: DiscussionVisit | null) {
    if (next === visit) return;
    visit = next;
    for (const listener of [...visitListeners]) listener();
  }

  type Access = ReturnType<typeof access>;
  /** `feed` fails when Nexus does not answer any more. */
  type Connection = { now: DiscussionVisit; right: Access; feed: Promise<void> };
  let latest: Access | null = null;
  /** The right to use the store: for one Gateway (or local bridge) and one login. It ends once, also for what is under way, and never returns. */
  function access(source: string, token: string | null, daemonBootId?: string, alias?: string) {
    const id = ++visits;
    const ended = new AbortController();
    const live = () => (ended.signal.aborted ? null : id);
    function end() {
      if (ended.signal.aborted) return;
      ended.abort();
      if (visit?.id === id) setVisit(null);
    }
    /** Another Gateway, another login or none: over. When nobody answers for a moment it stays. Only these two errors leave it. */
    async function check() {
      const found = await parts.gateway().catch(() => undefined);
      if (live() && found !== undefined && (!found || sourceOf(found.url) !== source || found.token !== token || found.daemonBootId !== daemonBootId || found.localGateway !== alias)) end();
      if (!live()) throw changed();
      if (found === undefined) throw silent();
    }
    /** Nothing that failed here says more than that: neither the error of the request nor an answer may carry the token on. */
    async function ask(path: string, mostMs: number, sent?: unknown) {
      await check();
      if (!token) throw silent();
      let answer;
      try {
        const response = await send(source + path, { method: sent === undefined ? "GET" : "POST", redirect: "error",
          signal: AbortSignal.any([ended.signal, AbortSignal.timeout(mostMs)]),
          headers: { Authorization: "Bearer " + token, Accept: "application/json", ...(sent === undefined ? {} : { "Content-Type": "application/json" }) },
          ...(sent === undefined ? {} : { body: JSON.stringify(sent) }) });
        const body: unknown = JSON.parse((await response.text()).replaceAll(token, "…"));
        answer = { status: response.status, body };
      } catch {
        throw live() ? silent() : changed();
      }
      // Handed out only when the right still holds. A write is then uncertain: its receipt tells, it is never sent again by itself.
      await check();
      return answer;
    }
    return { source, hasGateway: () => token !== null, signal: ended.signal, live, end, check, ask };
  }

  // Lens's own command for agents is not there on Windows. A file says there what the command says elsewhere.
  const windows = (parts.platform ?? process.platform) === "win32";
  const history = windows ? discussionHistory(join(parts.dataHome, "discussions"), () => visit, warn) : null;
  const host: DiscussionHost = {
    visit: currentId,
    onVisitChange(listener) { visitListeners.add(listener); return () => { visitListeners.delete(listener); }; },
    board, projects, files,
    registry: { manifest: id => (id === parts.boardManifest.id ? parts.boardManifest : undefined), extension: () => extension,
      disabled: () => false, revision: () => 1, subscribe: () => () => {} },
    connect() {
      const own = visit;
      const store = async () => {
        if (!own || own !== visit) throw new LensStoreError("unavailable", "Shared discussions are not available right now.");
        return own.store;
      };
      return { read: async request => (await store()).read(request), batch: async request => (await store()).batch(request),
        receipt: async key => (await store()).receipt(key), changes: async (request, signal) => (await store()).changes(request, signal) };
    },
    onBoardChange: facts.onBoardChange,
    reviews: (store, source) => reviewCommands(store, localReviewHost(source)),
    sentVersion: input => sentVersion(localDisk, input),
    ...(history && { more: history.file }),
    ...(parts.commentFiles && { fileAt: parts.commentFiles.pathOf }),
    worktreeAt: worktreeForBranch,
    replyInstruction(): Partial<ReplyInstructionConfig> | null {
      try {
        const raw = readFileSync(join(parts.dataHome, "comment-reply-instruction.json"), "utf8");
        const parsed = JSON.parse(raw) as Partial<ReplyInstructionConfig> | null;
        return parsed && typeof parsed === "object" ? parsed : null;
      } catch {
        return null;
      }
    },
    async author() {
      const phone = phoneAuthor.getStore();
      const right = latest;
      const person = await personNow();
      if (!right || !visit || right.live() !== visit.id || (phone && phone !== person.id)) throw changed();
      return person;
    },
  };
  // Python still performs the disk rename. Confirm a successful move under the same file ID.
  const { comments, reviews, renaming, moved, records, owned, sentBefore } = sharedDiscussions(host, {} as FormerComments);

  // A frozen recipient ID ties routing to its receipts across restart. The
  // logger receives no addresses, labels, provider detail or authored text.
  function trace(snapshot: string, event: "route" | "receipt", outcome: string) {
    if (!/^[0-9a-f]{32}$/.test(snapshot)) return;
    const name = "threads." + event;
    void invoke("logs.append_nexus_events", { entries: [{
      event: name, component: "lens.threads", trace_id: snapshot, summary: name, outcome,
    }] }).catch(() => {});
  }
  const { address, addressTogether } = comments;
  const receipt = comments.recordReceipt;
  const routed = <T extends Awaited<ReturnType<typeof address>>>(result: T) => {
    for (const target of result.recipients) {
      trace(target.snapshot_id, "route", target.delivery_state === "accepted_by_bus" || target.delivery_state === "delivered" ? "already_sent" : "addressed");
    }
    return result;
  };
  comments.address = async (...args) => routed(await address(...args));
  comments.addressTogether = async (sends) => (await addressTogether!(sends)).map(routed);
  comments.recordReceipt = async (...args) => {
    const result = await receipt(...args);
    trace(result.entry_recipient_id, "receipt", result.state);
    return result;
  };

  /** An agent on another computer. Only the Gateway has the way there. */
  async function elsewhere({ agentId, name, text, number, metadata }: Parameters<Parameters<typeof commentDelivery>[0]["elsewhere"]>[0]): Promise<Taken> {
    const right = latest;
    if (!right?.live() || !right.hasGateway()) return { state: "not_reached" };
    try {
      const { status, body } = await right.ask("/api/v1/messages", 15_000,
        { to: { verb: "dm", agentId, name }, body: text, idempotencyKey: number, ...(metadata && { metadata }) });
      const { messageId, error } = (body ?? {}) as { messageId?: unknown; error?: { message?: unknown } };
      if (status >= 200 && status < 300 && typeof messageId === "string" && messageId) return { state: "sent", messageId };
      if (status >= 400 && status < 500) return { state: "refused", reason: typeof error?.message === "string" ? error.message : "Nexus refused it (" + status + ")." };
    } catch { /* It may have gone out. */ }
    return { state: "unknown" };
  }
  const deliveryStatesOn = () =>
    typeof parts.deliveryStatesEnabled === "function"
      ? parts.deliveryStatesEnabled()
      : parts.deliveryStatesEnabled === true;
  const delivery = commentDelivery({
    messages: parts.messages, person: personNow, elsewhere, warn,
    source: () => visit?.source ?? null, live: currentId,
    boot: () => visit?.daemonBootId,
    localGateway: () => visit?.localGateway ?? null,
    deliveryStatesEnabled: deliveryStatesOn,
    address: (entryId, recipients) => comments.address(entryId, recipients),
    addressTogether: (sends) => comments.addressTogether!(sends),
    record: (snapshotId, answer) => comments.recordReceipt(snapshotId, answer),
    prepare: async thread => { await history?.renew(thread); },
    async still({ threadId, entryId, snapshotId }) {
      const now = visit;
      if (!now) throw changed();
      let found: Found & { owner: Owner };
      try {
        found = await now.lookup({ threadId });
      } catch (error) {
        if (error instanceof LensStoreError && ["not_found", "file_moved"].includes(error.kind)) return "What it is about is not there any more.";
        throw error;
      }
      const { thread, owner } = found;
      sentBefore({ threadId, kind: thread.subject_kind, key: thread.subject_key, projectId: thread.project_id, entryId, snapshotId });
      return thread.state !== "open" || subjectClosure(owner) ? "The discussion was closed before it could be sent." : null;
    },
  });
  comments.deliver = delivery.deliver;
  comments.deliverTogether = delivery.deliverTogether;
  /** A comment that says whom it goes to is sent from here. Whoever saved it may be gone by the time it is. */
  const sendSaved = (entryId: string, send: CommentSendInput | undefined) => {
    if (send) void delivery.deliver(entryId, send).catch(() => { if (visit) warn("threads.delivery.failed"); });
  };
  const { append, openWithEntry } = comments;
  const keepFiles = ({ attachments }: Pick<Awaited<ReturnType<typeof append>>, "attachments">) => {
    if (attachments?.length) void parts.commentFiles?.keep(attachments.map(({ attachment_id }) => attachment_id)).catch(() => warn("threads.files.keep_failed"));
  };
  comments.append = async (threadId, input) => {
    const entry = await append(threadId, input);
    keepFiles(entry);
    sendSaved(entry.id, input.deliver);
    return entry;
  };
  const note = reviews?.note;
  if (reviews && note) {
    reviews.note = async (ref, input) => {
      const opened = await note(ref, input);
      keepFiles(input);
      return opened;
    };
  }
  comments.openWithEntry = async (subject, options, first) => {
    const saved = await openWithEntry!(subject, options, first);
    keepFiles(saved.entry);
    sendSaved(saved.entry.id, first.deliver);
    return saved;
  };

  // Every start reads all answers again, so what could not be placed is known again too.
  const unplaced = new Map<string, NonNullable<ReplyPlacement["reason"]>>();
  const placementListeners = new Set<() => void>();
  function placement({ messageId, reason }: ReplyPlacement) {
    if (unplaced.get(messageId) === (reason ?? undefined)) return;
    unplaced.delete(messageId);
    if (reason) unplaced.set(messageId, reason);
    if (unplaced.size > MAX_UNPLACED) unplaced.delete(unplaced.keys().next().value!);
    for (const listener of [...placementListeners]) listener();
  }
  comments.unplacedAnswers = async () => Object.fromEntries(unplaced);
  const subscribeChanges = comments.subscribeChanges;
  comments.subscribeChanges = invalidate => {
    const stop = subscribeChanges?.(invalidate);
    placementListeners.add(invalidate);
    return () => { placementListeners.delete(invalidate); stop?.(); };
  };

  /** Before anybody can write: an old number in a ticket or a note never names a new discussion. */
  async function numbersGoOn(store: LensStoreTransport) {
    const value = parts.lastNumber ?? 0;
    const { rows: [row], revision } = await store.read({ subject: "lens", table: "ref_counters", filter: [...COUNTER], limit: 1 });
    if (Number(row?.value ?? 0) >= value) return;
    // When somebody else counts at the same moment, nothing is written, and the connection is made anew.
    const expectChanges = { min: 1, max: 1 };
    await store.batch({ subject: "lens", mutationId: crypto.randomUUID(), expectedRevision: revision, operation: "comments.numbers_go_on",
      operations: [row
        ? { table: "ref_counters", op: "update", set: { value }, filter: [...COUNTER, { col: "value", op: "eq", value: row.value }], expectChanges }
        : { table: "ref_counters", op: "insert", row: { name: "thread", value }, expectChanges }] });
  }

  let local: { boot: string; url: string } | null = null;
  async function connect(): Promise<Connection> {
    const found = await parts.gateway();
    if (!running || !found) throw changed();
    const right = latest = access(sourceOf(found.url), found.token, found.daemonBootId, found.localGateway);
    const { source, live } = right;
    if (!found.daemonBootId || local?.boot !== found.daemonBootId) local = null;
    if (found.daemonBootId && (found.localGateway || found.token)) {
      local = { boot: found.daemonBootId, url: sourceOf(found.localGateway ?? source) };
    }
    let storage: ReturnType<typeof storeFeed>;
    try {
      storage = storeFeed(await parts.storage(right), live, right.signal);
      const { store } = storage;
      for (const [table, column] of NEEDED) await store.read({ subject: "lens", table, columns: [column], limit: 1 });
      old = false;
      pluginRequired = false;
    } catch (error) {
      // It answered, and does not know what comments need.
      old = error instanceof LensStoreError && !["unavailable", "conflict", "plugin_required"].includes(error.kind);
      throw error;
    }
    await numbersGoOn(storage.store);
    const { follow } = storage;
    const { name, named } = agentNames(parts.messages.name);
    const store = named(storage.store);
    const feed = follow();
    feed.catch(() => {});
    const placed = fileDiscussions(store, projects, files, live);
    const links = async (projectId: string | null) =>
      (projectId === null ? [] : (await projects.get(projectId)).runtime_links as Links);
    async function lookup(query: { ref: string } | { threadId: string }) {
      let owner: Owner | undefined;
      const find = discussionLookup(store, { generation: live, async resolve({ kind, key, projectId }) {
        if (kind === "task" || kind === "decision") owner = await boardOwner(board, live, kind, key);
        else if (kind === "element") owner = elementOwner(live, key);
        else if (kind === "file" || kind === "file_range" || kind === "file_mark") {
          // The ID leads to the file, also when no list has shown it yet.
          await placed.known(key, projectId);
          owner = await placed.owner(key, kind, false);
        } else throw new LensStoreError("not_found", "These discussions are not available yet");
        return owner;
      } });
      return { ...await find(query), owner: owner! };
    }
    return { right, feed, now: { id: right.live() ?? 0, store, source, daemonBootId: found.daemonBootId, localGateway: local?.url ?? null, links, lookup,
      name: async agentId => humanAgentName(await name(agentId), agentId),
      ticket: key => boardOwner(board, live, "task", key),
      async resolve(discussion) {
        try {
          const { thread, owner } = await lookup(typeof discussion === "string" ? { ref: discussion } : discussion);
          const { subject, kind, key, projectId, subjectRef, closedReason, assertCurrent } = owner;
          return { subject, kind, key, projectId, subjectRef, closedReason: closedReason ?? null, assertCurrent,
            threadId: thread.id, ref: thread.ref, links: await links(projectId) };
        } catch (error) {
          // One that is out of reach must not hold back the answers to others.
          if (error instanceof LensStoreError && ["not_found", "file_moved"].includes(error.kind)) return null;
          throw error;
        }
      } } };
  }

  /** Answers of every agent, for as long as this connection lasts, and what is still owed to them. */
  function hear({ now, right }: Connection) {
    void delivery.resume(now.store).catch(() => { if (right.live()) warn("threads.delivery.resume_failed"); });
    void agentAnswers({
      store: now.store, source: now.source, localGateway: now.localGateway, messages: parts.messages, person: personNow, live: right.live, signal: right.signal,
      resolve: now.resolve, warn,
      placement(event) { placement(event); parts.replyPlacement?.(event); },
      deliverySettled(notice) { return delivery.settled(now.store, notice); },
    }).run();
  }

  type Relink = { id: string; former: CommentRecipientIdentity; next: CommentRecipientIdentity };
  let relinking: Promise<boolean> = Promise.resolve(true);
  /** Something may still wait: looked at again every few seconds. */
  let again = false;
  /**
   * An agent's link moved in Python: the owners of files and the recipients follow here. Python keeps each one until
   * it is done, so it is tried again after a failure and after a restart. In the order of the project, one at a time.
   */
  function relinked(connection: Connection | null): Promise<boolean> {
    return relinking = relinking.then(async () => {
      if (!connection?.right.live()) return false;
      const waiting = new Set<string>();
      for (const { id, former, next } of await invoke("board.discussion_relinks", {}) as Relink[]) {
        if (waiting.has(former.project_id)) continue;
        try {
          await relinkProjectRecipient(connection.now.store, former, next);
          await invoke("board.discussion_relinks", { done: id });
        } catch {
          waiting.add(former.project_id);
        }
      }
      return !waiting.size;
    }).catch(() => false);
  }

  /** A ticket or decision that was finished. `body`: what its discussions say about it. */
  type Outcome = { id: string; kind: "task" | "decision"; key: string; projectId: string | null; ref: string | null; state: string; body?: string; at: number };
  let draining = Promise.resolve(true);
  function outcomes(connection: Connection | null) {
    return draining = draining.then(async () => {
      if (!connection?.right.live()) return false;
      const pending = await invoke("board.discussion_outcomes", {}) as Outcome[];
      const waiting = new Set<string>();
      for (const event of pending) {
        const { kind, key } = event;
        if (waiting.has(key)) continue;
        try {
          const assertCurrent = async () => { if (!connection.right.live()) throw changed(); };
          await assertCurrent();
          const close = await prepareTerminalClose(connection.now.store, {
            kind, subject: boardThreadSubject(kind, key), key,
            projectId: event.projectId, subjectRef: event.ref, assertCurrent,
          }, event.state, { mutationId: kind + "-" + event.id, nowMs: event.at * 1000 }, event);
          await close();
          await assertCurrent();
          await invoke("board.discussion_outcomes", { done: event.id });
        } catch {
          waiting.add(key);
        }
      }
      return !waiting.size && pending.length < 32;
    }).catch(() => false);
  }

  let stir = () => {};
  async function attend(connection: Connection) {
    const { feed, right: { live, signal } } = connection;
    hear(connection);
    again = true;
    // Bound once. Every turn only has its own wait, which ends with it.
    let lost: { error: unknown } | undefined;
    feed.catch(error => { lost = { error }; stir(); });
    signal.addEventListener("abort", () => stir(), { once: true });
    while (live()) {
      const stirred = new Promise<void>(resolve => { stir = resolve; });
      if (lost) throw lost.error;
      if (again) again = !await relinked(connection);
      const done = await outcomes(connection);
      if (!done && live()) warn("threads.decision.pending");
      // The Board, the Gateway and Python tell when there is more to do. Only what failed is tried again by itself.
      const retry = done && !again ? undefined : setTimeout(() => stir(), CHECK_MS);
      if (live()) await stirred;
      clearTimeout(retry);
    }
  }

  async function run() {
    let said = false;
    let failed = 0;
    while (running) {
      const before = changes;
      try {
        const connection = await connect();
        if (!running) return;
        if (!connection.right.live()) throw changed();
        said = false;
        failed = 0;
        attended = connection;
        setVisit(connection.now);
        void history?.tidy();
        await attend(connection);
      } catch (error) {
        pluginRequired = error instanceof LensStoreError && error.kind === "plugin_required";
        if (!said && running) warn("threads.host.unavailable");
        said = true;
      }
      latest?.end();
      attended = null;
      if (!running) break;
      if (pluginRequired || ++failed > TRIES) {
        // Never poll a missing plugin, nor a Nexus that stays away: it tells when it is there, and whoever wants to
        // write tries again. A file change racing startup also counts.
        if (before === changes) await new Promise<void>(resolve => { wakePlugin = resolve; });
        wakePlugin = undefined;
      } else await pause(AGAIN_MS);
    }
  }
  // A finished ticket or an answered decision may have left something to close.
  facts.onBoardChange(() => stir());
  let unwatch: (() => void) | undefined;
  let attended: Connection | null = null;

  return {
    comments: comments as LensCommentsRuntime, reviews, renaming, moved, records, owned,
    ownerId,
    async asPhoneOwner<T>(owner: string, run: () => Promise<T>) {
      const right = latest;
      if (!right || !visit || right.live() !== visit.id) throw changed();
      if (await ownerId() !== owner || right.live() !== visit?.id) throw changed();
      return phoneAuthor.run(owner, run);
    },
    /** For the main process only: the connection that a reply from the command line goes through. Null without one. */
    visit: () => visit,
    /** Nexus is there, but it is an older one. */
    tooOld: () => old,
    pluginRequired: () => pluginRequired,
    retryPlugin,
    outcomes: () => outcomes(attended),
    /** Python has moved an agent's link. False when its files and discussions still have to follow; that is tried again. */
    async relinked() {
      const done = await relinked(attended);
      if (!done) { warn("threads.relink.pending"); again = true; stir(); }
      return done;
    },
    /** The Board says which ticket or decision changed, or null when any may have. */
    boardChanged: facts.told,
    /** Whether 3-state post-acceptance delivery status is enabled by the connected bridge. */
    deliveryStates: deliveryStatesOn,
    start() {
      if (running) return;
      running = true;
      unwatch = parts.onGatewayChange?.(() => {
        changes++;
        retryPlugin();
        void latest?.check().catch(() => {});
        // Or its plugin was switched off or taken away. One question tells, and ends the connection if it was.
        void attended?.now.store.receipt("lens").catch(() => {});
        stir();
      });
      void facts.start();
      void run();
    },
    stop() {
      running = false;
      facts.stop();
      retryPlugin();
      unwatch?.();
      latest?.end();
    },
  };
}
export type SharedDiscussionsHost = ReturnType<typeof sharedDiscussionsHost>;
