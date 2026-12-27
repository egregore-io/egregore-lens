import type { ReactNode } from "react";
import type { ReviewFile } from "@/runtime/types/reviews";

/** What became of the copy beside the file. The notes themselves are safe either way. */
export function ReviewCopyNotice({ file, retry, onReplace }: {
  file: Pick<ReviewFile, "sidecar_error" | "former_copy">;
  retry: ReactNode;
  onReplace?: (formerCopy: string) => void;
}) {
  const former = file.former_copy;
  if (former) {
    return (
      <div className="review-error" role="status">
        The review copy beside this file is from before and was left as it is. Your notes work as usual.{" "}
        {onReplace ? <button type="button" className="review-retry" onClick={() => onReplace(former)}>Replace it</button> : null}
      </div>
    );
  }
  return file.sidecar_error ? (
    <div className="review-error" role="status">
      Saved in Lens · sidecar pending. {file.sidecar_error} {retry}
    </div>
  ) : null;
}
