import "@/app/layer-order.css";
import "@/app/styles.css";
import "@/ui/features/explorer/ExplorerSurface.css";
import { createRoot } from "react-dom/client";
import type { WorkspaceFileReadResult } from "@/lib/types";
import type { FileEditBinding } from "@/stores/workbench/explorer";
import { FileViewer } from "@/ui/features/explorer/FileViewer";

const params = new URLSearchParams(window.location.search);
const scenario = params.get("scenario") ?? "code";

const codeLines = Array.from({ length: 80 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join("\n");
const mdLines = [
  "# Layout Check",
  "",
  ...Array.from({ length: 50 }, (_, i) => `Paragraph ${i + 1}: verifying that the document body owns the viewport height and scrolls cleanly.`),
].join("\n\n");

function makeFile(path: string, contents: string): WorkspaceFileReadResult {
  return {
    binary: false,
    contents,
    lines: contents.split("\n").length,
    path,
    size_bytes: contents.length,
    tokens: Math.floor(contents.length / 4),
    truncated: false,
  };
}

const file = scenario === "markdown-localhost"
  ? makeFile("/repo/notes.md", mdLines)
  : makeFile("/repo/app.ts", codeLines);

const openEdit = scenario === "readonly-refusal"
  ? async (): Promise<FileEditBinding> => {
      throw new Error("It is not inside a folder linked to a project. Link its folder to a project to edit it here.");
    }
  : async (target: WorkspaceFileReadResult): Promise<FileEditBinding> => ({
      writer: "workspace",
      path: target.path,
      grantId: `grant:${target.path}`,
      baseContents: target.contents,
    });

const versionPreview = scenario === "version-preview"
  ? {
      item: { ref: { record_id: "r1" }, ended_at_ns: 1_700_000_000_000_000_000 } as never,
      result: { exists: true, binary: false } as never,
      file: makeFile("/repo/app.ts", "// historical version\n" + codeLines),
    }
  : null;

const localhostEntries = scenario === "markdown-localhost"
  ? [{ port: 5173, owner: "vite", purpose: "dev server", pid: 1234 }]
  : [];

function App() {
  return (
    <div className="explorer-surface" style={{ width: "100vw", height: "900px" }}>
      <div className="explorer-body">
        <FileViewer
          activePath={file.path}
          canEditFile={true}
          error={null}
          file={file}
          fileEditOwner="fixture-owner"
          fileEditWriter="workspace"
          fileVisit={1}
          loading={false}
          localhostEntries={localhostEntries}
          onBackToCurrentVersion={() => undefined}
          onBeginVersionRestore={() => undefined}
          onCancelVersionRestore={() => undefined}
          onCloseFile={() => undefined}
          onConfirmVersionRestore={() => undefined}
          onOpenFileEdit={openEdit}
          onSaveFile={async (_binding, contents) => ({ ...file, contents })}
          onSelectFile={() => undefined}
          onToggleTree={() => undefined}
          onToggleVersionCompare={() => undefined}
          openPaths={[file.path]}
          treeOpen={false}
          versionPreview={versionPreview}
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
