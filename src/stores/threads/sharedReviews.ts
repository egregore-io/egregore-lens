import type { FileReviewRuntime, ReviewFile } from "@/runtime/types/reviews";
import type { OpenReview, ReviewRef, reviewCommands } from "@/reviews/commands";
import { LensStoreError } from "@/threads/storage/transport";

const later = async (): Promise<never> => {
  throw new LensStoreError("unsupported", "This is not available in the shared reviews yet");
};

function dataUrl(bytes: Uint8Array, mimeType: string) {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return `data:${mimeType};base64,${btoa(text)}`;
}

/** The reviews kept in Nexus as the screens know them, by path. Nothing falls back to the former store. */
export function sharedReviews(commands: () => ReturnType<typeof reviewCommands>): FileReviewRuntime {
  const named = new Map<string, ReviewRef>();
  function seen(path: string, file: OpenReview): ReviewFile {
    named.set(path, { fileId: file.file_id, projectId: file.project_id });
    return file;
  }
  const other = (): never => {
    throw new LensStoreError("not_found", "This file was moved, or another one took its place. Open it again.");
  };
  /**
   * A path keeps meaning the file that was opened under it. When that file is gone from there nothing is
   * tried with the next one: the person has to open it first.
   */
  async function by<T>(path: string, run: (ref: ReviewRef) => Promise<T>, shown?: string): Promise<T> {
    const known = named.get(path);
    if (!known) {
      if (shown !== undefined) return other();
      seen(path, await commands().open({ path }));
      return run(named.get(path)!);
    }
    if (shown !== undefined && shown !== known.fileId) return other();
    try {
      return await run(known);
    } catch (error) {
      if (!(error instanceof LensStoreError) || error.kind !== "not_found") throw error;
      // The very same file, taken into its first project meanwhile, is still that file.
      const now = known.projectId === null ? await commands().peek({ path }) : null;
      if (now?.file_id !== known.fileId || now.project_id === null) throw error;
      named.set(path, { fileId: now.file_id, projectId: now.project_id });
      return run(named.get(path)!);
    }
  }
  return {
    reopen: (path) => { named.delete(path); },
    open: (path) => by(path, async (ref) => seen(path, await commands().open(ref))),
    content: (path, version) => by(path, async (ref) => {
      const { bytes, mimeType, sha256 } = await commands().content(ref, version);
      return { data_url: dataUrl(bytes, mimeType), source_hash: sha256 };
    }),
    note: ({ path, project_id, file_id, ...input }) => by(path, async (ref) =>
      seen(path, await commands().note(ref, { ...input, ...(project_id ? { projectId: project_id } : {}) })), file_id),
    edit: ({ path, file_id, ...input }) => by(path, async (ref) => seen(path, await commands().edit(ref, input)), file_id),
    keep: (path, threadId, version) => by(path, async (ref) => seen(path, await commands().keep(ref, threadId, version))),
    remove: (path, threadId) => by(path, async (ref) => seen(path, await commands().remove(ref, threadId))),
    sendEntry: (path, threadId, version, entryId) => by(path, (ref) => commands().sendEntry(ref, threadId, { version, entryId })),
    replaceCopy: (path, former) => by(path, async (ref) => seen(path, await commands().replaceCopy(ref, former))),
    recordSave: ({ path, file_id, ...input }) => by(path, async (ref) => seen(path, await commands().recordSave(ref, input)), file_id),
    suggestionCreate: ({ path, ...input }) => by(path, async (ref) => seen(path, await commands().suggestionCreate(ref, input))),
    suggestionSetStatus: ({ path, suggestionId, status }) => by(path, async (ref) =>
      seen(path, await commands().suggestionSetStatus(ref, suggestionId, status))),
    // Always the whole file: no copy is named by a path that the window could read by itself.
    restoreVersion: (path, version) => by(path, async (ref) => {
      const restored = await commands().restoreVersion(ref, version);
      return { path, version: restored.version, hash: restored.sha256, size_bytes: restored.bytes.byteLength, blob_path: null,
        data_url: dataUrl(restored.bytes, restored.mimeType) };
    }),
    run: later, runScope: later, branchRun: later,
  };
}

/** What a rename would leave behind, as the Files list asks for it. Takes the place of `workspace.readFileRecords`. */
export const sharedFileRecords = (commands: () => ReturnType<typeof reviewCommands>) => (path: string) => commands().records({ path });
