import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { ChatDockRow, type ChatDockEntryProps } from "./ChatDock";
import { useWorkspaceChatPort } from "@/stores/sessions";

// Live "Working for Xm Ys" indicator. Visible only while a turn is
// in-flight; auto-hides when the agent finishes. Registered as a dock row
// so the docked composer surfaces it the same way the floating composer's
// StatusRow does — one source of truth for "the agent is busy."

export function WorkingDockRow({ dismiss }: ChatDockEntryProps) {
  const { inFlight } = useWorkspaceChatPort();
  const elapsed = useElapsed(inFlight);
  if (!inFlight) return null;
  return (
    <ChatDockRow
      icon={<Loader2 className="size-3.5 animate-spin" />}
      onDismiss={dismiss}
    >
      <span>Working for {formatElapsed(elapsed)}</span>
    </ChatDockRow>
  );
}

function useElapsed(running: boolean): number {
  const [start, setStart] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (running && start == null) setStart(Date.now());
    if (!running) setStart(null);
  }, [running, start]);

  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [running]);

  if (start == null) return 0;
  return Math.floor((now - start) / 1000);
}

function formatElapsed(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s}s`;
}
