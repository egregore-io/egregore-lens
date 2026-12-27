import { useMemo } from "react";
import { ArrowLeft, Check } from "lucide-react";
import type { ChangeFileMeta } from "./changesStore";
import { groupFilesByDir } from "./changeDiffBridge";

export function ChangeFilesTree({
  files,
  activePath,
  viewedPaths,
  onSelectFile,
  onBack,
  backLabel = "Back to the project",
}: {
  files: readonly ChangeFileMeta[];
  activePath: string | null;
  viewedPaths: ReadonlySet<string>;
  onSelectFile: (path: string) => void;
  onBack?: () => void;
  backLabel?: string;
}) {
  const groups = useMemo(() => groupFilesByDir(files), [files]);

  return (
    <nav className="chg-fr" aria-label="Changed files">
      <header className="chg-fr-head">
        {onBack ? (
          <button
            type="button"
            className="chg-fr-back"
            aria-label={backLabel}
            title={backLabel}
            onClick={onBack}
          >
            <ArrowLeft className="chg-ico" aria-hidden="true" />
          </button>
        ) : null}
        <b>Code changes</b>
        <small>{files.length}</small>
      </header>
      <div className="chg-fr-list">
        {groups.map((group) => (
          <div key={group.directory || "."} className="chg-fr-group">
            {group.directory ? (
              <small className="chg-fr-dir" title={group.directory}>
                <bdi>{group.directory}</bdi>
              </small>
            ) : null}
            {group.files.map((file) => {
              const isOn = activePath === file.path;
              const isViewed = viewedPaths.has(file.path);
              return (
                <button
                  key={file.path}
                  type="button"
                  className={`chg-fr-row${isOn ? " is-on" : ""}`}
                  aria-current={isOn ? "true" : undefined}
                  title={file.path}
                  onClick={() => onSelectFile(file.path)}
                >
                  {isViewed ? <Check className="chg-fr-chk" aria-hidden="true" /> : null}
                  <span className="chg-fr-name">{file.name}</span>
                  {file.binary ? (
                    <span className="chg-pmx chg-pmx-bin">bin</span>
                  ) : (file.additions ?? 0) > 0 || (file.deletions ?? 0) > 0 ? (
                    <span className="chg-pmx">
                      {(file.additions ?? 0) > 0 ? <b>+{file.additions}</b> : null}
                      {(file.deletions ?? 0) > 0 ? <u>−{file.deletions}</u> : null}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </nav>
  );
}
