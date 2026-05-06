// Inspector — conversation context only (active turn, history).
//
// Lens treats this as a debugger view, not workspace content — it lives
// inside the floating InspectorWindow (see InspectorWindow.tsx), toggleable
// from the topbar, separate from the IDE grid. Scaffolds, by contrast,
// live in their natural IDE regions (left / right / bottom).

import type { ContextSnapshot, HistoryTurn, ActiveTurn } from "../lib/types";

interface Props {
  snapshot: ContextSnapshot | null;
}

export function ContextInspector({ snapshot }: Props) {
  if (!snapshot) {
    return (
      <div className="inspector-empty">
        <span className="cap">Inspector</span>
        <p className="muted">No context yet.</p>
      </div>
    );
  }

  return (
    <div className="inspector">
      <header className="pane-head">
        <span className="cap">Inspector</span>
        <span className="mono pane-count">cycle {snapshot.episode}</span>
      </header>

      {snapshot.active && <ActiveTurnRow turn={snapshot.active} />}

      {snapshot.history.length > 0 && (
        <section className="history-section">
          <span className="cap history-cap">
            History · {snapshot.history.length} turn
            {snapshot.history.length === 1 ? "" : "s"}
          </span>
          <div className="history-stack">
            {snapshot.history.map((h) => (
              <HistoryRow key={h.depth} turn={h} />
            ))}
          </div>
        </section>
      )}

      {!snapshot.active && snapshot.history.length === 0 && (
        <p className="muted">Conversation hasn't started.</p>
      )}
    </div>
  );
}

function ActiveTurnRow({ turn }: { turn: ActiveTurn }) {
  return (
    <section className="active-section">
      <span className="cap">Active · d0</span>
      <div className="active-row">
        <span className="cap active-role">{turn.role}</span>
        <div className="active-preview">{turn.preview}</div>
      </div>
    </section>
  );
}

function HistoryRow({ turn }: { turn: HistoryTurn }) {
  return (
    <div className="history-row">
      <span className="history-coord mono">d{turn.depth}</span>
      <span className="cap history-role">{turn.role}</span>
      <span className="history-preview">{turn.preview}</span>
    </div>
  );
}
