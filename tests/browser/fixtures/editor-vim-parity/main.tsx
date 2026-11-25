import "@/app/layer-order.css";
import "@/app/styles.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import CodeMirrorViewer from "@/ui/features/editor/CodeMirrorViewer";

const params = new URLSearchParams(window.location.search);
const scenario = params.get("scenario") ?? "scroll";

// Enable Vim WITHOUT editorPreview to verify graduation in a real browser.
window.localStorage.setItem("lens.experimental.v1", JSON.stringify({ editorVim: true }));

function makeDoc(): string {
  if (scenario === "wrap") {
    const longLine = Array.from({ length: 24 }, (_, i) => `word${String(i).padStart(2, "0")}`).join(" ");
    return `${longLine}\nsecond logical line\nthird logical line`;
  }
  if (scenario === "large") {
    return Array.from({ length: 20_000 }, (_, i) => `const line_${i + 1} = "item_${i + 1}"; // row ${i + 1}`).join("\n");
  }
  return Array.from({ length: 200 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join("\n");
}

function App() {
  const [contents, setContents] = useState(makeDoc);
  const [cursor, setCursor] = useState({ line: 1, column: 1 });
  const width = scenario === "wrap" ? "420px" : "800px";
  const height = "420px";

  return (
    <div
      data-cursor-line={cursor.line}
      data-cursor-col={cursor.column}
      id="vim-fixture-root"
      style={{ width, height, display: "flex", flexDirection: "column" }}
    >
      <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
        <CodeMirrorViewer
          contents={contents}
          editable
          onChange={setContents}
          onCursorChange={setCursor}
          path="/repo/sample.ts"
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
