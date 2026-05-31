import { useEffect, useRef } from "react";
import { Plus } from "lucide-react";
import {
  Button,
  IconButton,
} from "@/ui/design/primitives";
import { ExtensionAssistantComposer } from "@/ui/extensions/chat";
import type { RestoredMessage } from "@/ui/extensions/host";
import { assistantHistoryDisplayContent } from "./actionBoardAssistant";
import type { CaptureMode } from "./actionBoardModel";

export function ActionBoardAssistantBar({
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
      <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-4">
        <IconButton
          type="button"
          title="Add action"
          aria-label="Add action"
          variant="secondary"
          size="icon-lg"
          onClick={() => onModeChange("chooser")}
          className="pointer-events-auto flex size-11 items-center justify-center rounded-full border border-border/70 bg-card/95 text-foreground shadow-2xl ring-1 ring-black/35 hover:bg-accent"
        >
          <Plus className="size-4" />
        </IconButton>
      </div>
    );
  }

  if (mode === "chooser") {
    return (
      <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-4">
        <div className="pointer-events-auto flex items-center gap-1.5 rounded-full border border-border/70 bg-card/95 p-1 shadow-2xl ring-1 ring-black/35">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-8 rounded-full px-3 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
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
            className="h-8 rounded-full bg-primary px-3 text-sm text-primary-foreground hover:bg-primary/90"
            onClick={() => onModeChange("aided")}
          >
            Aided
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-3 z-20 px-4">
      <div ref={aidedBarRef} className="pointer-events-auto mx-auto max-w-2xl">
        <ExtensionAssistantComposer
          disabled={running}
          error={error}
          historyAttribute="data-action-board-assistant-history"
          messages={assistantMessages}
          onRefreshHistory={onRefreshHistory}
          onSubmit={onSubmit}
          placeholder={
            running
              ? "Action Board assistant is creating actions..."
              : "Ask Action Board to create actions..."
          }
          renderMessageContent={assistantHistoryDisplayContent}
          sessionId={assistantSessionId}
          submitLabel={running ? "Creating actions" : "Create actions"}
        />
      </div>
    </div>
  );
}
