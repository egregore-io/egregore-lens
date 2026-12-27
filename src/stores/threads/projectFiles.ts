import type { CommentThreadsListResult } from "@/runtime/types/comments";
import { elementOwner } from "@/threads/elementOwner";
import { projectId } from "@/threads/subjects";
import { HiddenReviewMark, readDiscussion } from "@/threads/storage/discussion";
import { attachAnchors } from "@/threads/storage/list";
import { LensStoreError, type LensStoreTransport } from "@/threads/storage/transport";
import type { fileDiscussions } from "./fileDiscussions";

type Options = { thread_limit?: number; entry_limit?: number; threads_before?: number | null; surface_previews?: boolean };

/** A project's discussions on files and on what plugins show, the newest first. Those of tickets and decisions have lists of their own. */
export async function projectFiles(store: LensStoreTransport, files: ReturnType<typeof fileDiscussions>, generation: () => number | null,
  project: string, options: Options = {}): Promise<CommentThreadsListResult> {
  const id = projectId(project);
  const { thread_limit: limit = 20, entry_limit: count = 20, threads_before: before = null } = options;
  if (![limit, count, before ?? 1].every(n => Number.isSafeInteger(n) && n > 0) || limit > 50 || count > 100) {
    throw new LensStoreError("invalid_params", "Invalid discussion page bounds");
  }
  const index = await store.read({ subject: "discussion-lookup", table: "comment_threads",
    columns: ["id", "ref_number", "subject_key", "subject_kind", "project_id"],
    filter: [{ col: "project_id", op: "eq", value: id },
      { col: "subject_kind", op: "in", value: ["file", "file_range", "file_mark", "element"] },
      ...(before === null ? [] : [{ col: "ref_number", op: "lt" as const, value: before }])],
    limit, orderBy: [{ col: "ref_number", dir: "desc" }] });
  const threads: CommentThreadsListResult["threads"] = [];
  let cursor = before;
  for (const row of index.rows) {
    const { id: threadId, subject_kind: kind, subject_key: key, ref_number: ref } = row;
    if (typeof threadId !== "string" || typeof key !== "string" || row.project_id !== id ||
        typeof ref !== "number" || !Number.isSafeInteger(ref) || ref < 1 || (cursor !== null && ref >= cursor)
        || (kind !== "file" && kind !== "file_range" && kind !== "file_mark" && kind !== "element")) {
      throw new LensStoreError("invalid_response", "Invalid project discussion index");
    }
    cursor = ref;
    try {
      if (kind !== "element") await files.known(key, id);
      const owner = kind === "element" ? elementOwner(generation, key) : await files.owner(key, kind === "file_range" ? kind : "file", true);
      if (owner.projectId !== id) continue;
      await owner.assertCurrent();
      let revision: number | undefined;
      const pinned: LensStoreTransport = { ...store, async read(request) {
        const result = await store.read(request);
        revision ??= result.revision;
        if (index.bootEpoch !== result.bootEpoch || revision !== result.revision) {
          throw new LensStoreError("conflict", "Discussion changed");
        }
        return result;
      } };
      const scope: import("@/threads/storage/discussion").Scope = { ...owner, kind };
      const page = await readDiscussion(pinned, scope, threadId, options.surface_previews ? 1 : count, id);
      if (page.thread.ref !== "TH-" + ref) throw new LensStoreError("conflict", "Discussion changed");
      if (kind === "file") await attachAnchors(pinned, scope, [page]);
      await owner.assertCurrent();
      const { thread, entries, entries_before } = page;
      if (!options.surface_previews) threads.push({ thread, entries, entries_before });
      else {
        const latest = entries[0];
        const preview = latest && { id: latest.id, address: latest.address, author: latest.author, kind: latest.kind,
          source: latest.source, relay: latest.relay, created_at: latest.created_at, reply_to_entry_id: latest.reply_to_entry_id,
          reply_capability_id: latest.reply_capability_id, preview: Array.from(latest.body).slice(0, 160).join("") };
        threads.push({ thread, entries: [], entries_before: null, latest: preview ?? null, is_project_page: "observation" in owner ? owner.observation?.page : false });
      }
    } catch (error) {
      if (error instanceof HiddenReviewMark || (error instanceof LensStoreError && ["not_found", "file_moved"].includes(error.kind))) continue;
      throw error;
    }
  }
  if (index.truncated && cursor === before) throw new LensStoreError("invalid_response", "Invalid discussion cursor");
  return { threads, threads_before: index.truncated ? cursor : null, last_sent: null };
}
