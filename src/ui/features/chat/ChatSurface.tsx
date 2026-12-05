import { useMemo, useState } from "react";
import { SquareTerminal } from "lucide-react";
import { Spinner } from "@/ui/design/primitives";
import { useChatPort } from "@/stores/session/sessions";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { useChatPaneContract } from "@/stores/session/chatPanes/useChatPaneContract";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { buildFooterStatusContract } from "@/ui/workbench/contracts";
import { useSurfaceFrameKey, useSurfaceHeader, type SurfaceHeaderDeclaration } from "@/ui/workbench/frame/surfaceHeader";
import { hasStartedOperatorShell, isOperatorShellDrawerOpen, openOperatorShellDrawer, revealStartedOperatorShellDrawer } from "@/ui/scaffolds/shell/openFloatingShell";
import { operatorSessionShellKey, selectOperatorShellSession } from "@/ui/scaffolds/shell/operatorSessionSelection";
import { LOCAL_SHELL_CWD_PENDING_REASON, useLocalShellCwd } from "@/ui/terminal/useLocalShellCwd";
import { ChatPanel } from "./ChatPanel";
import { useTurnStalled } from "@/stores/session/sessions/runtime/turnStallStore";
import { useConciergeWikiMarkdown } from "./conciergeWikiLinks";
import { Composer } from "./composer/Composer";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { visibleScaffoldNames } from "./scaffoldNames";
import "./chat-shell.css";
import {
  DEFAULT_CHAT_WATERMARK_PLACEMENT,
  placementToCssVars,
} from "./chatWatermarkPlacement";

// Title-bar / utility chrome lives at the Shell level (AppHeader). The
// chat surface itself is just the transcript scroll + composer + bottom
// status strip.

export function ChatSurface({
  pane,
  paneId,
}: Partial<PaneContributionRenderProps> = {}) {
  const chat = useChatPort();
  const layout = useLayoutPortOptional();
  const {
    activeSessionMeta,
    chatHydrationStatus,
    overseerStatus,
  } = chat;
  const lensChatContract = useChatPaneContract({ pane, paneId });
  const shellKey = operatorSessionShellKey(lensChatContract.core.identity.operatorSession);
  const allowStandaloneShell = !shellKey && !pane?.chatBinding;
  const frame = useSurfaceFrameKey();
  const shellCwd = useLocalShellCwd();
  const shellOpen = Boolean(layout && (shellKey
    ? isOperatorShellDrawerOpen(layout, { sessionKey: shellKey })
    : allowStandaloneShell && shellCwd.status === "ready" && isOperatorShellDrawerOpen(layout, { cwd: shellCwd.cwd })));
  const shellWaiting = shellKey ? !layout || !hasStartedOperatorShell(layout, shellKey)
    : !allowStandaloneShell || shellCwd.status === "pending";
  const chatHeaderDecl = useMemo<SurfaceHeaderDeclaration | null>(() => {
    if (!layout) return null;
    return {
      items: [
        {
          id: "chat-tools",
          label: "Chat tools",
          kind: "center",
          content: (
            <div className="lens-surface-frame-center-pill" data-testid="chat-header-center-tools">
              <button
                type="button"
                className="lens-surface-frame-center-btn"
                aria-label={shellOpen ? "Focus Shell" : "Open Shell"}
                aria-pressed={shellOpen}
                title={
                  shellWaiting
                    ? shellKey ? "Use Run in this chat to start its Shell"
                      : allowStandaloneShell ? LOCAL_SHELL_CWD_PENDING_REASON : "Waiting for this session"
                    : shellOpen
                      ? "Focus Shell (your own shell)"
                      : "Open Shell (your own shell)"
                }
                data-testid="chat-header-shell-btn"
                disabled={shellWaiting}
                aria-busy={(allowStandaloneShell && shellCwd.status === "pending") || undefined}
                onClick={() => {
                  if (shellKey && frame) {
                    selectOperatorShellSession(layout, frame, shellKey);
                    revealStartedOperatorShellDrawer(layout, { sessionKey: shellKey });
                  } else if (allowStandaloneShell && shellCwd.status === "ready") {
                    openOperatorShellDrawer(layout, { cwd: shellCwd.cwd });
                  }
                }}
              >
                <SquareTerminal aria-hidden="true" />
              </button>
            </div>
          ),
        },
      ],
    };
  }, [frame, layout, shellOpen, shellCwd, shellKey, shellWaiting, allowStandaloneShell]);
  useSurfaceHeader(chatHeaderDecl);
  const conciergeWikiMarkdown = useConciergeWikiMarkdown(
    isConciergeSession(activeSessionMeta) ? activeSessionMeta?.project_id : null,
  );
  const paneSessionId = pane?.sessionId ?? chat.sessionId;
  // A draft is defined by having NO backend session yet. Once a session id
  // exists, the chat pane is real runtime material and the background sigil
  // gets out of the way.
  const isEmptyDraft = paneSessionId == null;
  const showWatermark = isEmptyDraft;

  const stalled = useTurnStalled(lensChatContract.core.identity.sessionId ?? null);
  const [tokenMode, setTokenMode] = useState<"current" | "total">("current");
  const footerStatusContract = buildFooterStatusContract({
    chat: lensChatContract,
    emptyDraft: isEmptyDraft,
    stalled,
    tokenMode,
  });
  // Legacy sessionId-only panes still read the singleton ChatPort, so keep the
  // race guard for those. Bound panes own their contract independently and do
  // not wait for the global selected session.
  const sessionBound =
    pane?.chatBinding != null ||
    paneSessionId == null ||
    chat.sessionId === paneSessionId;

  // Header occlusion follows the workbench chrome contract; surrounding pane
  // chrome remains owned by the generic workbench layout.
  return (
    <ChatPanel
      className=""
      contract={lensChatContract}
      surfaceId={paneId}
      data-chat-empty={isEmptyDraft ? "true" : undefined}
      style={placementToCssVars(DEFAULT_CHAT_WATERMARK_PLACEMENT)}
      transcriptReady={sessionBound}
      transcriptFallback={
        <div
          className="lens-chat-shell-history"
          data-lens-chat-binding
          aria-busy="true"
        />
      }
      assistantMarkdownComponents={
        conciergeWikiMarkdown.assistantMarkdownComponents
      }
      assistantMarkdownTransform={
        conciergeWikiMarkdown.assistantMarkdownTransform
      }
      overlays={
        <>
          {overseerStatus?.active ? (
            <div
              aria-hidden="true"
              className="lens-chat-shell-overseer-ring u-absolute u-inset-0"
            />
          ) : null}
          {showWatermark ? (
            <div aria-hidden="true" className="lens-chat-shell-watermark" />
          ) : null}
          {chatHydrationStatus === "pact" && !isEmptyDraft ? (
            <div className="lens-chat-shell-hydration-layer">
              <div className="lens-chat-shell-hydration-pill u-row u-gap-2">
                <Spinner className="lens-chat-shell-hydration-spinner" />
                <span>Hydrating from PACT</span>
              </div>
            </div>
          ) : null}
          {isEmptyDraft ? <EmptyDraftHeading chat={chat} /> : null}
        </>
      }
      composer={
        sessionBound ? (
          <Composer />
        ) : null
      }
      footerStatus={{
        contract: footerStatusContract,
        onPagerAction: (action) => {
          if (action.kind !== "activate-pane") return;
          requestPaneActivation(action.paneId, { slot: action.slot });
        },
        onTokenModeToggle: () =>
          setTokenMode((mode) => (mode === "current" ? "total" : "current")),
      }}
    />
  );
}

// ---------------------------------------------------------------------------
// Empty-draft centered hero block
// ---------------------------------------------------------------------------

function EmptyDraftHeading({ chat }: { chat: ReturnType<typeof useChatPort> }) {
  const { activeProfile, snapshot } = chat;
  const scaffoldTypes =
    snapshot?.scaffolds?.map((scaffold) => scaffold.type) ??
    activeProfile?.bundle.scaffolds ??
    [];
  const mounted = visibleScaffoldNames(scaffoldTypes);
  const subtitle =
    mounted.length > 0
      ? `Mounted on this session: ${mounted.join(", ")}.`
      : null;
  return (
    <div className="lens-chat-shell-empty-hero u-absolute">
      <div className="lens-chat-shell-empty-hero-inner">
        <div className="lens-chat-shell-empty-heading-row">
          <h2 className="lens-chat-shell-empty-wordmark-heading">
            <span
              aria-label="Egregore"
              className="lens-chat-shell-empty-wordmark-shell"
              role="img"
            />
          </h2>
        </div>
        {subtitle ? (
          <p className="lens-chat-shell-empty-sub">{subtitle}</p>
        ) : null}
      </div>
    </div>
  );
}

function isConciergeSession(
  session: { terminal_chat_kind?: string | null; terminal_chat_role?: string | null; profile_id?: string | null } | null | undefined,
): boolean {
  return (
    session?.terminal_chat_kind === "concierge" ||
    session?.terminal_chat_role === "concierge" ||
    Boolean(session?.profile_id?.startsWith("project-concierge:"))
  );
}
