// The Files reader's rendered Markdown and comment margin, mounted alone with
// the app's shipped stylesheets, for the Chromium geometry check
// (tests/browser/file-comment-rows.mjs). The reader is placed as the Files
// view places it (`.file-preview-main > .markdown-file-preview`), 450 px wide.
// The chosen placement is published on `window.__focus`.
import "@/app/layer-order.css";
import "@/app/styles.css";
import "@/ui/features/explorer/ExplorerSurface.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { FileCommentMarks, type FileCommentFocus } from "@/ui/features/comments/fileReader";
import { SourceMappedMarkdown } from "@/ui/features/explorer/SourceMappedMarkdown";

const COLUMNS = 16;
const row = (cells: string[]) => `| ${cells.join(" | ")} |`;
const wide = [
  row(Array.from({ length: COLUMNS }, (_, index) => `Column ${index + 1}`)),
  row(Array.from({ length: COLUMNS }, () => "---")),
  row(Array.from({ length: COLUMNS }, (_, index) => `build-${index + 1}`)),
  row(Array.from({ length: COLUMNS }, (_, index) => `test-${index + 1}`)),
  row(Array.from({ length: COLUMNS }, (_, index) => `ship-${index + 1}`)),
];

export const DOC = [
  "# Release plan",
  "",
  ...wide,
  "",
  "A paragraph between the tables.",
  "",
  "| Step | Owner |",
  "| ---- | ----- |",
  "| Build | Alpha |",
  "| Test | Grace |",
  "",
  "> | A | B |",
  "> | - | - |",
  "> | 1 | 2 |",
  ">",
  "> Between the quoted tables.",
  ">",
  "> | C | D |",
  "> | - | - |",
  "> | 3 | 4 |",
  "",
  "> | Key | Value |",
  "> | --- | ----- |",
  "> | Apple | Red |",
  "",
  "| Solo | Header |",
  "| ---- | ------ |",
  "",
  "Done.",
].join("\n");

declare global {
  interface Window {
    __focus?: FileCommentFocus | null;
  }
}

function Fixture() {
  const [focus, setFocus] = useState<FileCommentFocus | null>(null);
  return (
    <>
      <button type="button" id="start">Start</button>
      <div className="file-preview-main" style={{ width: 450, height: 700 }}>
        <FileCommentMarks
          path="/repo/docs/plan.md"
          contents={DOC}
          marks={[]}
          focus={focus}
          onFocus={(next) => {
            window.__focus = next;
            setFocus(next);
          }}
          scrollClassName="markdown-file-preview markdown-body"
        >
          <SourceMappedMarkdown markdown={DOC} />
        </FileCommentMarks>
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
