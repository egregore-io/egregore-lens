import { useEffect, useRef } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { ExtensionAssistantComposer } from "@/ui/extensions/chat";
import type { RestoredMessage } from "@/ui/extensions/host";
import { assistantHistoryDisplayContent } from "./actionBoardAssistant";
import type { CaptureMode } from "./actionBoardModel";
import { said } from "@/lib/boardWord";

export function ActionBoardAssistantBar({
  projectId,
  assistantMessages,
  assistantSessionId,
  error,
  mode,
  onManual,
  onModeChange,
  onRefreshHistory,
  onSubmit,
  running,
}: {
  projectId: string | null;
  assistantMessages: RestoredMessage[];
  assistantSessionId: string | null;
  error: string | null;
  mode: CaptureMode;
  onManual: () => void;
  onModeChange: (mode: CaptureMode) => void;
  onRefreshHistory: () => void | Promise<void>;
  onSubmit: (text: string) => void | Promise<void>;
  running: boolean;
}) {
  const aidedBarRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (mode !== "aided") return;
    const dismissIfOutside = (event: PointerEvent | FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (aidedBarRef.current?.contains(target)) return;
      if (
        target instanceof Element &&
        target.closest("[data-action-board-assistant-history]")
      )
        return;
      onModeChange("idle");
    };
    document.addEventListener("pointerdown", dismissIfOutside, true);
    document.addEventListener("focusin", dismissIfOutside, true);
    return () => {
      document.removeEventListener("pointerdown", dismissIfOutside, true);
      document.removeEventListener("focusin", dismissIfOutside, true);
    };
  }, [mode, onModeChange]);

  if (mode === "idle") {
    return (
      <div className="lens-board-fab-layer u-center">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => onModeChange("chooser")}
          className="lens-board-fab"
        >
          <Plus className="lens-board-rail-heading-glyph" />
          {said(projectId, "New ticket")}
        </Button>
      </div>
    );
  }

  if (mode === "chooser") {
    return (
      <div className="lens-board-fab-layer u-center">
        <div className="lens-board-chooser">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="lens-board-chooser-btn"
            onClick={() => {
              onManual();
              onModeChange("idle");
            }}
          >
            Manual
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            className="lens-board-chooser-btn"
            onClick={() => onModeChange("aided")}
          >
            Aided
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="lens-board-aided-layer">
      <div ref={aidedBarRef} className="lens-board-aided-wrap">
        <ExtensionAssistantComposer
          disabled={running}
          error={error}
          historyAttribute="data-action-board-assistant-history"
          messages={assistantMessages}
          onRefreshHistory={onRefreshHistory}
          onSubmit={onSubmit}
          placeholder={
            running
              ? said(projectId, "Action Board assistant is creating tickets...")
              : said(projectId, "Ask Action Board to create tickets...")
          }
          renderMessageContent={assistantHistoryDisplayContent}
          sessionId={assistantSessionId}
          submitLabel={said(projectId, running ? "Creating tickets" : "Create tickets")}
        />
      </div>
    </div>
  );
}
