// A stand-in for the store of attachments and a comments port that takes files, for tests and
// browser checks. Nothing is uploaded: a test says how far each file is.
import type { CommentEntryView, CommentsPort, CommentThreadView, CommentMentionView } from "../comments/CommentsPort";
import type { AttachmentRef, AttachmentState, AttachmentStore } from "./AttachmentStore";

export const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

export type AttachmentStoreStandIn = AttachmentStore & {
  put(ref: AttachmentRef, state: AttachmentState | null, picture?: string): void;
  set(id: string, state: AttachmentState): void;
  readonly removed: string[];
  readonly retried: string[];
  readonly paths: Map<string, string>;
};

export function attachmentStoreStandIn(limits = { count: 10, bytes: 50 * 1024 * 1024 }): AttachmentStoreStandIn {
  const states = new Map<string, AttachmentState | null>();
  const pictures = new Map<string, string | Promise<string>>();
  const listeners = new Map<string, Set<() => void>>();
  const tell = (id: string) => [...listeners.get(id) ?? []].forEach((run) => run());
  let added = 0;
  const store: AttachmentStoreStandIn = {
    limits, removed: [], retried: [], paths: new Map(),
    add(file) {
      const ref = { id: `file-${++added}`, name: file.name, type: file.type, size: file.size };
      states.set(ref.id, { status: "waiting" });
      if (file.type.startsWith("image/")) {
        pictures.set(ref.id, file.arrayBuffer().then((bytes) =>
          `data:${file.type};base64,${btoa(Array.from(new Uint8Array(bytes), (byte) => String.fromCharCode(byte)).join(""))}`));
      }
      return ref;
    },
    put(ref, state, picture) {
      states.set(ref.id, state);
      if (picture) pictures.set(ref.id, picture);
      tell(ref.id);
    },
    set(id, state) {
      states.set(id, state);
      tell(id);
    },
    state: (id) => states.get(id) ?? null,
    subscribe(id, listener) {
      const all = listeners.get(id) ?? new Set();
      listeners.set(id, all.add(listener));
      return () => { all.delete(listener); };
    },
    retry(id) {
      store.retried.push(id);
      store.set(id, { status: "waiting" });
    },
    remove(id) {
      store.removed.push(id);
      states.delete(id);
    },
    picture: async (id) => await pictures.get(id) ?? null,
    locate: async (id) => store.paths.get(id) ?? null,
  };
  return store;
}

/** One subject's discussions in memory. `refuse`: the next saves fail. */
export function commentsPortStandIn(store: AttachmentStore | null) {
  const threads: { thread: CommentThreadView; entries: CommentEntryView[] }[] = [];
  const saves: { threadId: string; body: string; attachments: readonly AttachmentRef[] | undefined; mentions?: readonly CommentMentionView[] }[] = [];
  const control = { refuse: false, saves, threads };
  const page = () => threads.map(({ thread, entries }) => ({
    thread: { ...thread, entryCount: entries.length }, entries: [...entries], olderEntries: null, recipients: [], repliers: [],
  }));
  function save(threadId: string, body: string, attachments?: readonly AttachmentRef[], author: CommentEntryView["author"] = { kind: "user", label: "User" }) {
    const held = threads.find(({ thread }) => thread.id === threadId)!;
    const number = held.entries.length + 1;
    const entry: CommentEntryView = {
      id: `${threadId}-${number}`, alias: `${held.thread.alias}#${number}`, number, threadId, author, provenance: author.kind === "agent" ? "relay" : "local",
      body, createdAt: Date.now() - 60_000, delivery: [], ...(attachments?.length ? { attachments } : {}),
    };
    held.entries.push(entry);
    return entry;
  }
  function open(): CommentThreadView {
    const number = threads.length + 1;
    const thread: CommentThreadView = {
      id: `t${number}`, alias: `TH-${number}`, state: "open", title: null, subjectAlias: "T-1", entryCount: 0, createdAt: Date.now(), closedAt: null,
    };
    threads.unshift({ thread, entries: [] });
    return thread;
  }
  const port = {
    ...(store ? { attachments: store } : {}),
    listThreads: async () => ({ threads: page(), olderThreads: null }),
    listEntries: async (threadId: string) => ({ threadId, entries: threads.find(({ thread }) => thread.id === threadId)?.entries ?? [], olderEntries: null }),
    openThread: async () => open(),
    appendComment: async (
      threadId: string,
      body: string,
      _answers?: unknown,
      _requestId?: string,
      _send?: unknown,
      attachments?: readonly AttachmentRef[],
      mentions?: readonly CommentMentionView[],
    ) => {
      if (control.refuse) throw new Error("The store did not answer.");
      saves.push({ threadId, body, attachments, ...(mentions ? { mentions } : {}) });
      const created = save(threadId, body, attachments);
      if (mentions?.length) created.mentions = mentions.map((mention) => ({ kind: "nexus-agent", ...mention }));
      return created;
    },
    closeThread: async () => { throw new Error("not here"); },
    reopenThread: async () => { throw new Error("not here"); },
    listRecipients: async () => [],
    subscribe: () => () => undefined,
  } as unknown as CommentsPort;
  return { port, control, open, save };
}
