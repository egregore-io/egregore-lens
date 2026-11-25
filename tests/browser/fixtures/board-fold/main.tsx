// A project board in the Board view, mounted alone with the app's shipped
// stylesheets, for the Chromium fold check (tests/browser/board-fold.mjs):
// the real KanbanBoard (fold control, strip, card drag). Done and Cancelled
// hold cards (they start folded); Blocked is empty (a strip, as before). A
// drop is published on `window.__moved`.
import "@/app/layer-order.css";
import "@/app/styles.css";
import "@/ui/extensions/action-board/action-board.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { KanbanBoard } from "@/ui/extensions/action-board/ActionBoardViews";
import { __actionColumnsTest, builtInColumns } from "@/ui/extensions/action-board/actionBoardColumns";
import { EMPTY_DRAFT, type ActionItem } from "@/ui/extensions/action-board/actionBoardModel";

declare global {
  interface Window {
    __moved?: { id: string; status: string };
  }
}

const SCOPE = new URLSearchParams(location.search).get("scope") ?? "p1";
__actionColumnsTest.publish(builtInColumns(SCOPE));

const ticket = (id: string, status: string, title: string): ActionItem => ({
  ...EMPTY_DRAFT, id, ref: null, title, status, egregoreProjectId: SCOPE, createdAt: 1, updatedAt: 1,
});
const initial = [
  ticket("t1", "todo", "Wire it"),
  ticket("t2", "in_progress", "Ship it"),
  ...Array.from({ length: 5 }, (_, i) => ticket(`d${i}`, "done", `Finished ${i}`)),
  ticket("c1", "cancelled", "Dropped one"),
  ticket("c2", "cancelled", "Dropped two"),
];

function Board() {
  const [items, setItems] = useState(initial);
  return (
    <main style={{ padding: 0 }}>
      <KanbanBoard scope={SCOPE} items={items} selectedId={null} onSelect={() => undefined} onOpenDetail={() => undefined}
        onMove={(id, status) => {
          window.__moved = { id, status };
          setItems((rows) => rows.map((row) => (row.id === id ? { ...row, status } : row)));
        }} />
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Board />);
