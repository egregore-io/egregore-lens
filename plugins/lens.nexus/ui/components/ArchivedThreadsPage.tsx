import { createPortal } from "react-dom";
import { Button } from "@/ui/design/primitives/controls";
import { ModalDialog } from "@/ui/design/patterns/frames";
import { ArchiveRestore, ExternalLink, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNexusSnapshot } from "../hooks";
import type { NexusThread } from "../model";
import type { SurfaceRenderProps } from "../plugin-api";
import type { NexusUi } from "../runtime";

type ArchivedThreadRow = {
  name: string;
  thread: NexusThread | null;
};

export function makeArchivedThreadsPage(ui: NexusUi) {
  return function ArchivedThreadsPage(_props: SurfaceRenderProps) {
    const snapshot = useNexusSnapshot(ui.store);
    const [archiveRevision, setArchiveRevision] = useState(0);
    const [deleteName, setDeleteName] = useState<string | null>(null);
    const [deletingName, setDeletingName] = useState<string | null>(null);
    const [deleteError, setDeleteError] = useState<string | null>(null);
    const deleteOpenerRef = useRef<HTMLButtonElement | null>(null);

    useEffect(() => {
      if (!snapshot.status) void ui.store.refresh();
    }, [snapshot.status, ui]);

    useEffect(
      () => ui.onArchiveChange(() => setArchiveRevision((value) => value + 1)),
      [ui],
    );

    const rows = useMemo<ArchivedThreadRow[]>(() => {
      const byName = new Map(
        snapshot.threads.map((thread) => [thread.name, thread]),
      );
      return [...ui.archivedThreadNames()]
        .sort((left, right) => left.localeCompare(right))
        .map((name) => ({ name, thread: byName.get(name) ?? null }));
    }, [archiveRevision, snapshot.threads, ui]);

    const confirmDelete = async () => {
      if (!deleteName || deletingName) return;
      setDeletingName(deleteName);
      setDeleteError(null);
      try {
        await ui.deleteThread(deleteName);
        await ui.removeArchivedThreadRecord(deleteName);
        setDeleteName(null);
      } catch (error) {
        setDeleteError(formatErrorReason(error));
      } finally {
        setDeletingName(null);
      }
    };

    return (
      <div className="nx-archived-page" data-testid="nexus-archived-threads">
        <header className="nx-archived-head">
          <div>
            <h1>Archived threads</h1>
            <p>
              Local Nexus archive. Threads are hidden from the rail, not deleted
              from the gateway.
            </p>
          </div>
          <span className="nx-archived-count">{rows.length}</span>
        </header>

        <section className="nx-archived-list" aria-label="Archived threads">
          {rows.length === 0 ? (
            <div className="nx-archived-empty">No archived threads.</div>
          ) : null}
          {rows.map(({ name, thread }) => {
            const live = thread !== null;
            return (
              <article
                className="nx-archived-item"
                data-stale={live ? undefined : "true"}
                key={name}
              >
                <div className="nx-archived-main">
                  <div className="nx-archived-title">
                    <span className="nx-archived-hash" aria-hidden="true">
                      #
                    </span>
                    <span>{name}</span>
                  </div>
                  <div className="nx-archived-meta">
                    {live
                      ? `${thread.members.length} member${
                          thread.members.length === 1 ? "" : "s"
                        }`
                      : "Not in registry"}
                  </div>
                </div>
                <div className="nx-archived-actions">
                  {live ? (
                    <>
                      <button
                        type="button"
                        className="nx-archived-action"
                        aria-label={`Open ${name}`}
                        onClick={() => ui.openConversation("thread", name)}
                      >
                        <ExternalLink size={14} aria-hidden="true" />
                        Open
                      </button>
                      <button
                        type="button"
                        className="nx-archived-action nx-archived-action-danger"
                        aria-label={`Delete ${name}`}
                        disabled={deletingName === name}
                        onClick={(event) => {
                          deleteOpenerRef.current = event.currentTarget;
                          setDeleteName(name);
                          setDeleteError(null);
                        }}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                        {deletingName === name ? "Deleting" : "Delete"}
                      </button>
                    </>
                  ) : null}
                  <button
                    type="button"
                    className="nx-archived-action"
                    aria-label={
                      live ? `Unarchive ${name}` : `Remove ${name} from archive`
                    }
                    onClick={() => {
                      void (live
                        ? ui.unarchiveThread(name)
                        : ui.removeArchivedThreadRecord(name));
                    }}
                  >
                    {live ? (
                      <ArchiveRestore size={14} aria-hidden="true" />
                    ) : (
                      <X size={14} aria-hidden="true" />
                    )}
                    {live ? "Unarchive" : "Remove"}
                  </button>
                </div>
              </article>
            );
          })}
        </section>
        {deleteName ? createPortal(
          <ModalDialog
            title={<>Delete #{deleteName}?</>}
            note="This removes the channel through the Nexus gateway and drops it from the local archive."
            closeLabel="Close delete dialog"
            closeDisabled={Boolean(deletingName)}
            closeOnOverlayMouseDown
            returnFocusTo={deleteOpenerRef.current}
            onClose={() => setDeleteName(null)}
            footer={<>
              <Button variant="ghost" disabled={Boolean(deletingName)} onClick={() => setDeleteName(null)}>
                Cancel
              </Button>
              <Button variant="destructive" disabled={Boolean(deletingName)} onClick={() => void confirmDelete()}>
                {deletingName ? "Deleting" : "Delete"}
              </Button>
            </>}
          >
            {deleteError ? <div className="lens-dialog-error" role="alert">{deleteError}</div> : null}
          </ModalDialog>,
          document.body,
        ) : null}
      </div>
    );
  };
}

function formatErrorReason(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}
