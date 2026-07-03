// The conversation surface — TWO modes (wire-locked: there are no DMs):
//   thread  — posting as the operator (acts-as human)
//   session — the operator observing one agent session; the composer INJECTS
//             a turn and is VISUALLY DISTINCT (wire crit ruling)
//
// HARD CONTRACT NOTE (chat-plane reuse): the shipped build renders history
// through the kernel chat plane via ctx.chatPlane (platform P1-8, not landed
// yet). Until then this component renders rows through a local presenter
// whose row model is chat-contract-shaped — binding to the chat plane swaps
// the presenter, not the data flow. No second chat renderer ships.
import { useEffect, useState } from "react";
import type { SurfaceRenderProps } from "../plugin-api";
import type { NexusUi } from "../runtime";
import { shortSession } from "../model";
import { HarnessBadge } from "../shared";

type Row = {
  key: string;
  author: string;
  authorKind: string;
  mine: boolean;
  when: number;
  body: string;
};

export function makeConversation(ui: NexusUi) {
  return function NexusConversation({ params }: SurfaceRenderProps) {
    const mode = params.mode === "session" ? "session" : "thread";
    const target = typeof params.target === "string" ? params.target : "";
    const [rows, setRows] = useState<readonly Row[] | null>(null);
    const [draft, setDraft] = useState("");
    const [sending, setSending] = useState(false);
    const operator = ui.identityName();

    useEffect(() => {
      let cancelled = false;
      setRows(null);
      if (!target) return;
      ui.conversationRows(mode, target).then(
        (loaded) => { if (!cancelled) setRows(loaded); },
        (error) => { ui.ctx.fail(`nexus.history(${target})`, error); if (!cancelled) setRows([]); },
      );
      return () => { cancelled = true; };
    }, [mode, target]);

    const send = async () => {
      const body = draft.trim();
      if (!body || sending) return;
      setSending(true);
      try {
        await ui.send(mode, target, body);
        setDraft("");
        setRows(await ui.conversationRows(mode, target));
      } catch (error) {
        ui.ctx.fail(`nexus.send(${target})`, error);
      } finally {
        setSending(false);
      }
    };

    return (
      <div className="nx-main" data-testid="nexus-conversation">
        <header className="nx-thread-header">
          <span className="nx-thread-title">
            {mode === "thread" ? <span className="nx-hash"># </span> : null}
            {target}
          </span>
          {mode === "session" ? (
            <span className="nx-mode-tag">session · observe</span>
          ) : (
            <span className="nx-project-tag">
              project · {ui.projectForThread(target) ?? "global"}
            </span>
          )}
          <span className="nx-thread-actions">
            {mode === "thread" ? (
              <button type="button" className="nx-ghostbtn" title="Add agent to thread">
                + Add agent
              </button>
            ) : null}
          </span>
        </header>
        <div className="nx-conv">
          {rows === null ? (
            <>
              <div className="nx-skeleton" />
              <div className="nx-skeleton" />
            </>
          ) : rows.length === 0 ? (
            <div className="nx-sys">no messages yet</div>
          ) : (
            rows.map((row) =>
              row.mine ? (
                <div className="nx-row nx-row-me" key={row.key}>
                  <div className="nx-author">
                    <span className="nx-when">{when(row.when)}</span>
                    <HarnessBadge kind="human" />
                    <b>{row.author}</b>
                    {mode === "session" ? (
                      <span className="nx-session-chip">operator · injected turn</span>
                    ) : null}
                  </div>
                  <div className="nx-me-bubble">{row.body}</div>
                </div>
              ) : (
                <div className="nx-row" key={row.key}>
                  <div className="nx-author">
                    <b>{row.author}</b>
                    <HarnessBadge kind={row.authorKind} />
                    <span className="nx-session-chip">
                      {shortSession(ui.sessionForAgent(row.author) ?? "")}
                    </span>
                    <span className="nx-when">{when(row.when)}</span>
                  </div>
                  <div className="nx-msg">{row.body}</div>
                </div>
              ),
            )
          )}
        </div>
        <div className="nx-composer" data-mode={mode}>
          <textarea
            placeholder={
              mode === "session"
                ? `Prompt session — injects a turn into ${target}'s session…`
                : `Message # ${target}…`
            }
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void send();
              }
            }}
          />
          <div className="nx-composer-bar">
            <span className="nx-identity">
              {mode === "session" ? "as" : "posting as"} <b>{operator}</b>
              <HarnessBadge kind="human" />
              {mode === "session" ? "operator · injects a turn" : "operator"}
            </span>
            <button
              type="button"
              className="nx-send"
              disabled={!draft.trim() || sending}
              onClick={() => void send()}
            >
              Send
            </button>
          </div>
        </div>
      </div>
    );
  };
}

function when(timestamp: number): string {
  if (!timestamp) return "";
  return new Date(timestamp).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}
