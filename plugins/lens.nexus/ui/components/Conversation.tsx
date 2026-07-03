// The conversation surface — thread + session modes (there are no DMs).
// Renders through the REAL Lens chat surface (LensChatHistory + the Lens
// composer) via a ChatContract built from nexus data. The only nexus-specific
// chrome is the thread header (mode/project tags); everything below it is the
// house chat plane. SINGLE RENDERER — this plugin owns no message markup.
import { useCallback, useEffect, useMemo, useState } from "react";
import { LensChatHistory } from "@/ui/features/chat/lens-copilot/LensChatHistory";
import type { SurfaceRenderProps } from "../plugin-api";
import type { NexusUi } from "../runtime";
import { buildNexusChatContract, type NexusConversationRow } from "../chatContract";
import { HarnessBadge } from "../shared";

export function makeConversation(ui: NexusUi) {
  return function NexusConversation({ params }: SurfaceRenderProps) {
    const mode = params.mode === "session" ? "session" : "thread";
    const target = typeof params.target === "string" ? params.target : "";
    const [rows, setRows] = useState<readonly NexusConversationRow[] | null>(
      null,
    );
    const [sending, setSending] = useState(false);
    const operator = ui.identityName();

    const load = useCallback(async () => {
      if (!target) return;
      try {
        setRows(await ui.conversationRows(mode, target));
      } catch (error) {
        ui.ctx.fail(`nexus.history(${target})`, error);
        setRows([]);
      }
    }, [mode, target]);

    useEffect(() => {
      setRows(null);
      void load();
    }, [load]);

    // SESSION lanes tail the backend's observe ring buffer (the SSE reader
    // lives bridge-side; this pull is local IPC, not gateway polling).
    // THREAD live-follow arrives with the P1-8 events plane — history is a
    // real gateway read, so threads refresh on send/open only until then.
    useEffect(() => {
      if (mode !== "session" || !target) return;
      const tick = window.setInterval(() => {
        void load();
      }, 2000);
      return () => window.clearInterval(tick);
    }, [mode, target, load]);

    const contract = useMemo(
      () =>
        buildNexusChatContract({
          mode,
          target,
          operatorName: operator,
          rows: rows ?? [],
          inFlight: sending,
          onSubmit: async (text) => {
            setSending(true);
            try {
              await ui.send(mode, target, text);
              await load();
            } catch (error) {
              ui.ctx.fail(`nexus.send(${target})`, error);
            } finally {
              setSending(false);
            }
          },
        }),
      [mode, target, operator, rows, sending, load],
    );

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
          <span className="nx-identity">
            {mode === "session" ? "as" : "posting as"} <b>{operator}</b>
            <HarnessBadge kind="human" />
            {mode === "session" ? "operator · injects a turn" : "operator"}
          </span>
          <span className="nx-thread-actions">
            {mode === "thread" ? (
              <button type="button" className="nx-ghostbtn" title="Add agent to thread">
                + Add agent
              </button>
            ) : null}
          </span>
        </header>
        <LensChatHistory
          contract={contract}
          surfaceId={`nexus-conversation:${target}`}
          className="nx-chat-plane"
        />
      </div>
    );
  };
}
