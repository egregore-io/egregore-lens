import { useLayoutEffect, useState } from "react";
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import { PanelSurface } from "@/shell/PanelSurface";
import { useAppPage } from "@/shell/AppPageContext";
import { useLayoutMax } from "@/shell/LayoutMaxContext";
import { MarketplacePage } from "@/shell/MarketplacePage";
import { ChatHistory } from "./ChatHistory";
import { Composer } from "./Composer";
import { Loader2 } from "lucide-react";

// Title-bar / utility chrome lives at the Shell level (AppHeader). The
// chat surface itself is just the transcript scroll + composer + bottom
// status strip.

export function ChatSurface() {
  const { activePage } = useAppPage();
  const { closeSideAndDockInstantly } = useLayoutMax();

  useLayoutEffect(() => {
    if (activePage) closeSideAndDockInstantly();
  }, [activePage, closeSideAndDockInstantly]);

  if (activePage) {
    return (
      <PanelSurface>
        <MarketplacePage initialTab={activePage} />
      </PanelSurface>
    );
  }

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
  const [tokenView, setTokenView] = useState<"current" | "total">("current");
  const currentTokens = snapshot?.usage?.loaded ?? null;
  const scaffoldTokens = sumScaffoldTokens(snapshot?.scaffolds);
  const totalTokens = snapshot?.usage?.total ?? null;
  const showingTotal = tokenView === "total";
  const tokens = showingTotal ? totalTokens : currentTokens;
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
        <button
          type="button"
          onClick={() =>
            setTokenView((view) => (view === "current" ? "total" : "current"))
          }
          className="rounded px-1 py-0.5 uppercase tracking-wider hover:bg-accent hover:text-foreground"
          title={
            currentTokens == null && totalTokens == null
              ? "No token estimate loaded yet"
              : `Current context: ${formatTokenTitle(currentTokens)} tokens\nScaffold render estimate: ${scaffoldTokens.toLocaleString()} tokens\nChat total: ${formatTokenTitle(totalTokens)} tokens\nClick to show ${showingTotal ? "current context" : "chat total"}`
          }
          aria-label={`Show ${showingTotal ? "current context tokens" : "total chat tokens"}`}
        >
          {showingTotal ? "total" : "tokens"}{" "}
          {tokens != null ? formatTokens(tokens) : "—"}
        </button>
      </span>
    </div>
  );
}

function sumScaffoldTokens(
  scaffolds: { state?: Record<string, unknown> }[] | undefined,
): number {
  if (!scaffolds) return 0;
  return scaffolds.reduce((total, scaffold) => {
    const tokens = scaffold.state?.tokens;
    return total + (typeof tokens === "number" && Number.isFinite(tokens) ? tokens : 0);
  }, 0);
}

function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(2)}k`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

function formatTokenTitle(n: number | null): string {
  return n == null ? "unknown" : n.toLocaleString();
}
