import { useExplorerSurfaceState } from "@/stores/workbench/explorer";
import { FileTreePane } from "./FileTreePane";
import { FileViewer } from "./FileViewer";
import "./ExplorerSurface.css";

export function ExplorerSurface() {
  const explorer = useExplorerSurfaceState();

  return (
    <section className="explorer-surface">
      <div className="explorer-body">
        <FileViewer
          file={explorer.activeFile}
          openFiles={explorer.openFiles}
          activePath={explorer.activePath}
          loading={explorer.fileLoading}
          error={explorer.fileError}
          onSelectFile={explorer.selectOpenFile}
          onCloseFile={explorer.closeOpenFile}
        />
        <FileTreePane
          tree={explorer.tree}
          loading={explorer.treeLoading}
          error={explorer.treeError}
          activePath={explorer.activePath}
          onOpenFile={explorer.openFile}
        />
      </div>
    </section>
  );
}
