import { discussionFile, fileIdentities, type FileReference } from "../files/identity";
import type { CommentAttachment, CommentEntry } from "../runtime/types/comments";
import type { ReviewFile, ReviewSuggestionStatus, ReviewTextEdit, ReviewVersionKind } from "../runtime/types/reviews";
import { locationKey } from "../files/location";
import { childAddress, parseEntryAddress } from "../threads/entryAddress";
import { fileThreadOwner } from "../threads/fileOwner";
import { validateAttachments } from "../threads/storage/attachments";
import { nextEntryAddress } from "../threads/storage/entryAddress";
import { fileId as validFileId } from "../threads/subjects";
import { isOnItsWay } from "../threads/unsent";
import { LensStoreError, type LensRow, type LensStoreTransport, type LensWriteOp } from "../threads/storage/transport";
import type { ReviewHost } from "./host";
import { exportedReview, isPlain } from "./exported";
import { author, hashOf, mediaOf, MOST_EDIT_BYTES, noteText, place, returnedFile, savedVersion, suggestion, suggestionStatus, textEdits, versionNumber,
  type ReturnedFile, type SaveInput, type SuggestionInput } from "./input";
import { byAddress, isRequest, readMark } from "./marks";
import { pendingSend, type AgentLinks, type VerifiedAgent } from "./returns";
import { applyEdits, check, eq, insert, newId, one, reader, readMarks, readSuggestions, readVersions, type Reader, type StoredVersion,
  type SuggestionDetails } from "./rows";

const ATTEMPTS = 3;
// These prove that nothing was stored and that the state read before is no longer
// the newest. A "conflict" is only one of them when it was seen before the write.
const REFUSED = ["stale_revision", "conflict", "ref_counter_conflict", "file_identity_conflict"];
// So do these, but a second try would not help. After every other error the write may have happened.
const NOT_STORED = [...REFUSED, "forbidden", "constraint_violation", "precondition_failed", "invalid_params", "unauthorized", "unsupported", "rate_limited", "mutation_id_conflict"];

/** Nobody can say whether the write happened. It is neither repeated nor called failed. */
export class UnclearWrite extends Error {
  constructor(cause: unknown) {
    super("It is not clear whether this was saved. Look at the review again before you repeat it.", { cause });
    this.name = "UnclearWrite";
  }
}

export type ReviewRef = { fileId: string; projectId: string | null };
/** The review as today's screens read it, and the ID by which it is asked for from now on. */
export type OpenReview = ReviewFile & { file_id: string };
type Author = { id: string; label: string };

const sha256 = (text: string) => hashOf(new TextEncoder().encode(text));

/**
 * Reviews of files in the shared store. The host hands in the store and the
 * files; nothing here knows a window. Construct once per authenticated visit.
 */
export function reviewCommands(store: LensStoreTransport, host: ReviewHost) {
  const generation = host.source.generation();
  const current = () => {
    if (generation === null || host.source.generation() !== generation) throw new LensStoreError("conflict", "Lens source changed");
  };

  /** Refused by the store. The very same words would only be refused again. */
  const forGood = new WeakSet<Error>();
  /** Two rows are shared by all files. When one is there now that was not there before, somebody else was first. */
  async function takenMeanwhile(subject: string, operations: readonly LensWriteOp[]) {
    for (const item of operations) {
      if (item.op !== "insert" || !item.row) continue;
      const { name, project_id, location } = item.row;
      const filter = item.table === "ref_counters" ? [eq("name", name)] : item.table === "file_identities"
        ? [eq("location", location), project_id === null ? { col: "project_id", op: "is_null" as const } : eq("project_id", project_id)] : null;
      if (filter && (await store.read({ subject, table: item.table, filter, limit: 1 })).rows.length) return true;
    }
    return false;
  }

  /** One write. When its answer is lost the store is asked whether it happened; it is never sent twice. */
  async function commit(subject: string, revision: number, operation: string, operations: LensWriteOp[]) {
    current();
    const mutationId = crypto.randomUUID();
    try {
      await store.batch({ subject, mutationId, expectedRevision: revision, operation: "comments." + operation, visibility: "shared", operations });
    } catch (error) {
      if (error instanceof LensStoreError && NOT_STORED.includes(error.kind)) {
        if (error.kind === "constraint_violation" && await takenMeanwhile(subject, operations)) {
          throw new LensStoreError("stale_revision", "Somebody else was first");
        }
        if (error.kind === "conflict") forGood.add(error);
        throw error;
      }
      const { found } = await store.receipt(mutationId).catch(() => { throw new UnclearWrite(error); });
      if (!found) throw error;
    }
  }

  // For the last few files only: details can be large.
  const details = new Map<string, SuggestionDetails>();
  function detailsOf(fileId: string): SuggestionDetails {
    const known = details.get(fileId) ?? new Map();
    details.delete(fileId);
    details.set(fileId, known);
    if (details.size > 4) details.delete(details.keys().next().value!);
    return known;
  }

  const unclear = new Map<string, readonly string[]>();
  /**
   * Gives a new row its IDs. When it stayed unclear whether they were stored, the same words again get the
   * same IDs, so that they are found and not written a second time. `again` is true then.
   */
  async function withIds<T>(what: unknown, run: (ids: readonly string[], again: boolean) => Promise<T>): Promise<T> {
    const key = JSON.stringify(what);
    const known = unclear.get(key);
    const ids = known ?? [newId(), newId()];
    try {
      const result = await run(ids, !!known);
      unclear.delete(key);
      return result;
    } catch (error) {
      if (error instanceof UnclearWrite) unclear.set(key, ids);
      throw error;
    }
  }

  async function again<T>(run: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      current();
      try {
        return await run();
      } catch (error) {
        if (attempt >= ATTEMPTS || !(error instanceof LensStoreError) || !REFUSED.includes(error.kind) || forGood.has(error)) throw error;
      }
    }
  }

  /** Whose file this is, under its own path: two names of one file are one review. */
  async function owned(path: string, projectId: string | null) {
    mediaOf(path);
    const owner = await fileThreadOwner(host.source, path, projectId);
    mediaOf(owner.path);
    return owner;
  }
  type Owned = Awaited<ReturnType<typeof owned>>;
  async function located({ fileId, projectId }: ReviewRef): Promise<FileReference> {
    const ref = await fileIdentities(store).locate({ fileId: validFileId(fileId), projectId });
    return ref ?? moved();
  }
  const moved = (): never => { throw new LensStoreError("not_found", "This file was moved or has no review"); };
  /** The named file and its owner now. A name whose place means another file by now is not followed. */
  async function named(ref: ReviewRef, project: string | null = null) {
    const at = await located(ref);
    const owner = await owned(at.path, at.projectId ?? project);
    if (locationKey(owner.path) !== locationKey(at.path)) moved();
    // Only a file without a project is taken into one.
    if (at.projectId !== null && owner.projectId !== at.projectId) {
      throw new LensStoreError("not_found", "This file belongs to another project now. Open it again there.");
    }
    return { at, owner };
  }

  function versionRow(fileId: string, number: number, now: number, content: Pick<StoredVersion, "source_hash" | "byteSize" | "mimeType">,
    row: { fingerprint: string; author: string; kind: ReviewVersionKind; editsFrom?: number; summary?: string }): LensRow {
    return {
      file_id: fileId, version_number: number, fingerprint: row.fingerprint, content_sha256: content.source_hash,
      byte_size: content.byteSize, mime_type: content.mimeType, storage_kind: "local_cas", blob_ref: content.source_hash,
      edits_from: row.editsFrom ?? number, author_label: row.author, kind: row.kind, summary: row.summary ?? "", merged_count: 1,
      created_at: now, updated_at: now,
    };
  }

  /** The file as it is now, kept as a version's bytes. */
  async function taken(path: string, expected: string | null = null) {
    const { mime, mostBytes } = mediaOf(path);
    if (await host.disk.stamp(path) === null) {
      throw new LensStoreError("not_found", "This file is gone. Its notes and saved versions are still here.");
    }
    const { bytes, stamp } = await host.disk.read(path, mostBytes);
    const source_hash = await host.versions.publish(bytes);
    if (expected !== null && source_hash !== expected) {
      throw new Error("Saved file changed on disk before history could record the save receipt.");
    }
    return { source_hash, byteSize: bytes.byteLength, mimeType: mime, stamp };
  }

  /** The last thing before the write: the disk still holds what was read. */
  async function unchanged(path: string, stamp: string) {
    if (await host.disk.stamp(path) !== stamp) throw new LensStoreError("conflict", "The file changed while it was read");
  }

  /** Takes a changed file in as a version. The bytes are written and flushed before a row names them. */
  async function observe(owner: Owned, expected?: string): Promise<FileReference> {
    const { path, projectId } = owner;
    // An expected file is never exchanged for the one that has its place by now. The binding is
    // checked again by its own operation in the very write that needs it.
    const binding = await discussionFile(store, { path, projectId }, expected);
    const { ref } = binding;
    const subject = "file:" + ref.fileId;
    const db = reader(store, subject);
    const now = Date.now() / 1000;
    // The state of the review first, then the bytes: what somebody else saves meanwhile makes this one stale.
    const before = await db.first("review_files", [eq("file_id", ref.fileId)]);
    const adopting = binding.operations.length > 1;
    const stamp = await host.disk.stamp(path);
    if (stamp === null && !before) throw new LensStoreError("not_found", "File not found");
    // Versions stay readable after the file itself is gone.
    if (!adopting && (stamp === null || before?.disk_stamp === stamp)) return ref;
    if (stamp === null) {
      await owner.assertCurrent();
      await commit(subject, db.revision(), "review_observe", binding.operations);
      return ref;
    }
    const { stamp: readStamp, ...content } = await taken(path);
    const newest = await db.first("review_versions", [eq("file_id", ref.fileId)], [{ col: "version_number", dir: "desc" }]);
    const operations = [...binding.operations];
    const disk = { disk_sha256: content.source_hash, disk_stamp: readStamp, updated_at: now };
    operations.push(before
      ? { table: "review_files", op: "update", set: disk, filter: [eq("file_id", ref.fileId), eq("disk_stamp", before.disk_stamp)], expectChanges: one }
      : insert("review_files", { file_id: ref.fileId, ...disk }));
    if (before?.disk_sha256 !== content.source_hash) {
      const number = newest ? Number(newest.version_number) + 1 : 1;
      operations.push(insert("review_versions", versionRow(ref.fileId, number, now, content,
        { fingerprint: content.source_hash, author: "File", kind: newest ? "manual" : "initial" })));
    }
    await owner.assertCurrent();
    await unchanged(path, readStamp);
    await commit(subject, db.revision(), "review_observe", operations);
    return ref;
  }

  async function view(file: FileReference, created: string | null = null, db = reader(store, "file:" + file.fileId)): Promise<OpenReview> {
    const subject = "file:" + file.fileId;
    const versions = await readVersions(db, file.fileId);
    check(versions.length);
    const marks = [];
    for (const mark of await readMarks(db, file.fileId)) marks.push(byAddress(await readMark(db, subject, file, mark)));
    return {
      file_id: file.fileId, path: file.path, project_id: file.projectId, marks,
      suggestions: await readSuggestions(db, file, detailsOf(file.fileId)), sidecar_error: null,
      created_thread_id: created, versions: versions.map(({ byteSize, mimeType, editsFrom, ...version }) => version),
    };
  }

  /** Where this file is now, or null when it is nowhere. */
  async function placeOf(file: ReviewRef): Promise<FileReference | null> {
    try {
      return (await named(file)).at;
    } catch (error) {
      if (error instanceof LensStoreError && error.kind === "not_found") return null;
      throw error;
    }
  }

  const stillAt = (file: FileReference) => async () => (await placeOf(file))?.path === file.path;

  /** The review with its copy beside the file brought up to date. A copy that fails is said and loses nothing. */
  async function shown(file: FileReference, created: string | null = null, attempt = 1): Promise<OpenReview> {
    const db = reader(store, "file:" + file.fileId);
    const review = await view(file, created, db);
    const pinned = review.marks.length > 0 || !!await db.first("review_marks", [eq("file_id", file.fileId)]);
    if (isPlain(review, pinned) && !await host.exports.known(file.fileId)) return review;
    const former = await host.exports.former(file.fileId, file.path);
    if (former) return { ...review, former_copy: former };
    const sidecar_error = await host.exports.write(file.fileId, file.path, exportedReview(review),
      stillAt(file));
    // Something newer may have been written out while this one was on its way.
    const now = reader(store, "file:" + file.fileId);
    await now.first("review_files", [eq("file_id", file.fileId)]);
    if (now.revision() !== db.revision() && attempt < ATTEMPTS) return shown(file, created, attempt + 1);
    return { ...review, sidecar_error };
  }
  /** After a write that is stored. A failing read must not look like a failed write. */
  async function stored(file: FileReference, created: string | null = null): Promise<OpenReview> {
    try {
      return await again(async () => {
        const place = await placeOf(file);
        return place ? shown(place, created) : view(file, created);
      });
    } catch (cause) {
      throw new Error("This was saved, but the review could not be read again. Open it again to see it.", { cause });
    }
  }

  type Change = { file: FileReference; subject: string; db: Reader; versions: StoredVersion[]; now: number };
  /** Every change starts from the newest file and one state of the review, and is tried again when that moved on. */
  async function change<T>(ref: ReviewRef, operation: string,
    prepare: (change: Change) => Promise<{ operations: LensWriteOp[]; result: T }>, project: string | null = null): Promise<{ file: FileReference; result: T }> {
    let mine = ref;
    return again(async () => {
      const { owner } = await named(mine, project);
      const file = await observe(owner, mine.fileId);
      mine = { fileId: file.fileId, projectId: file.projectId };
      const place = await discussionFile(store, file, file.fileId);
      const subject = "file:" + file.fileId;
      const db = reader(store, subject);
      const versions = await readVersions(db, file.fileId);
      const { operations, result } = await prepare({ file, subject, db, versions, now: Date.now() });
      if (operations.length) {
        await owner.assertCurrent();
        await commit(subject, db.revision(), operation, [...place.operations, ...operations]);
      }
      return { file, result };
    });
  }
  function versionOf(versions: StoredVersion[], number: number): StoredVersion {
    const version = versions[versionNumber(number) - 1];
    if (!version) throw new Error("Unknown file review version");
    return version;
  }
  async function markOf(db: Reader, fileId: string, threadId: string) {
    const mark = (await readMarks(db, fileId)).find((item) => item.threadId === threadId);
    if (!mark) throw new Error("Unknown review mark on this file");
    return mark;
  }
  const linksOf = async (projectId: string | null) =>
    (projectId === null ? [] : (await host.source.projects.get(projectId)).runtime_links as AgentLinks);
  const suggested = (id: string, file: FileReference, threadId: string | null, base: string, args: ReturnType<typeof suggestion>, at: number) => ({
    id, file_id: file.fileId, thread_id: threadId, author_label: args.author, summary: args.summary,
    base_sha256: base, kind: args.kind, page: args.page, rect_json: args.rect, before_text: args.before, after_text: args.after,
    anchor_key: args.anchorKey, payload_json: args.payload, status: "pending", created_at: at / 1000, updated_at: at / 1000,
  });
  const localNote = (id: string, threadId: string, address: string, number: number, body: string, by: Author, now: number) =>
    insert("comment_entries", { id, thread_id: threadId, address, number, kind: "note", body, created_at: now / 1000,
      author_type: "user", author_id: by.id, author_label: by.label, source: "local_user", metadata_json: '{"v":1,"mentions":[]}' });

  return {
    /**
     * The person opens a review. A file without an ID gets one here, together with its first version.
     * The answer names the file; every other command asks by that name.
     */
    async open(input: { path: string; projectId?: string | null } | ReviewRef): Promise<OpenReview> {
      const args = { ...input };
      return again(async () => {
        if ("fileId" in args) return shown(await observe((await named(args)).owner, args.fileId));
        return shown(await observe(await owned(args.path, args.projectId ?? null)));
      });
    },

    /** For lists and previews: the review as it is stored, or null. Gives no ID, takes nothing in, writes no copy. */
    async peek(input: { path: string; projectId?: string | null }): Promise<OpenReview | null> {
      const args = { ...input };
      return again(async () => {
        const owner = await owned(args.path, args.projectId ?? null);
        const file = await fileIdentities(store).lookup({ path: owner.path, projectId: owner.projectId });
        if (!file || !await reader(store, "file:" + file.fileId).first("review_files", [eq("file_id", file.fileId)])) return null;
        return view(file);
      });
    },

    /** What Lens keeps for this file, asked before it gets another name. Any file has an answer; asking starts no record. */
    async records(input: { path: string; projectId?: string | null }): Promise<{ comments: number; earlier_versions: boolean }> {
      const args = { ...input };
      return again(async () => {
        const owner = await fileThreadOwner(host.source, args.path, args.projectId ?? null);
        const file = await fileIdentities(store).lookup({ path: owner.path, projectId: owner.projectId });
        if (!file) return { comments: 0, earlier_versions: false };
        const db = reader(store, "file:" + file.fileId);
        const discussions = await db.all("comment_threads", [eq("subject_kind", "file"), eq("subject_key", file.fileId)], [{ col: "id" }], 2000, ["id"]);
        const pins = await db.all("review_marks", [eq("file_id", file.fileId), eq("hidden", 0)], [{ col: "mark_number" }], 2000, ["thread_id"]);
        // The first version is the file as it is; only what came before it can be left behind.
        const later = await db.first("review_versions", [eq("file_id", file.fileId), eq("version_number", 2)], undefined, ["version_number"]);
        return { comments: discussions.length + pins.length, earlier_versions: !!later };
      });
    },

    /** The person asked to replace the copy from before, which is still the one that was shown. */
    async replaceCopy(ref: ReviewRef, former: string): Promise<OpenReview> {
      return again(async () => {
        const { at: file } = await named(ref);
        const review = await view(file);
        const failure = await host.exports.replace(file.fileId, file.path, exportedReview(review), former, stillAt(file));
        return failure ? { ...await shown(file), sidecar_error: failure } : shown(file);
      });
    },

    /** Brings the copy beside the file up to date after its discussions changed. */
    async exportCopy(ref: ReviewRef): Promise<string | null> {
      return again(async () => (await shown(await located(ref))).sidecar_error);
    },

    /** Another computer without the file reads the notes and versions only; nothing is taken in. */
    async read(ref: ReviewRef): Promise<OpenReview> {
      return again(async () => view(await located(ref)));
    },

    async content(ref: ReviewRef, number: number): Promise<{ path: string; bytes: Uint8Array; mimeType: string; sha256: string }> {
      const { at: file } = await named(ref);
      const version = versionOf(await again(() => readVersions(reader(store, "file:" + file.fileId), file.fileId)), number);
      return { path: file.path, bytes: await host.versions.read(version.source_hash, version.byteSize), mimeType: version.mimeType, sha256: version.source_hash };
    },

    async note(ref: ReviewRef, input: { version: number; page: number; rect: unknown; key?: string | null; quote?: string | null;
      body: string; attachments?: CommentAttachment[]; author?: Author; projectId?: string }): Promise<OpenReview> {
      const attachments = validateAttachments(input.attachments);
      const body = noteText(input.body, attachments.length > 0);
      const at = place(input);
      const by = author(input.author);
      const version = versionNumber(input.version);
      return withIds(["note", ref.fileId, version, at, body, by, ...(attachments.length ? [attachments] : [])], async ([threadId, entryId], repeated) => {
        const { file } = await change(ref, "review_note", async ({ file, db, versions, now }) => {
          if (repeated && await db.first("review_marks", [eq("thread_id", threadId)])) return { operations: [], result: null };
          const { hash } = versionOf(versions, version);
          // Removed notes keep their number: a pin is never called by the number of another.
          const last = await db.first("review_marks", [eq("file_id", file.fileId)], [{ col: "mark_number", dir: "desc" }]);
          const known = await db.first("review_files", [eq("file_id", file.fileId)], undefined, ["former_mark_numbers"]);
          const number = Math.max(Number(last?.mark_number ?? 0), Number(known?.former_mark_numbers ?? 0)) + 1;
          const counter = await db.first("ref_counters", [eq("name", "thread")]);
          const reference = counter ? Number(counter.value) + 1 : 1;
          const subject = { kind: "file_mark", v: 1, fileId: file.fileId, version, contentHash: hash, number, ...at };
          return { result: null, operations: [
            counter
              ? { table: "ref_counters", op: "update", set: { value: reference }, filter: [eq("name", "thread"), eq("value", counter.value)], expectChanges: one }
              : insert("ref_counters", { name: "thread", value: reference }),
            insert("comment_threads", { id: threadId, ref_number: reference, subject_kind: "file_mark", subject_version: 1,
              subject_key: file.fileId, subject_json: JSON.stringify(subject), project_id: file.projectId, title: null, state: "open",
              created_at: now / 1000, closed_at: null }),
            insert("review_marks", { thread_id: threadId, file_id: file.fileId, mark_number: number, version_number: version }),
            localNote(entryId, threadId, childAddress("TH-" + reference, 1), 1, body, by, now),
            ...attachments.map((item, index) => insert("comment_entry_attachments", { entry_id: entryId, number: index + 1, ...item })),
          ] };
          // The project a note is written in takes in a file that has none.
        }, input.projectId ?? null);
        return stored(file, threadId);
      });
    },

    async edit(ref: ReviewRef, input: { version: number; edits: ReviewTextEdit[]; author?: Author }): Promise<OpenReview> {
      const edits = textEdits(input.edits);
      const by = author(input.author);
      const asked = versionNumber(input.version);
      const { file } = await change(ref, "review_edit", async ({ file, versions, now }) => {
        const latest = versions.at(-1)!;
        if (latest.mimeType.startsWith("image/")) throw new Error("An image has no editable text");
        if (latest.number !== asked) throw new Error("Review version changed. Reopen the latest version before saving.");
        const known = new Map(latest.edits.map((item) => [item.key, item]));
        const changed = new Map<string, ReviewTextEdit>();
        for (const item of edits) {
          const old = changed.get(item.key) ?? known.get(item.key);
          if (old && old.after !== item.before) throw new Error("Text changed before this edit");
          if (item.before !== item.after) changed.set(item.key, { ...item, before: old?.before ?? item.before });
        }
        const after = applyEdits(latest.edits, [...changed.values()]);
        const serial = JSON.stringify(after);
        if (serial === JSON.stringify(latest.edits)) throw new Error("No text changes to save");
        if (new TextEncoder().encode(serial).length > MOST_EDIT_BYTES) throw new Error("Review text edits exceed 512 KiB");
        const number = latest.number + 1;
        return { result: null, operations: [
          insert("review_versions", versionRow(file.fileId, number, now / 1000, latest, {
            fingerprint: after.length ? await sha256(latest.source_hash + "\0" + serial) : latest.source_hash,
            author: by.label, kind: "manual", editsFrom: latest.editsFrom })),
          { table: "review_text_edits", op: "insert", expectChanges: { min: changed.size, max: changed.size },
            rows: [...changed.values()].map((item, ordinal) => ({ file_id: file.fileId, version_number: number, ordinal, text_key: item.key,
              page: item.page, before_text: item.before, after_text: item.after, anchor_json: JSON.stringify(item.anchor) })) },
        ] };
      });
      return stored(file);
    },

    /** The note stands for this version too, and may be asked again. */
    async keep(ref: ReviewRef, threadId: string, version: number): Promise<OpenReview> {
      const { file } = await change(ref, "review_keep", async ({ file, db, versions }) => {
        const { number } = versionOf(versions, version);
        const mark = await markOf(db, file.fileId, threadId);
        // What went out before counts as history. A new comment is made at the next Send only.
        let through = mark.repeatThrough;
        for (const entry of await db.all("comment_entries", [eq("thread_id", threadId), { col: "number", op: "gt", value: through }],
          [{ col: "number", dir: "desc" }])) {
          if (!await db.first("comment_entry_recipients", [eq("entry_id", entry.id)])) continue;
          through = Number(entry.number);
          break;
        }
        return { result: null, operations: [{ table: "review_marks", op: "update", expectChanges: one,
          filter: [eq("thread_id", threadId), eq("file_id", file.fileId), eq("hidden", 0)],
          set: { kept_version: number, addressed_version: null, addressed_entry: null, repeat_through_entry: through } }] };
      });
      return stored(file);
    },

    /** Takes the pin off the page. Its discussion stays readable in the history. */
    async remove(ref: ReviewRef, threadId: string): Promise<OpenReview> {
      const { file } = await change(ref, "review_remove", async ({ file, db }) => {
        await markOf(db, file.fileId, threadId);
        return { result: null, operations: [{ table: "review_marks", op: "update", set: { hidden: 1 }, expectChanges: one,
          filter: [eq("thread_id", threadId), eq("file_id", file.fileId), eq("hidden", 0)] }] };
      });
      return stored(file);
    },

    /** The comment to send now, bound for good to the version it is about. The sending itself is the discussions'. */
    async sendEntry(ref: ReviewRef, threadId: string, input: { version?: number; entryId?: string; author?: Author } = {}): Promise<CommentEntry> {
      const by = author(input.author);
      const freshId = newId();
      const { file, result: entryNumber } = await change(ref, "review_send_entry", async ({ file, db, subject, versions, now }) => {
        const mark = await markOf(db, file.fileId, threadId);
        const { thread, entries } = await readMark(db, subject, file, mark);
        if (thread.state !== "open") throw new Error("Reopen the note before sending");
        const version = input.version === undefined ? null : versionOf(versions, input.version);
        const operations: LensWriteOp[] = [];
        const bind = async (number: number) => {
          if (!version) return;
          const bound = await db.first("review_sends", [eq("thread_id", threadId), eq("entry_number", number)]);
          if (!bound) {
            operations.push(insert("review_sends", { thread_id: threadId, entry_number: number, file_id: file.fileId,
              version_number: version.number, content_sha256: version.source_hash }));
          // One that was picked after it was refused stays about the version that it first went out with.
          } else if (input.entryId === undefined && (bound.version_number !== version.number || bound.content_sha256 !== version.source_hash)) {
            throw new Error(`Send entry ${number} is already bound to v${bound.version_number}`);
          }
        };
        const requests = entries.filter(isRequest);
        const latest = requests.at(-1);
        check(latest);
        const exact = input.entryId === undefined ? undefined : requests.find((entry) => entry.id === input.entryId!.trim());
        if (input.entryId !== undefined && !exact) throw new Error("Unknown review note entry on this thread");
        const chosen = exact ?? latest;
        let number = chosen.number;
        const wentOut = await db.first("comment_entry_recipients", [eq("entry_id", chosen.id)]);
        const taken = isOnItsWay(chosen.recipients.map(({ delivery }) => delivery?.state ?? null));
        if (chosen.number <= mark.repeatThrough && wentOut && !(exact && taken)) {
          // Kept or reopened since it went out: the same words are asked again as a new comment.
          number = thread.entry_count + 1;
          operations.push(localNote(freshId, threadId, await nextEntryAddress(db.store, { subject, revision: db.revision(), thread }), number, chosen.body, by, now));
          operations.push(...(chosen.attachments ?? []).map((item, index) => insert("comment_entry_attachments", { entry_id: freshId, number: index + 1, ...item })));
        }
        await bind(number);
        return { operations, result: number };
      });
      // A repeated question is a new comment and belongs in the copy too. Its failure shows at the next look.
      await stored(file).catch(() => undefined);
      return again(async () => {
        const db = reader(store, "file:" + file.fileId);
        const { entries } = await readMark(db, "file:" + file.fileId, file, await markOf(db, file.fileId, threadId));
        const entry = entries.find((item) => item.number === entryNumber);
        check(entry);
        return entry;
      });
    },

    /**
     * The person's file was saved. Notes it as a version, together with the suggestions that went into it.
     * Quick saves of one author join, as long as nothing points at the version before.
     */
    async recordSave(ref: ReviewRef, input: SaveInput = {}): Promise<OpenReview> {
      const save = savedVersion(input);
      let conflicts: string[] = [];
      const file = await again(async () => {
        const { at, owner } = await named(ref);
        const place = await discussionFile(store, at, at.fileId);
        const subject = "file:" + at.fileId;
        const mine = eq("file_id", at.fileId);
        const db = reader(store, subject);
        const seen = await db.first("review_files", [mine]);
        const latest = (await readVersions(db, at.fileId)).at(-1);
        if (!seen || !latest) throw new Error("Open the review of this file first");
        const { stamp, ...content } = await taken(at.path, save.expected);
        const now = Date.now();
        const about = [mine, eq("version_number", latest.number)];
        const joins = save.kind === "manual" && !save.accepted.length && latest.kind === "manual" && latest.author === save.author
          && !latest.edits.length && now - (latest.updated_at ?? latest.created_at) <= save.window * 1000
          && !(await db.all("review_marks", [mine], [{ col: "mark_number" }])).some((mark) =>
            [mark.version_number, mark.kept_version, mark.addressed_version].includes(latest.number))
          && !await db.first("review_text_edits", about) && !await db.first("review_sends", about)
          && !await db.first("review_suggestions", [mine, eq("base_sha256", latest.source_hash)], undefined, ["id"]);
        const operations: LensWriteOp[] = [joins
          ? { table: "review_versions", op: "update", filter: [...about, eq("merged_count", latest.merged_count)], expectChanges: one,
            set: { fingerprint: content.source_hash, content_sha256: content.source_hash, blob_ref: content.source_hash,
              byte_size: content.byteSize, merged_count: latest.merged_count! + 1, summary: save.summary, updated_at: now / 1000 } }
          : insert("review_versions", versionRow(at.fileId, latest.number + 1, now / 1000, content,
            { fingerprint: content.source_hash, author: save.author, kind: save.kind, summary: save.summary })),
        { table: "review_files", op: "update", filter: [mine, eq("disk_stamp", seen.disk_stamp)], expectChanges: one,
          set: { disk_sha256: content.source_hash, disk_stamp: stamp, updated_at: now / 1000 } }];
        const status = new Map<string, unknown>();
        for (let from = 0; from < save.accepted.length; from += 256) {
          for (const row of await db.all("review_suggestions", [mine, { col: "id", op: "in", value: save.accepted.slice(from, from + 256) }],
            [{ col: "id" }], 256, ["id", "status"])) status.set(String(row.id), row.status);
        }
        conflicts = save.accepted.filter((id) => status.get(id) !== "pending" && status.get(id) !== "accepted");
        const accepted = save.accepted.filter((id) => status.get(id) === "pending");
        for (let from = 0; from < accepted.length; from += 256) {
          const ids = accepted.slice(from, from + 256);
          operations.push({ table: "review_suggestions", op: "update", set: { status: "accepted", updated_at: now / 1000 },
            filter: [mine, eq("status", "pending"), { col: "id", op: "in", value: ids }], expectChanges: { min: ids.length, max: ids.length } });
        }
        await owner.assertCurrent();
        await unchanged(at.path, stamp);
        await commit(subject, db.revision(), "review_record_save", [...place.operations, ...operations]);
        return at;
      });
      return { ...await stored(file), conflict_suggestion_ids: conflicts };
    },

    async suggestionCreate(ref: ReviewRef, input: SuggestionInput): Promise<OpenReview> {
      const args = suggestion(input);
      return withIds(["suggestion", ref.fileId, args], async ([id], repeated) => {
        const name = "SUG-" + id.slice(0, 8);
        const { file } = await change(ref, "review_suggestion_create", async ({ file, db, versions, now }) => {
          if (repeated && await db.first("review_suggestions", [eq("id", name), eq("file_id", file.fileId)], undefined, ["id"])) return { operations: [], result: null };
          if (args.threadId !== null && !await db.first("comment_threads", [eq("id", args.threadId), eq("subject_key", file.fileId)])) {
            throw new Error("Unknown discussion on this file");
          }
          return { result: null, operations: [insert("review_suggestions",
            suggested(name, file, args.threadId, args.base ?? versions.at(-1)!.source_hash, args, now))] };
        });
        return stored(file);
      });
    },

    async suggestionSetStatus(ref: ReviewRef, id: string, status: ReviewSuggestionStatus): Promise<OpenReview> {
      const next = suggestionStatus(status);
      const { file } = await change(ref, "review_suggestion_set_status", async ({ file, db, now }) => {
        const filter = [eq("file_id", file.fileId), eq("id", String(id).trim())];
        if (!await db.first("review_suggestions", filter, undefined, ["id"])) throw new Error("Unknown review suggestion on this file");
        return { result: null, operations: [{ table: "review_suggestions", op: "update", filter, expectChanges: one,
          set: { status: next, updated_at: now / 1000 } }] };
      });
      return stored(file);
    },

    /** The checked bytes of an earlier version. Only the guarded save of Files puts them into the person's file. */
    async restoreVersion(ref: ReviewRef, number: number): Promise<{ version: number; bytes: Uint8Array; mimeType: string; sha256: string }> {
      const { at: file } = await named(ref);
      const version = versionOf(await again(() => readVersions(reader(store, "file:" + file.fileId), file.fileId)), number);
      if (version.edits.length) {
        throw new Error("This version holds text edits that were never written into the file, so it cannot be restored as a file.");
      }
      return { version: version.number, bytes: await host.versions.read(version.source_hash, version.byteSize),
        mimeType: version.mimeType, sha256: version.source_hash };
    },

    /** What this agent is asked to answer, and with what: for the history that it reads. */
    async pendingFor(ref: ReviewRef, threadId: string, agent: VerifiedAgent) {
      return again(async () => {
        const { at: file } = await named(ref);
        const subject = "file:" + file.fileId;
        const links = await linksOf(file.projectId);
        const db = reader(store, subject);
        const versions = await readVersions(db, file.fileId);
        const { entry, base, entries } = await pendingSend(db, subject, file, threadId, versions, agent, links, "newest");
        if (typeof base === "string") throw new Error(base);
        return { forEntry: entry, address: entries.find((item) => item.number === entry)!.address!, baseVersion: base.number, sha256: base.source_hash, byteSize: base.byteSize, mimeType: base.mimeType,
          edits: base.edits, latestVersion: versions.length,
          /** A PDF is answered with suggestions on it, a page or a picture with the changed file. */
          wants: base.mimeType === "application/pdf" ? "suggestions" as const : "file" as const };
      });
    },

    /**
     * An agent's answer to a note, with a changed file or with suggestions. The words, the version and the
     * pin change together or not at all. The person's own file is never written. When the file cannot be
     * taken the words of an agent with an open request stay, and `notTaken` says why to both sides.
     */
    async agentReturn(ref: ReviewRef, threadId: string, agent: VerifiedAgent, input: {
      body: string;
      /** The message that brought the answer, once each. Null for a reply made on this computer. */
      message: { providerId: string; messageId: string } | null;
      baseVersion: number;
      forEntry?: number | null;
      /** The address of the message that this answers, as the send carried it. It names the entry too. */
      parentAddress?: string | null;
      file?: ReturnedFile;
      suggestions?: readonly Omit<SuggestionInput, "threadId" | "author" | "baseHash">[];
    }): Promise<{ entryId: string; version: number | null; replayed: boolean; notTaken: string | null; copyError: string | null }> {
      const body = noteText(input.body);
      const baseVersion = versionNumber(input.baseVersion);
      const forEntry = input.forEntry == null ? null : versionNumber(input.forEntry);
      const parentAddress = input.parentAddress ?? null;
      if (parentAddress !== null) {
        const { parent, subjectRef } = parseEntryAddress(parentAddress);
        if (parent === null || subjectRef !== null) throw new Error("Invalid thread entry address");
      }
      const came = input.file ? await returnedFile(input.file) : null;
      const asked = (input.suggestions ?? []).map((item) => suggestion({ ...item, author: "agent" }));
      if (!came === !asked.length) throw new Error("Answer with the changed file or with suggestions, one of them");
      if (asked.length > 512 || new TextEncoder().encode(JSON.stringify(asked)).length > 2 * 1024 * 1024) {
        throw new Error("One answer may have at most 512 suggestions and 2 MiB of them. Nothing was stored.");
      }
      const message = input.message && { ...input.message };
      const file = input.file;
      // Everything that makes this answer this one: whose it is, for what, and what is in it.
      const identity = {
        file_id: ref.fileId, thread_id: threadId, agent_source: agent.source, agent_provider: agent.providerId,
        agent_integration: agent.integrationId, agent_kind: agent.kind, agent_id: agent.senderId,
        content_sha256: await sha256(JSON.stringify([body, baseVersion, forEntry, parentAddress, file ? [file.sha256, file.byteSize, file.mimeType] : null, asked])),
        returned_sha256: file ? await hashOf(new Uint8Array(file.bytes)) : null, returned_size: file ? file.bytes.byteLength : null,
      };
      type Answer = { entryId: string; version: number | null; replayed: boolean; notTaken: string | null };
      /** The result of this very answer when it came before, or whether something else has its message ID. */
      async function cameBefore(db: Reader): Promise<Answer | boolean> {
        if (!message) return false;
        const row = await db.first("review_answers", [eq("message_provider", message.providerId), eq("message_id", message.messageId)]);
        if (row && Object.entries(identity).every(([column, value]) => row[column] === value)) {
          return { entryId: String(row.reply_entry_id), version: row.version_number as number | null, replayed: true, notTaken: row.not_taken as string | null };
        }
        return !!row || !!await db.first("comment_entries", [eq("relay_provider_id", message.providerId), eq("relay_message_id", message.messageId)]);
      }
      const known = await again(() => cameBefore(reader(store, "file:" + validFileId(ref.fileId))));
      if (typeof known === "object") return { ...known, copyError: null };
      if (known) {
        // Something else came under this ID. An agent that may not answer here hears only that; nothing is written.
        const { at } = await named(ref);
        const db = reader(store, "file:" + at.fileId);
        await pendingSend(db, "file:" + at.fileId, at, threadId, await readVersions(db, at.fileId), agent, await linksOf(at.projectId), forEntry);
        throw new Error("This message cannot be taken.");
      }
      return withIds(["answer", identity, message], async ([entryId, series], repeated) => {
        const { file, result } = await change<Answer>(ref, "review_agent_return", async ({ file, db, subject, versions, now }) => {
          if (repeated && await db.first("comment_entries", [eq("id", entryId)])) {
            return { operations: [], result: { entryId, version: null, replayed: true, notTaken: null } };
          }
          const before = await cameBefore(db);
          if (typeof before === "object") return { operations: [], result: before };
          const links = await linksOf(file.projectId);
          // Asked again as the last thing before the write: an agent that left the project meanwhile may not answer.
          const stillLinked = async () => {
            if (JSON.stringify(await linksOf(file.projectId)) !== JSON.stringify(links)) throw new LensStoreError("conflict", "The project's agents changed");
          };
          let named = forEntry;
          if (parentAddress !== null) {
            const parent = await db.first("comment_entries", [eq("thread_id", threadId), eq("address", parentAddress)], undefined, ["number"]);
            if (!parent) throw new LensStoreError("not_found", "The message being answered does not exist");
            if (forEntry !== null && forEntry !== parent.number) throw new Error("The answer names two different messages");
            named = Number(parent.number);
          }
          const asking = await pendingSend(db, subject, file, threadId, versions, agent, links, named);
          const { entry, label, entries, pinned, thread } = asking;
          // Said only to an agent that may answer here, and nothing of what the ID stands for.
          if (before) throw new Error("This message cannot be taken.");
          // Suggestions with a mistake in them are given back whole: the agent sees why and corrects them at once.
          const base = typeof asking.base === "string" ? null : asking.base;
          if (!came && !base) throw new Error(String(asking.base));
          if (!came && base?.number !== baseVersion) throw new Error(`This was sent with version ${base?.number}, not ${baseVersion}`);
          const last = await db.first("comment_entries", [eq("thread_id", threadId)], [{ col: "number", dir: "desc" }]);
          check(last);
          // The answer's own letters and the place in it: the same on a second try.
          const nameOf = (index: number) => "SUG-" + series.slice(0, 9) + index.toString(16).padStart(3, "0");
          const who = Array.from(label).slice(0, 120).join("");
          // The same words once more at the same place, now with the right file, are the comment that already stands there.
          const below = parentAddress ?? thread.ref;
          const same = message ? undefined : entries.findLast((item) => item.author.type === "agent" && item.number > entry
            && item.author.id === agent.senderId && item.body === body && !!item.address && parseEntryAddress(item.address).parent === below);
          const answerId = same?.id ?? entryId;
          const place = { subject, revision: db.revision(), thread };
          const operations: LensWriteOp[] = same ? [] : [insert("comment_entries", {
            id: entryId, thread_id: threadId, address: await nextEntryAddress(db.store, place, parentAddress ?? undefined), number: Number(last.number) + 1, kind: "reply", body, created_at: now / 1000,
            author_type: "agent", author_id: agent.senderId, author_label: who, source: "relay",
            relay_provider_id: message?.providerId ?? "lens.thread-script", relay_message_id: message?.messageId ?? entryId,
          })];
          const done = async (version: number | null, notTaken: string | null) => {
            if (message) {
              operations.push(insert("review_answers", { message_provider: message.providerId, message_id: message.messageId, ...identity,
                entry_number: entry, reply_entry_id: answerId, version_number: version, not_taken: notTaken, created_at: now / 1000 }));
            }
            await stillLinked();
            return { operations, result: { entryId: answerId, version, replayed: false, notTaken } };
          };
          if (!came) {
            check(base);
            operations.push({ table: "review_suggestions", op: "insert", expectChanges: { min: asked.length, max: asked.length },
              rows: asked.map((item, index) => suggested(nameOf(index), file, threadId, base.source_hash, { ...item, author: who }, now)) });
            return done(null, null);
          }

          const latest = versions.at(-1)!;
          const given = typeof came === "string" ? null : came;
          // One file can answer several pins. The same bytes of the same agent for the same version are one return.
          const sameFile = given && base && latest.source_hash === given.sha256 && await db.first("review_returns", [eq("file_id", file.fileId),
            eq("version_number", latest.number), eq("base_version", base.number), eq("agent_source", agent.source), eq("agent_id", agent.senderId)]);
          const changed = !sameFile && latest.number !== base?.number;
          const notTaken = !pinned || !base ? "A changed file can only answer a note on the page, so it was not taken."
            : changed ? "The file changed after this was sent, so the returned version was not taken."
              : typeof came === "string" ? came
                : came.mimeType !== base.mimeType ? "The returned file is not of the same kind, so it was not taken."
                  : base.number !== baseVersion ? `The returned file was made for version ${baseVersion}, but version ${base.number} was sent, so it was not taken.`
                    : !sameFile && came.sha256 === latest.source_hash ? "The returned file contains no change, so it was not taken." : null;
          if (notTaken !== null || !given || !base) {
            check(notTaken !== null);
            // The answer in this very write takes the place before, unless it stands below a message.
            const address = await nextEntryAddress(db.store, place, undefined, same || parentAddress !== null ? 0 : 1);
            operations.push(insert("comment_entries", { id: newId(), thread_id: threadId, address, number: Number(last.number) + 1 + operations.length,
              kind: "system", body: notTaken, created_at: now / 1000, author_type: "user", author_id: "lens", author_label: "Lens",
              source: "local_user", metadata_json: '{"v":1,"mentions":[]}' }));
            if (pinned && changed) {
              operations.push({ table: "review_marks", op: "update", set: { resend_entry: entry }, expectChanges: one,
                filter: [eq("thread_id", threadId), eq("file_id", file.fileId), eq("hidden", 0)] });
            }
            return done(null, notTaken);
          }
          // Stored only now that the agent may return something, and only under the hash that was checked.
          const stored = await host.versions.publish(given.bytes);
          check(stored === given.sha256);
          const version = sameFile ? latest.number : latest.number + 1;
          if (!sameFile) {
            operations.push(insert("review_versions", versionRow(file.fileId, version, now / 1000,
              { source_hash: stored, byteSize: given.byteSize, mimeType: given.mimeType },
              { fingerprint: stored, author: who, kind: "return", summary: `Returned by ${who}` })));
            operations.push(insert("review_returns", { file_id: file.fileId, version_number: version, base_version: base.number,
              agent_source: agent.source, agent_id: agent.senderId }));
            if (given.mimeType === "application/pdf") {
              const subjectOf = await db.first("comment_threads", [eq("id", threadId)]);
              const { page } = JSON.parse(String(subjectOf?.subject_json)) as { page: number };
              operations.push(insert("review_suggestions", suggested(nameOf(0), file, threadId, base.source_hash, suggestion({ author: who, kind: "pdf_patch", page,
                summary: Array.from(body.split(/\s+/).join(" ").trim()).slice(0, 200).join(""),
                payload: { replacementHash: stored, returnedVersion: version } }), now)));
            }
          }
          operations.push({ table: "review_marks", op: "update", expectChanges: one, set: { addressed_version: version, addressed_entry: entry },
            filter: [eq("thread_id", threadId), eq("file_id", file.fileId), eq("hidden", 0)] });
          return done(version, null);
        });
        // The answer is stored. A copy that cannot follow is told, never as a failed answer.
        const copyError = await stored(file).then(({ sidecar_error }) => sidecar_error, () => "Sidecar pending");
        return { ...result, copyError };
      });
    },
  };
}
