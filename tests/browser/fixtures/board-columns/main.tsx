// A project board's columns, mounted alone with the app's shipped
// stylesheets, for the Chromium geometry and drag check
// (tests/browser/board-columns.mjs): the real BoardColumnsViewport with the
// real card drag (useActionCardDrag) and the real Add column control, in a
// board as wide as the page. One ticket sits in "In Progress"; every other
// column is empty (drawn as a strip). A drop is published on `window.__moved`,
// a submitted column on `window.__created`.
import "@/app/layer-order.css";
import "@/app/styles.css";
import "@/ui/extensions/action-board/action-board.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { BoardColumnsViewport, statusColumns } from "@/ui/extensions/action-board/BoardColumnsViewport";
import { AddColumn, type ColumnAdminState } from "@/ui/extensions/action-board/BoardColumnAdmin";
import { useActionCardDrag } from "@/ui/extensions/action-board/useActionCardDrag";
import { __actionColumnsTest, builtInColumns, captureBoardIntent, type ActionColumnsAdmin } from "@/ui/extensions/action-board/actionBoardColumns";
import type { ActionItem } from "@/ui/extensions/action-board/actionBoardModel";

declare global {
  interface Window {
    __moved?: { id: string; status: string };
    __created?: { name: string; kind: string };
  }
}

const SCOPE = "p1";
const base = builtInColumns(SCOPE);
// The built-ins plus a custom column at the end (where a new column lands).
__actionColumnsTest.publish({
  ...base,
  columns: [...base.columns, { ...base.columns[0]!, id: "triage", name: "Triage queue", kind: "active", position: 99 }],
});

// Two tickets in "In Progress": a drop of one elsewhere leaves two occupied columns,
// so a narrow board splits into pages (the destination must stay in view).
const initial = [
  { id: "t1", title: "Wire it", status: "in_progress", egregoreProjectId: SCOPE },
  { id: "t2", title: "Ship it", status: "in_progress", egregoreProjectId: SCOPE },
] as unknown as ActionItem[];

const state: ColumnAdminState = {
  scope: SCOPE,
  renaming: null,
  deleting: null,
  renamingIntent: null,
  deletingIntent: null,
  setRenaming: () => undefined,
  setDeleting: () => undefined,
  intent: (columnId) => captureBoardIntent(SCOPE, columnId, true),
  run: (_intent, write) => void write(),
};
const admin = {
  create: async (input: { name: string; kind: string }) => {
    window.__created = input;
  },
} as unknown as ActionColumnsAdmin;

function Board() {
  // A drop moves the ticket (as the store's answer would), and is published.
  const [items, setItems] = useState(initial);
  const drag = useActionCardDrag(items, (item, status) => {
    window.__moved = { id: item.id, status };
    setItems((rows) => rows.map((row) => (row.id === item.id ? { ...row, status } : row)));
  });
  return (
    <main style={{ padding: 0 }}>
      <BoardColumnsViewport className="lens-board-kanban-scroll" columnClassName="lens-board-kanban-col"
        columns={statusColumns(items, SCOPE)} columnProps={drag.columnProps} landed={drag.landed}
        trailing={<AddColumn admin={admin} state={state} />}>
        {({ status, items: rows, column }) => (
          <>
            <h2 className="lens-board-kanban-col-title">{column?.name ?? status}</h2>
            <div className="lens-board-kanban-col-body">
              {rows.length === 0 ? <div className="lens-board-kanban-empty">Drop actions here</div> : rows.map((row) => (
                <article key={row.id} className="lens-board-kanban-card">
                  <div className="lens-project-action-card-head" {...drag.cardProps(row.id)}>{row.title}</div>
                </article>
              ))}
            </div>
          </>
        )}
      </BoardColumnsViewport>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Board />);
