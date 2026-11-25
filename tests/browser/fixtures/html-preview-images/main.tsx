import "@/app/layer-order.css";
import "@/app/styles.css";
import "@/ui/features/explorer/ExplorerSurface.css";
import { createRoot } from "react-dom/client";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { FileViewer } from "@/ui/features/explorer/FileViewer";

declare global {
  interface Window {
    __FIXTURE__?: {
      htmlPath: string;
      htmlContents: string;
      projectRoot: string;
    };
  }
}

const config = window.__FIXTURE__;
if (!config) {
  throw new Error("Missing window.__FIXTURE__ configuration.");
}

const file: WorkspaceFileReadResult = {
  binary: false,
  contents: config.htmlContents,
  lines: config.htmlContents.split("\n").length,
  path: config.htmlPath,
  size_bytes: config.htmlContents.length,
  tokens: Math.floor(config.htmlContents.length / 4),
  truncated: false,
};

function App() {
  return (
    <div className="explorer-surface" style={{ width: "100vw", height: "900px" }}>
      <FileViewer
        activePath={file.path}
        error={null}
        file={file}
        loading={false}
        onCloseFile={() => {}}
        onSelectFile={() => {}}
        onToggleTree={() => {}}
        openPaths={[file.path]}
        projectRoot={config.projectRoot}
        treeOpen={false}
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
