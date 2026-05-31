import { useState } from "react";
import { AuxiliaryChatBar } from "@/features/chat/composer/AuxiliaryChatBar";
import { CodexChatHistory } from "@/features/chat/CodexChatHistory";
import { ComposerInput } from "@/features/chat/composer/ComposerInput";
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import { useLayoutMax } from "./LayoutMaxContext";

// Floating chat overlay used when a non-center slot is maximized. The docked
// chat panel is hidden, so this keeps the same Codex-shaped chat affordance
// available at the bottom of the viewport.

export function FloatingComposer() {
  const { maximized } = useLayoutMax();
  const { readonlyBranchView } = useWorkspace();
  const [open, setOpen] = useState(false);
  if (readonlyBranchView) return null;
  if (!maximized || maximized === "center") return null;

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-3 z-30 px-4">
      <div className="pointer-events-auto mx-auto flex max-w-2xl flex-col items-stretch">
        <div
          className={`lens-floating-transcript overflow-hidden rounded-[20px] border border-border/70 bg-card/95 shadow-2xl ring-1 ring-black/35 transition-[max-height,opacity,margin] duration-200 ease-out ${
            open ? "mb-2 max-h-[60vh] opacity-100" : "mb-0 max-h-0 opacity-0"
          }`}
        >
          <CodexChatHistory compact />
        </div>

        <AuxiliaryChatBar
          forceVisible
          showWorkingState
          transcriptOpen={open}
          onToggleTranscript={() => setOpen((value) => !value)}
          className="max-w-xl"
        />

        <div className="lens-floating-composer relative z-10 rounded-[22px] border border-border/70 bg-card/95 px-3 shadow-2xl ring-1 ring-black/35">
          <ComposerInput placeholder="Ask for follow-up changes" slim />
        </div>
      </div>
    </div>
  );
}
