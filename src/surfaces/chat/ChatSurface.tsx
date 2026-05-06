import { useWorkspace } from "@/workspace/WorkspaceProvider";
import { PanelSurface } from "@/shell/PanelSurface";
import { ChatHistory } from "./ChatHistory";
import { Composer } from "./Composer";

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
  const { ready, bootError, snapshot } = useWorkspace();
  const tokens = snapshot?.usage?.loaded ?? null;
  const status = bootError ? "Error" : ready ? "Ready" : "Booting…";
  const accent = bootError
    ? "bg-destructive"
    : ready
    ? "bg-emerald-500"
    : "bg-muted-foreground";
  return (
    <div className="flex h-6 shrink-0 items-center justify-between px-4 text-[10px] uppercase tracking-wider text-muted-foreground">
      <span className="flex items-center gap-1.5" title={bootError ?? status}>
        <span className={`size-1.5 rounded-full ${accent}`} />
        <span>{status}</span>
      </span>
      <span>tokens {tokens != null ? formatTokens(tokens) : "—"}</span>
    </div>
  );
}

function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(2)}k`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}
