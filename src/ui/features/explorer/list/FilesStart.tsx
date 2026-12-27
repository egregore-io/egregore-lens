import type { ReactNode } from "react";
import { Plus } from "lucide-react";
import { FileKindIcon } from "./FileKindIcon";
import { baseName, folderOf, useOpenFiles } from "./fileListContext";
import { useRecentFiles, whenOpened } from "./recentFiles";

/** With nothing open: go on where you were, or open something new. */
export function FilesStart({ onOpenPath, onFind, onNew, upload, problem }: {
  onOpenPath: (path: string) => void;
  onFind: () => void;
  onNew?: () => void;
  upload?: ReactNode;
  problem?: string | null;
}) {
  const recent = useRecentFiles();
  const { choose, busy } = useOpenFiles();
  return (
    <div className="files-start">
      <h2>Nothing open</h2>
      <p>{recent.length ? "Go on where you were, or open something new." : "Choose a file from the list, or make a new one."}</p>
      <div className="files-start-actions">
        <button type="button" className="files-bar-key" disabled={busy} onClick={choose ?? onFind}>Open a file</button>
        {onNew ? <button type="button" disabled={busy} onClick={onNew}><Plus aria-hidden="true" />New file</button> : null}
        {upload}
      </div>
      {problem ? <p role="status">{problem}</p> : null}
      {recent.length ? (
        <ul aria-label="Last used files">
          {recent.map(({ path, at }) => (
            <li key={path}>
              <button type="button" title={path} onClick={() => onOpenPath(path)}>
                <FileKindIcon path={path} />
                <span>{baseName(path)}</span>
                <small>{baseName(folderOf(path))}</small>
                <small>{whenOpened(at)}</small>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
