import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { DialogFrame } from "@/ui/design/patterns/frames";
import { openWrittenTarget, readProjectCommit, useSeatedSurfaces, type ProjectCommit, type ProjectCommitPreview } from "@/ui/extensions/host";

function Counts({ additions, deletions }: { additions: number | null; deletions: number | null }) {
  if (additions === null || deletions === null) return <small>Binary</small>;
  return <span className="nerve-commit-counts"><span data-sign="+">+{additions}</span> <span data-sign="-">−{deletions}</span></span>;
}

function Changes({ preview }: { preview: ProjectCommitPreview }) {
  const { files, diff, truncated } = preview;
  const additions = files.reduce((total, f) => total + (f.additions ?? 0), 0);
  const deletions = files.reduce((total, f) => total + (f.deletions ?? 0), 0);
  return <>
    <div className="nerve-commit-total">
      <b>{files.length} {files.length === 1 ? "file" : "files"} {truncated ? "shown" : "changed"}</b>
      <Counts additions={additions} deletions={deletions} />
    </div>
    {files.map(file => <div className="nerve-commit-file" key={file.path}>
      <span>{file.path}</span><Counts {...file} />
    </div>)}
    {diff && <details open><summary>Diff excerpt</summary><pre>
      {diff.split("\n").map((line, i) => <span key={i} data-sign={line[0]}>{line}{"\n"}</span>)}
    </pre></details>}
    <footer>{truncated ? "Showing a limited excerpt. " : ""}Verified in the local Git repository. This preview is read-only.</footer>
  </>;
}

function Detail({ projectId, row }: { projectId: string; row: ProjectCommit }) {
  const [preview, setPreview] = useState<ProjectCommitPreview | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let live = true;
    void readProjectCommit(projectId, row.resource_id, row.oid).then(result => {
      if (live) setPreview(result);
    }).catch(() => { if (live) setError(true); });
    return () => { live = false; };
  }, [projectId, row]);
  return <>
    <small>{row.repo} · {row.date}</small>
    <h3>{row.subject}</h3>
    <code>{row.oid}</code>
    {error ? <p role="alert">Could not load changes from the linked repository.</p>
      : preview ? <Changes preview={preview} /> : <p role="status">Reading changes…</p>}
  </>;
}

export function CommitPreview({ projectId, rows, trigger, onClose }: {
  projectId: string; rows: ProjectCommit[]; trigger: HTMLElement; onClose: () => void;
}) {
  const commitSeats = useSeatedSurfaces("commit-window");
  const seat = commitSeats[0];
  const [selected, select] = useState<ProjectCommit | null>(rows.length === 1 ? rows[0] : null);
  if (seat && rows.length > 0) {
    const closeWithFocus = (options?: { restoreFocus?: boolean }) => {
      onClose();
      if (options?.restoreFocus !== false && trigger?.isConnected) {
        queueMicrotask(() => trigger.focus());
      }
    };
    return createPortal(
      <div
        className="lens-dialog-frame-overlay lens-refoverlay-layer"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) closeWithFocus();
        }}
      >
        <seat.Render
          params={{
            projectId,
            target: { projectId, repo: rows[0]!.repo, sha: rows[0]!.oid },
            commits: rows,
            close: closeWithFocus,
            open: openWrittenTarget,
          }}
        />
      </div>,
      document.body,
    );
  }
  return createPortal(<DialogFrame kind="shows" placement="side" overlayClassName="nerve-commit-overlay" panelClassName="nerve-commit-drawer"
    title={selected ? "Commit " + selected.prefix : "Referenced commits"} closeLabel="Close commit preview"
    closeOnOverlayMouseDown onClose={onClose} returnFocusTo={trigger}>
    {selected ? <>
      {rows.length > 1 && <button type="button" onClick={() => select(null)}>All {rows.length} commits</button>}
      <Detail key={selected.oid} projectId={projectId} row={selected} />
    </> : rows.map(row => <button className="lens-dialog-row" key={row.oid} type="button" onClick={() => select(row)}>
      <span className="u-flex-1">{row.subject}</span><code>{row.prefix}</code>
    </button>)}
  </DialogFrame>, document.body);
}
