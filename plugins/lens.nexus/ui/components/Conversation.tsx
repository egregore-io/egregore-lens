// The conversation surface — thread + session modes (there are no DMs).
// Renders through the REAL Lens chat surface (LensChatHistory + the Lens
// composer) via a ChatContract built from nexus data. The only nexus-specific
// chrome is the thread header (mode/project tags); everything below it is the
// house chat plane. SINGLE RENDERER — this plugin owns no message markup.
import { useCallback, useEffect, useMemo, useState } from "react";
import { ChatPanel } from "@/ui/features/chat/ChatPanel";
import { Composer } from "@/ui/features/chat/composer/Composer";
import type { SurfaceRenderProps } from "../plugin-api";
import type { NexusUi } from "../runtime";
import { buildNexusChatContract, type NexusConversationRow } from "../chatContract";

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
              // Thread posts are quick (await + reload). Session prompt-inject
              // is fire-and-forget on the backend (a turn takes ~30s); don't
              // block the composer — the reply arrives on the observe tail
              // (polled every 2s above), and load() shows the injected turn.
              await ui.send(mode, target, text);
              void load();
            } catch (error) {
              ui.ctx.fail(`nexus.send(${target})`, error);
            } finally {
              setSending(false);
            }
          },
        }),
      [mode, target, operator, rows, sending, load],
    );

    // SESSION lanes are regular chats (Earl's ruling): the bare panel,
    // indistinguishable from a session ChatSurface. Threads keep the
    // channel header.
    if (mode === "session") {
      return (
        <div className="nx-main" data-testid="nexus-conversation">
          <ChatPanel
            contract={contract}
            surfaceId={`nexus-conversation:${target}`}
            className="nx-chat-plane"
            composer={<Composer />}
          />
        </div>
      );
    }
    return (
      <div className="nx-main" data-testid="nexus-conversation">
        <ChatPanel
          contract={contract}
          surfaceId={`nexus-conversation:${target}`}
          className="nx-chat-plane"
          composer={<Composer />}
          header={
        <header className="nx-thread-header">
          <span className="nx-thread-title">
            <span className="nx-hash"># </span>
            {target}
          </span>
          <span className="nx-project-tag">
            project · {ui.projectForThread(target) ?? "global"}
          </span>
          <span className="nx-thread-actions">
            <button type="button" className="nx-ghostbtn" title="Add agent to thread">
              + Add agent
            </button>
          </span>
        </header>
          }
        />
      </div>
    );
  };
}
