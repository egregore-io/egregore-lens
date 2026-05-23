import { useLayoutEffect, useRef, useState } from "react";
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import { PanelSurface } from "@/shell/PanelSurface";
import { useAppPage } from "@/shell/AppPageContext";
import { ExtensionsPage } from "@/shell/ExtensionsPage";
import { MarketplacePage } from "@/shell/MarketplacePage";
import { AgentsPage } from "@/shell/AgentsPage";
import { getExtensionSurface } from "@/extensions/registry";
import { useSettings } from "@/shell/SettingsContext";
import { CanvasChatHistory } from "./CanvasChatHistory";
import { ChatHistory } from "./ChatHistory";
import { CodexChatHistory } from "./CodexChatHistory";
import { Composer } from "./Composer";
import { ArrowDown, ArrowUp, Eye, Loader2 } from "lucide-react";
import { recordPerfTrace } from "@/dev/perfTrace";

// Title-bar / utility chrome lives at the Shell level (AppHeader). The
// chat surface itself is just the transcript scroll + composer + bottom
// status strip.

export function ChatSurface() {
  const { activeIntent, activePage } = useAppPage();
  const { experimental } = useSettings();
  const { chatHydrationStatus, overseerStatus, readonlyBranchView } =
    useWorkspace();
  const bottomChromeRef = useRef<HTMLDivElement>(null);
  const [topOcclusionPx, setTopOcclusionPx] = useState(48);
  const [bottomOcclusionPx, setBottomOcclusionPx] = useState(148);

  useLayoutEffect(() => {
    if (activePage) return;
    const update = () => {
      const styles = getComputedStyle(document.documentElement);
	      const next = readCssPx(styles, "--lens-header-height", 48);
	      setTopOcclusionPx((previous) => {
	        if (Math.abs(previous - next) < 1) return previous;
	        recordPerfTrace("chatSurface.topOcclusionChange", Math.abs(next - previous), {
	          from: previous,
	          to: next,
	        });
	        return next;
	      });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(document.documentElement);
    window.addEventListener("lens:appearance-changed", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("lens:appearance-changed", update);
    };
  }, [activePage]);

  useLayoutEffect(() => {
    if (activePage) return;
    const node = bottomChromeRef.current;
    if (!node) return;
    const update = () => {
      const rect = node.getBoundingClientRect();
	      setBottomOcclusionPx((previous) => {
	        const next = Math.ceil(rect.height);
	        if (Math.abs(previous - next) < 1) return previous;
	        recordPerfTrace("chatSurface.bottomOcclusionChange", Math.abs(next - previous), {
	          from: previous,
	          to: next,
	        });
	        return next;
	      });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [activePage]);

  if (activePage) {
    return (
      <PanelSurface className="lens-header-offset">
        {activePage === "extensions" ? (
          <ExtensionsPage />
        ) : activePage === "extension-surface" ? (
          <ExtensionSurfacePage intent={activeIntent} />
        ) : activePage === "agents" ? (
          <AgentsPage />
        ) : (
          <MarketplacePage initialTab={activePage} />
        )}
      </PanelSurface>
    );
  }

  // lens-header-offset reserves space for the AppHeader overlay above this single-surface
  // slot — see PanelSurface for the rationale (multi-surface slots get the
  // padding from SlotFrame's Tabs wrapper instead).
  return (
    <PanelSurface className="relative overflow-hidden">
      {overseerStatus?.active || readonlyBranchView ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-[1] border border-amber-400/35 shadow-[inset_0_0_0_1px_rgba(251,191,36,0.18),0_0_34px_rgba(251,191,36,0.16)]"
        />
      ) : null}
      {experimental.chatRenderer === "canvas" ? (
        <CanvasChatHistory
          bottomOcclusionPx={bottomOcclusionPx}
          topOcclusionPx={topOcclusionPx}
        />
      ) : experimental.chatRenderer === "codex" ? (
        <CodexChatHistory
          bottomOcclusionPx={bottomOcclusionPx}
          topOcclusionPx={topOcclusionPx}
        />
      ) : (
        <ChatHistory
          bottomOcclusionPx={bottomOcclusionPx}
          topOcclusionPx={topOcclusionPx}
        />
      )}
      {chatHydrationStatus === "pact" ? (
        <div className="pointer-events-none absolute inset-x-0 top-16 z-30 flex justify-center">
          <div className="flex items-center gap-2 rounded-md border border-border/70 bg-background/85 px-3 py-1.5 text-xs text-muted-foreground shadow-lg backdrop-blur">
            <Loader2 className="size-3 animate-spin" />
            <span>Hydrating from PACT</span>
          </div>
        </div>
      ) : null}
      <div
        aria-hidden="true"
        className="lens-chat-top-occlusion pointer-events-none absolute inset-x-0 top-0 z-10"
        style={{ height: topOcclusionPx, right: "var(--lens-scrollbar-gutter)" }}
      />
      <div
        aria-hidden="true"
        className="lens-chat-bottom-occlusion pointer-events-none absolute inset-x-0 bottom-0 z-10"
        style={{ height: bottomOcclusionPx, right: "var(--lens-scrollbar-gutter)" }}
      />
      <div
        ref={bottomChromeRef}
        className="pointer-events-none absolute inset-x-0 bottom-0 z-20"
      >
        <div className="pointer-events-auto">
          {readonlyBranchView ? null : <Composer />}
          <BottomStatusBar />
        </div>
      </div>
    </PanelSurface>
  );
}

function ExtensionSurfacePage({
  intent,
}: {
  intent: ReturnType<typeof useAppPage>["activeIntent"];
}) {
  if (intent?.kind !== "extension-surface") {
    return <ExtensionsPage />;
  }
  const match = getExtensionSurface(intent.extensionId, intent.surfaceId);
  if (!match) {
    return <ExtensionsPage />;
  }
  const Render = match.surface.Render;
  return <Render />;
}

function readCssPx(
  styles: CSSStyleDeclaration,
  name: string,
  fallback: number,
): number {
  const value = Number.parseFloat(styles.getPropertyValue(name));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function BottomStatusBar() {
  const {
    ready,
    bootError,
    snapshot,
    inFlight,
    activeSessionMeta,
    activeProfile,
    overseerStatus,
  } = useWorkspace();
  const [tokenMode, setTokenMode] = useState<"current" | "total">("current");
  const currentTokens = snapshot?.usage?.loaded ?? null;
  const scaffoldTokens = sumScaffoldTokens(snapshot?.scaffolds);
  const sessionInputTokens = activeSessionMeta?.total_input_tokens ?? null;
  const sessionOutputTokens = activeSessionMeta?.total_output_tokens ?? null;
  const sessionTotalTokens =
    activeSessionMeta?.total_tokens ??
    sumIfKnown(sessionInputTokens, sessionOutputTokens);
  const lifetimeTokens = sessionTotalTokens ?? snapshot?.usage?.total ?? null;
  const status = bootError ? "Error" : inFlight ? "Processing" : ready ? "Ready" : "Booting…";
  const accent = bootError
    ? "bg-destructive"
    : inFlight
    ? "bg-sky-400"
    : ready
    ? "bg-emerald-500"
    : "bg-muted-foreground";
  const overseerEnabled = isOverseerEnabled(activeProfile?.bundle.agent_settings);
  const visibleOverseerStatus =
    overseerStatus ??
    (overseerEnabled
      ? {
          active: false,
          detail: "Enabled for this chat profile; waiting for wake cadence.",
          error: null,
          label: "Overseer idle",
          taskId: null,
        }
      : null);
  return (
    <div className="lens-bottom-status-bar flex h-6 shrink-0 items-center justify-between px-4 text-[10px] uppercase tracking-wider text-muted-foreground">
      <span className="flex items-center gap-2" title={bootError ?? status}>
        <span className="flex items-center gap-1.5">
          {inFlight ? (
            <Loader2 className="size-3 animate-spin text-sky-300" />
          ) : (
            <span className={`size-1.5 rounded-full ${accent}`} />
          )}
          <span>{status}</span>
        </span>
        {visibleOverseerStatus ? (
          <span
            className={[
              "flex h-5 w-5 items-center justify-center rounded normal-case tracking-normal",
              visibleOverseerStatus.error
                ? "bg-destructive/15 text-destructive"
                : visibleOverseerStatus.active
                ? "bg-amber-400/10 text-amber-300"
                : "bg-accent/50 text-muted-foreground/60",
            ].join(" ")}
            aria-label={visibleOverseerStatus.label}
            title={[
              visibleOverseerStatus.label,
              visibleOverseerStatus.detail,
              visibleOverseerStatus.taskId
                ? `task ${visibleOverseerStatus.taskId}`
                : null,
            ]
              .filter(Boolean)
              .join("\n")}
          >
            <Eye className="size-3" />
          </span>
        ) : null}
      </span>
      <span className="flex items-center gap-2">
        <button
          type="button"
          className="flex h-5 items-center gap-1 rounded px-1 py-0.5 uppercase tracking-wider hover:bg-accent hover:text-foreground"
          onClick={() =>
            setTokenMode((mode) => (mode === "current" ? "total" : "current"))
          }
          title={
            currentTokens == null && lifetimeTokens == null
              ? "No token estimate loaded yet"
              : `Showing ${
                  tokenMode === "current" ? "current context" : "lifetime session"
                } tokens\nLifetime total: ${formatTokenTitle(lifetimeTokens)} tokens\nInput: ${formatTokenTitle(sessionInputTokens)} tokens\nOutput: ${formatTokenTitle(sessionOutputTokens)} tokens\nCurrent context: ${formatTokenTitle(currentTokens)} tokens\nScaffold render estimate: ${scaffoldTokens.toLocaleString()} tokens`
          }
        >
          {tokenMode === "total" ? (
            <>
              <span>tokens</span>
              <span>{formatOptionalTokens(sessionInputTokens)}</span>
              <ArrowUp className="size-3 text-emerald-400" strokeWidth={2.2} />
              <span className="text-muted-foreground/70">/</span>
              <span>{formatOptionalTokens(sessionOutputTokens)}</span>
              <ArrowDown className="size-3 text-red-400" strokeWidth={2.2} />
            </>
          ) : (
            <>tokens {currentTokens != null ? formatTokens(currentTokens) : "—"}</>
          )}
        </button>
      </span>
    </div>
  );
}

function isOverseerEnabled(settings: Record<string, unknown> | undefined): boolean {
  if (!settings) return false;
  const auxiliaries = settings.auxiliaries;
  if (!auxiliaries || typeof auxiliaries !== "object" || Array.isArray(auxiliaries)) {
    return false;
  }
  return typeof (auxiliaries as Record<string, unknown>).overseer === "string";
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

function formatOptionalTokens(n: number | null): string {
  return n == null ? "—" : formatTokens(n);
}

function formatTokenTitle(n: number | null): string {
  return n == null ? "unknown" : n.toLocaleString();
}

function sumIfKnown(a: number | null, b: number | null): number | null {
  if (a == null && b == null) return null;
  return (a ?? 0) + (b ?? 0);
}
