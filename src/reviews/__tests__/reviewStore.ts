// The stand-in for Nexus with the proposed review tables, over real files in a
// folder of its own. LENS_TEST_THREADS_SCHEMA names the exact Nexus tables.
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";
import { fileIdentities } from "@/files/identity";
import { localFileLocation } from "@/files/localLocation";
import { guardedStore } from "@/stores/threads/__tests__/guardedStore";
import { threadCommands } from "@/threads/commands";
import { fileThreadOwner } from "@/threads/fileOwner";
import { LensStoreError } from "@/threads/storage/transport";
import { reviewCommands, type ReviewRef } from "../commands";
import type { ReviewHost } from "../host";
import { localDisk, localReviewHost } from "../localFiles";
import { sentVersion } from "../sends";

const tables = (name: string) => readFileSync(path.resolve(__dirname, "../../../storage/sqlite", name), "utf8");
const exact = process.env.LENS_TEST_THREADS_SCHEMA;

export function reviewStore(projectFolder: string | null = "project") {
  const folder = realpathSync(mkdtempSync(path.join(tmpdir(), "lens-reviews-")));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const nexus = guardedStore((exact ? readFileSync(exact, "utf8") : tables("threads.sql")) + tables("reviews.sql"), "ref_counter_conflict");
  const versionsFolder = path.join(folder, "lens", "review-files", "versions");
  let visit = 1;
  const source = {
    dataHome: path.join(folder, "lens"), generation: () => visit,
    realpath: localFileLocation,
    projects: {
      list: async () => ({ projects: [{ id: "p" }] }),
      get: async (id: string) => ({ project: { id }, runtime_links: [], resources: projectFolder === null ? []
        : [{ project_id: id, kind: "folder", path: folder, role: "workspace", metadata: {} }] }),
    },
  };
  return {
    nexus, folder, versionsFolder,
    file(name: string, text: string) {
      const at = path.join(folder, name);
      writeFileSync(at, text);
      return at;
    },
    /** A client with its own connection and nothing remembered. */
    client(caller = "desktop", other: Partial<ReviewHost> = {}) {
      const store = nexus.client(caller);
      const commands = reviewCommands(store, { ...localReviewHost(source), ...other });
      /** The discussions, as every screen reaches them. The host says that this thread is a pin of this file. */
      const threads = (ref: ReviewRef, threadId?: string) => threadCommands(store, { source, resolve: async () => {
        const at = await fileIdentities(store).locate(ref);
        if (!at) throw new LensStoreError("not_found", "File not found");
        return { ...await fileThreadOwner(source, at.path, at.projectId), kind: "file_mark", subject: "file:" + ref.fileId, key: ref.fileId, threadId };
      } });
      type Talk = ReturnType<typeof threads>;
      return Object.assign(commands, {
        store,
        threads,
        /** The ordinary discussions of a file. */
        talk: (ref: ReviewRef) => threadCommands(store, { source: { ...source, sentVersion: (input) => sentVersion(localDisk, input) }, resolve: async (request) => {
          const at = await fileIdentities(store).locate(ref);
          if (!at) throw new LensStoreError("not_found", "File not found");
          const kept = "entryId" in request ? nexus.rows("comment_entries").find((row) => row.id === request.entryId)?.thread_id
            : "snapshotId" in request ? nexus.rows("comment_entries").find((row) =>
              row.id === nexus.rows("comment_entry_recipients").find((item) => item.id === request.snapshotId)?.entry_id)?.thread_id : undefined;
          return { ...await fileThreadOwner(source, at.path, at.projectId), subject: "file:" + ref.fileId, key: ref.fileId,
            threadId: kept as string | undefined, file: { page: false, bytes: null } };
        } }),
        async address(ref: ReviewRef, threadId: string, entryId: string, names: readonly string[] = ["Reader"], talk: Talk = threads(ref, threadId)) {
          return (await talk.address(entryId, names.map((label) => ({ label, agent_id: label,
            recipient: { project_id: "", kind: "direct-agent:nexus", source: "local", target_id: JSON.stringify([label, null]) } })))).recipients;
        },
        async receipt(ref: ReviewRef, threadId: string, sent: { snapshot_id: string; dispatch_key?: string }, state: "accepted_by_bus" | "failed" | "unknown",
          talk: Talk = threads(ref, threadId)) {
          const { snapshot_id, dispatch_key } = sent;
          await talk.recordReceipt(snapshot_id, state === "accepted_by_bus"
            ? { state, provider_id: "nexus", message_id: crypto.randomUUID(), dispatch_key } : { state, provider_id: "nexus", dispatch_key });
        },
        async deliver(ref: ReviewRef, threadId: string, entryId: string, state: "accepted_by_bus" | "failed" | "unknown" = "accepted_by_bus") {
          const [sent] = await this.address(ref, threadId, entryId);
          await this.receipt(ref, threadId, sent, state);
          return sent;
        },
      });
    },
    replaceSource() { visit++; },
  };
}
