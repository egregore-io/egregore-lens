// The conversation surface — thread + session + dm (synthetic DM thread) modes.
// BOTH modes render the BARE Lens ChatPanel: one header layer (the app-header
// with the RP-4 dynamic title), identical to every regular chat (Earl's "one
// contract" + beatrice's one-header DS rule). No nexus-specific header. Thread
// affordances ("+ Add agent") live in the members pane. Threads AND sessions
// live-follow the observe stream. SINGLE RENDERER — no message markup here.
import { useCallback, useEffect, useMemo, useState } from "react";
import { ChatPanel } from "@/ui/features/chat/ChatPanel";
import { Composer } from "@/ui/features/chat/composer/Composer";
import type { SurfaceRenderProps } from "../plugin-api";
import type { NexusUi } from "../runtime";
import { buildNexusChatContract, type NexusConversationRow } from "../chatContract";

export function makeConversation(ui: NexusUi) {
  return function NexusConversation({ params }: SurfaceRenderProps) {
    const mode =
      params.mode === "session"
        ? "session"
        : params.mode === "dm"
          ? "dm"
          : "thread";
    const target = typeof params.target === "string" ? params.target : "";
    const viewAs = typeof params.me === "string" ? params.me : undefined;
    const [rows, setRows] = useState<readonly NexusConversationRow[] | null>(
      null,
    );
    const [loadError, setLoadError] = useState<{
      message: string;
      detail: string;
    } | null>(null);
    const [sending, setSending] = useState(false);
    const operator = ui.identityName();

    const load = useCallback(async () => {
      if (!target) return;
      try {
        const nextRows = await ui.conversationRows(mode, target, viewAs);
        setRows(nextRows);
        setLoadError(null);
      } catch (error) {
        ui.ctx.fail(`nexus.history(${target})`, error);
        setLoadError({
          message: mode === "thread"
            ? `Could not load #${target}`
            : `Could not load ${target}`,
          detail: errorMessage(error),
        });
        setRows([]);
      }
    }, [mode, target, viewAs]);

    useEffect(() => {
      setRows(null);
      setLoadError(null);
      void load();
    }, [load]);

    // Live-follow, BOTH modes: session lanes tail the observe ring buffer;
    // threads re-read history — both on a short tick so new posts/replies
    // appear without a manual refresh (Earl: threads must be realtime).
    useEffect(() => {
      if (!target) return;
      const tick = window.setInterval(() => void load(), 2000);
      return () => window.clearInterval(tick);
    }, [mode, target, load]);

    const contract = useMemo(
      () =>
        buildNexusChatContract({
          chatPlane: ui.ctx.chatPlane!,
          mode,
          target,
          operatorName: operator,
          rows: rows ?? [],
          inFlight: sending,
          resolveMessage: (id) => ui.resolvedMessage(id),
          onSubmit: async (text) => {
            setSending(true);
            try {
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

    // ONE header layer: the bare ChatPanel — the app-header carries the name
    // (# channel / agent), same as any regular Lens chat.
    return (
      <div className="nx-main" data-testid="nexus-conversation">
        {loadError ? (
          <div className="nx-conversation-error" role="alert">
            <span>{loadError.message}</span>
            {loadError.detail ? (
              <span className="nx-conversation-error-detail">
                {loadError.detail}
              </span>
            ) : null}
          </div>
        ) : null}
        <ChatPanel
          contract={contract}
          surfaceId={`nexus-conversation:${target}`}
          className="nx-chat-plane"
          composer={<Composer />}
        />
      </div>
    );
  };
}

/** The right-rail side chat is a SINGLETON surface — reopening it with a
 * different lane must retarget the existing panel. The kernel keeps the
 * original params on dedupe, so openSideChat also broadcasts the new lane
 * and this wrapper overrides params live. */
export function makeSideChat(ui: NexusUi) {
  const Inner = makeConversation(ui);
  return function NexusSideChat(props: SurfaceRenderProps) {
    const [override, setOverride] = useState<SurfaceRenderProps["params"] | null>(
      null,
    );
    useEffect(() => {
      const onParams = (event: Event) => {
        if (event instanceof CustomEvent && event.detail) {
          setOverride(event.detail as SurfaceRenderProps["params"]);
        }
      };
      window.addEventListener("lens:nexus-side-chat-params", onParams);
      return () =>
        window.removeEventListener("lens:nexus-side-chat-params", onParams);
    }, []);
    return <Inner {...props} params={override ?? props.params} />;
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error == null) return "";
  return String(error);
}
