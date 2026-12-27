import type { CommentsPort } from "@/ports/comments/CommentsPort";
import { onFileMoment } from "@/lib/fileChanges";
import { joinRead, type Answer, type SharedRead } from "@/lib/sharedReads";
import type { FileReviewRuntime, ReviewFile } from "@/runtime/types/reviews";
import { placeKey } from "@/files/paths";

/**
 * The review of one file, for every place that shows it: its notes come by event. A place that `looks` shows the file
 * itself, and reads it again when that changes on the disk or the person comes back to Lens.
 */
export function joinReview(
  api: Pick<FileReviewRuntime, "open">,
  port: Pick<CommentsPort, "subscribe"> | null,
  path: string,
  got: (answer: Answer<ReviewFile>) => void,
  looks = false,
): SharedRead<ReviewFile> {
  return joinRead(api, `review:${path}`, {
    read: () => api.open(path),
    changes: (changed, latest) => port?.subscribe((event) => {
      // The event names the real file. Before the first answer nobody knows here whether that is this one.
      const known = latest();
      if (event.subjectKind === null || (event.subjectKind === "file_mark" &&
        (!known || [path, known.path].some((place) => placeKey(place) === placeKey(event.subjectKey ?? ""))))) changed();
    }) ?? (() => undefined),
    moments: (look) => onFileMoment(path, look),
  }, { everyMs: null, looks, got });
}
