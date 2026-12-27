import type { ReviewFile } from "../runtime/types/reviews";

export const EXPORT_SCHEMA = "lens.file-review.v1";

/** Nothing to tell yet: only the file as it was found, without a note, an edit or a suggestion. */
export function isPlain({ versions, suggestions }: ReviewFile, everPinned: boolean): boolean {
  return !everPinned && !suggestions.length && versions.every((version) => version.author === "File" && !version.edits.length);
}

/** The text of `<file>.review.json`. Other tools read it, so its form stays. */
export function exportedReview({ path, versions, marks, suggestions }: ReviewFile): string {
  return JSON.stringify({
    schema: EXPORT_SCHEMA,
    file: path.split(/[\\/]/).at(-1),
    versions,
    marks: marks.map(({ number, thread, kept_version, addressed_version, entries }) => {
      const { fileId, ...subject } = thread.subject as unknown as Record<string, unknown>;
      return {
        number, thread_id: thread.id, ref: thread.ref, subject, state: thread.state, kept_version, addressed_version,
        // In the order in which they were written, as other tools know it.
        entries: [...entries].sort((a, b) => a.number - b.number).map((entry) => ({
          id: entry.id, number: entry.number, kind: entry.kind, author_id: entry.author.id, author: entry.author.label,
          body: entry.body, created_at: entry.created_at,
        })),
      };
    }),
    ...(suggestions.length ? { suggestions } : {}),
  }, null, 2) + "\n";
}
