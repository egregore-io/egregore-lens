import { Users } from "lucide-react";
import { ChatDockRow, type ChatDockEntryProps } from "./ChatDock";

// Placeholder until a sub-agents/auxiliaries scaffold exists. Hidden in
// Stage 0a — the moment egregore-v2 surfaces a worker count we can read,
// this row lights up automatically.

export function BackgroundAgentsDockRow({ dismiss }: ChatDockEntryProps) {
  const count = useBackgroundAgentCount();
  if (count === 0) return null;

  return (
    <ChatDockRow icon={<Users className="lens-dock-icon" />} onDismiss={dismiss}>
      <span>
        {count} background agent{count === 1 ? "" : "s"}
      </span>
    </ChatDockRow>
  );
}

function useBackgroundAgentCount(): number {
  // TODO: read from the future agents scaffold; 0 keeps the row hidden.
  return 0;
}
