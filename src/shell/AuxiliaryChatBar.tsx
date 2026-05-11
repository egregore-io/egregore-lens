import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { ChatHistory } from "@/surfaces/chat/ChatHistory";
import { ComposerInput } from "@/surfaces/chat/ComposerInput";
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import type { ToolCallChip } from "@/lib/types";
import { useLayoutMax } from "./LayoutMaxContext";

// Floating chat overlay used when a non-center slot is maximized. The chat
// panel is hidden but the user still needs to talk to the agent — this is
// the surface they reach to do that.
//
// Layout matches reference (image #27): two stacked floating pills with a
// small gap between them. The top pill is the status / drawer handle; the
// bottom pill is the composer. Opening the drawer expands a chat-history
// scroll panel between them.
//
//   ╭───── Working for Xm Ys     ›  ─╮   ← status pill (toggle)
//   │  (chat history when open)       │   ← scroll, between only when open
//   ╭─────────────────────────────────╮
//   │ +  Ask for follow-up changes  ➤ │   ← composer pill
//   ╰─────────────────────────────────╯

export function FloatingComposer() {
  const { maximized } = useLayoutMax();
  const [open, setOpen] = useState(false);
  if (!maximized || maximized === "center") return null;

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-3 z-30 px-4">
      <div className="pointer-events-auto mx-auto flex max-w-2xl flex-col items-stretch">
        {/* Optional chat history sits above the status tab, inside its own
            rounded card so it reads as a transcript expanding upward from
            the status handle. */}
        <div
          className={`overflow-hidden rounded-xl border border-border bg-card shadow-2xl ring-1 ring-black/40 transition-[max-height,opacity,margin] duration-200 ease-out ${
            open ? "mb-1.5 max-h-[60vh] opacity-100" : "mb-0 max-h-0 opacity-0"
          }`}
        >
          <ChatHistory compact />
        </div>

        {/* Status "tab" — narrower than the composer, sits flush on top of
            the composer (no bottom border, no rounded-bottom) so the two
            visually merge into one piece. */}
        <StatusTab open={open} onToggle={() => setOpen((v) => !v)} />

        {/* Composer — full width slim pill. Top corners stay square at the
            spot where the status tab covers it, so the seam reads cleanly. */}
        <div className="rounded-xl rounded-tl-none border border-border bg-card px-3 shadow-2xl ring-1 ring-black/40">
          <ComposerInput placeholder="Ask for follow-up changes" slim />
        </div>
      </div>
    </div>
  );
}

function StatusTab({
  open,
  onToggle,
}: {
  open: boolean;
  onToggle: () => void;
}) {
  const { inFlight, pending, streaming, toolCalls } = useWorkspace();
  const elapsed = useElapsed(inFlight);
  const label = inFlight
    ? formatStatusLabel({
        elapsed,
        pendingCount: pending.length,
        streaming,
        toolCalls,
      })
    : "Show transcript";

  return (
    <button
      type="button"
      onClick={onToggle}
      className="-mb-px flex h-8 w-fit max-w-full shrink-0 items-center gap-2 self-start rounded-t-xl border border-b-0 border-border bg-card px-3 text-xs text-muted-foreground shadow-2xl ring-1 ring-black/40 hover:text-foreground"
    >
      <span className="truncate text-left">{label}</span>
      <ChevronRight
        className={`size-3.5 transition-transform ${open ? "rotate-90" : "rotate-0"}`}
      />
    </button>
  );
}

// Tracks elapsed seconds while `running` is true; resets on the rising edge.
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

function formatStatusLabel({
  elapsed,
  pendingCount,
  streaming,
  toolCalls,
}: {
  elapsed: number;
  pendingCount: number;
  streaming: string;
  toolCalls: ToolCallChip[];
}) {
  const runningTool = [...toolCalls].reverse().find((call) => call.status === "running");
  const lastTool = toolCalls[toolCalls.length - 1];
  let base = "Thinking";
  if (runningTool) base = `Running ${formatToolName(runningTool.name)}`;
  else if (streaming) base = "Writing";
  else if (lastTool && Date.now() - lastTool.timestamp < 15_000) base = "Working";

  const queued = pendingCount > 0 ? ` · ${pendingCount} queued` : "";
  return `${base} for ${formatElapsed(elapsed)}${queued}`;
}

function formatToolName(name: string) {
  return name.replace(/_/g, " ");
}
