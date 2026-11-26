import "@/app/layer-order.css";
import "@/app/styles.css";
import "@/ui/features/explorer/ExplorerSurface.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { createFakeActionItemsBackend, domainCommentsRuntime } from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { FileCommentPanel, useFileComments, type FileCommentFocus } from "@/ui/features/comments/fileReader";
import decisions from "./editor-decisions.md?raw";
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

// Preserve the original source coordinates for this excerpt of Bravo's Preview reproduction.
const files: Record<string, WorkspaceFileReadResult> = {
  "list-comments": { ...makeFile("/repo/editor-decisions.md", "\n".repeat(29) + decisions), content_hash: params.get("contentHash") },
  "markdown-localhost": makeFile("/repo/notes.md", mdLines),
};
const file = files[scenario] ?? makeFile("/repo/app.ts", codeLines);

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

const comments = domainCommentsRuntime();
const port = createRuntimeCommentsPort(comments);
if (scenario === "list-comments") {
  const backend = createFakeActionItemsBackend();
  backend.install();
  installLensRuntime(createTestRuntime({ comments }));
  Object.assign(window, {
    openedFileThreads: () => backend.state.calls
      .filter(call => call.command === "comments.thread_open")
      .map(call => call.args.subject),
  });
}

function App() {
  const [focus, setFocus] = useState<FileCommentFocus | null>(null);
  const { marks } = useFileComments(scenario === "list-comments" ? port : null, file.path);
  return (
    <div className="explorer-surface" style={{ width: "100vw", height: "900px" }}>
      <div className="explorer-body">
        <FileViewer
          activePath={file.path}
          canEditFile={true}
          error={null}
          file={file}
          fileComments={scenario === "list-comments" ? { path: file.path, marks, focus, onFocus: setFocus } : null}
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
        {focus?.kind === "place" && (
          <FileCommentPanel
            focus={focus}
            marks={marks}
            contents={file.contents}
            contentHash={file.content_hash}
            port={port}
            readSaved={async () => ({ contents: file.contents, truncated: false })}
            onClose={() => setFocus(null)}
            onFocus={setFocus}
          />
        )}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
