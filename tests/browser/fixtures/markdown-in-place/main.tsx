import "@/app/layer-order.css";
import "@/app/styles.css";
import "@/ui/features/explorer/ExplorerSurface.css";
import "@/ui/features/explorer/list/FilesList.css";
import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { EditorView } from "@codemirror/view";
import { FileViewer, type FilesRailControls } from "@/ui/features/explorer/FileViewer";
import { useListPane } from "@/ui/workbench/listPane/useListPane";
import type { WorkspaceFileReadResult } from "@/lib/types";
import page from "./page.md?raw";

const params = new URLSearchParams(window.location.search);
if (params.has("vim")) window.localStorage.setItem("lens.experimental.v1", JSON.stringify({ editorVim: true }));
document.documentElement.dataset.theme = params.get("theme") ?? "dark";

const size = Number(params.get("mb") ?? 0) * 1024 * 1024;
const text = size ? page.repeat(Math.ceil(size / page.length)) : page;
const read = (contents: string): WorkspaceFileReadResult => ({
  path: "/repo/docs/notes.md", contents, lines: contents.split("\n").length, tokens: 1, size_bytes: contents.length, truncated: false, binary: false,
});

/** The disk behind the pane: a grant holds the text it was given for. */
const disk = { text, saves: [] as string[], opens: 0 };
Object.assign(window, { disk, editor: () => EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!) });

function App() {
  const [file, setFile] = useState(() => read(text));
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const pane = useListPane({ name: "fixture", root, list: list as never, enabled: true, active: true, nothingOpen: false });
  const rail: FilesRailControls = {
    browsing: false, allFilesPane: null, onShowAllFiles: () => undefined, onUp: () => undefined, upDisabled: false,
    upLabel: "Up", folderPath: "/repo", onSubmitFolderPath: () => undefined,
    bar: { pane, list: null, onFind: () => undefined, onOpenPath: () => undefined },
  };
  return (
    <div ref={root} className="explorer-body" style={{ height: "100vh" }}>
      <FileViewer
        file={file} activePath={file.path} openPaths={[file.path]} loading={false} error={null} treeOpen={false} fileVisit={1}
        fileEditOwner="fixture" filesRail={rail} canEditFile projectRoot="/repo"
        onToggleTree={() => undefined} onSelectFile={() => undefined} onCloseFile={() => undefined} onOpenPath={() => undefined}
        onOpenFileEdit={async (target) => {
          disk.opens += 1;
          await new Promise((resolve) => setTimeout(resolve, 60));
          return { writer: "workspace", path: target.path, grantId: disk.text, baseContents: disk.text };
        }}
        onSaveFile={async (binding, contents) => {
          if (binding.writer !== "workspace" || binding.grantId !== disk.text) throw new Error("It changed on disk.");
          disk.text = contents;
          disk.saves.push(contents);
          setFile(read(contents));
          return read(contents);
        }}
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
