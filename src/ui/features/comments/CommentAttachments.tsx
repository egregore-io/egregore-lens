import { createContext, useContext, useRef } from "react";
import { Plus } from "lucide-react";
import type { AttachmentRef, AttachmentStore } from "@/ports/attachments/AttachmentStore";
import { Button } from "@/ui/design/primitives";
import { AttachmentLinks } from "@/ui/features/chat/attachments/AttachmentLinks";
import { AttachmentTray } from "@/ui/features/chat/attachments/AttachmentTray";
import { useAttachmentBox, type AttachmentDraft } from "@/ui/features/chat/attachments/useAttachments";
import { formatAttachmentSize } from "@/ui/features/chat/attachments/useImageAttachment";

const AttachmentStoreContext = createContext<AttachmentStore | null>(null);
/** Where the files of the comments below are, as their panel's port says. */
export const AttachmentStoreProvider = AttachmentStoreContext.Provider;

/** The files of one saved comment. */
export function CommentFiles({ items }: { items: readonly AttachmentRef[] | undefined }) {
  const store = useContext(AttachmentStoreContext);
  return items?.length ? <AttachmentLinks store={store} items={items} /> : null;
}

/** The files of a comment being written: a tray, a plus, and what the box does with a paste or a drop. */
export function useCommentFiles(draft: AttachmentDraft | null) {
  const { tray, notice, addFiles, remove, retry, handlers } = useAttachmentBox(draft);
  const input = useRef<HTMLInputElement>(null);
  const limits = draft?.store.limits;
  return {
    any: tray.length > 0,
    handlers,
    tray: draft && (tray.length || notice) ? (
      <>
        {tray.length ? <AttachmentTray attachments={tray} onRemove={remove} onRetry={retry} /> : null}
        {notice ? <div className="lens-composer-attachment-error" role="alert">{notice}</div> : null}
      </>
    ) : null,
    button: limits ? (
      <>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="lens-comments-attach-button"
          aria-label="Add a file or picture"
          title={`Add a file or picture · up to ${limits.count}, each up to ${formatAttachmentSize(limits.bytes)}`}
          onClick={() => input.current?.click()}
        >
          <Plus aria-hidden="true" className="lens-comments-mark-icon" />
        </Button>
        <input ref={input} type="file" multiple aria-label="Choose files" className="lens-composer-file-input"
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            addFiles(files);
          }} />
      </>
    ) : null,
  };
}
