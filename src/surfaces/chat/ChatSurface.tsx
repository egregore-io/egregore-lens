import { useWorkspace } from "@/workspace/WorkspaceProvider";
import { PanelSurface } from "@/shell/PanelSurface";
import { ChatHistory } from "./ChatHistory";
import { Composer } from "./Composer";
import { Loader2 } from "lucide-react";

// Title-bar / utility chrome lives at the Shell level (AppHeader). The
// chat surface itself is just the transcript scroll + composer + bottom
// status strip.

export function ChatSurface() {
  // pt-9 reserves space for the AppHeader overlay above this single-surface
  // slot — see PanelSurface for the rationale (multi-surface slots get the
  // padding from SlotFrame's Tabs wrapper instead).
  return (
    <PanelSurface className="pt-9">
      <ChatHistory />
      <Composer />
      <BottomStatusBar />
    </PanelSurface>
  );
}

function BottomStatusBar() {
  const { ready, bootError, snapshot, inFlight } = useWorkspace();
  const tokens = snapshot?.usage?.loaded ?? null;
  const status = bootError ? "Error" : inFlight ? "Processing" : ready ? "Ready" : "Booting…";
  const accent = bootError
    ? "bg-destructive"
    : inFlight
    ? "bg-sky-400"
    : ready
    ? "bg-emerald-500"
    : "bg-muted-foreground";
  return (
    <div className="flex h-6 shrink-0 items-center justify-between px-4 text-[10px] uppercase tracking-wider text-muted-foreground">
      <span className="flex items-center gap-1.5" title={bootError ?? status}>
        {inFlight ? (
          <Loader2 className="size-3 animate-spin text-sky-300" />
        ) : (
          <span className={`size-1.5 rounded-full ${accent}`} />
        )}
        <span>{status}</span>
      </span>
      <span className="flex items-center gap-2">
        <span>tokens {tokens != null ? formatTokens(tokens) : "—"}</span>
      </span>
    </div>
  );
}

function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(2)}k`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}
