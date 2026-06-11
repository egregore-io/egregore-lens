import { useLayoutEffect, useRef, useState } from "react";
import { PanelSurface } from "@/ui/design/patterns";
import { Button } from "@/ui/design/primitives";
import { useChatPort } from "@/stores/session/sessions";
import { CodexChatHistory } from "./CodexChatHistory";
import { Composer } from "./composer/Composer";
import { ControlRequestDock } from "./ControlRequests";
import { ArrowDown, ArrowUp, Eye, Loader2 } from "lucide-react";
import { recordPerfTrace } from "@/ui/dev/perfTrace";
import { scaffoldDisplayName } from "./scaffoldNames";
import "./chat-shell.css";

// Title-bar / utility chrome lives at the Shell level (AppHeader). The
// chat surface itself is just the transcript scroll + composer + bottom
// status strip.

export function ChatSurface() {
  const chat = useChatPort();
  const { chatHydrationStatus, overseerStatus, readonlyBranchView } = chat;
  const bottomChromeRef = useRef<HTMLDivElement>(null);
  const [topOcclusionPx, setTopOcclusionPx] = useState(48);
  const [bottomOcclusionPx, setBottomOcclusionPx] = useState(148);

  useLayoutEffect(() => {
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
  }, []);

  useLayoutEffect(() => {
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
  }, []);

  // lens-header-offset reserves space for the AppHeader overlay above this
  // single-surface slot. The workbench owns any surrounding pane chrome.
  return (
    <PanelSurface className="lens-chat-shell-root u-relative">
      {overseerStatus?.active || readonlyBranchView ? (
        <div
          aria-hidden="true"
          className="lens-chat-shell-overseer-ring u-absolute u-inset-0"
        />
      ) : null}
      <CodexChatHistory
        bottomOcclusionPx={bottomOcclusionPx}
        topOcclusionPx={topOcclusionPx}
      />
      {chatHydrationStatus === "pact" ? (
        <div className="lens-chat-shell-hydration-layer">
          <div className="lens-chat-shell-hydration-pill u-row u-gap-2">
            <Loader2 className="lens-chat-shell-hydration-spinner" />
            <span>Hydrating from PACT</span>
          </div>
        </div>
      ) : null}
      <div
        aria-hidden="true"
        className="lens-chat-top-occlusion lens-chat-shell-occlusion-top u-absolute"
        style={{ height: topOcclusionPx, right: "var(--lens-scrollbar-gutter)" }}
      />
      <div
        aria-hidden="true"
        className="lens-chat-bottom-occlusion lens-chat-shell-occlusion-bottom u-absolute"
        style={{ height: bottomOcclusionPx, right: "var(--lens-scrollbar-gutter)" }}
      />
      <div
        ref={bottomChromeRef}
        className="lens-chat-shell-bottom-chrome u-absolute"
      >
        <div className="lens-chat-shell-bottom-chrome-inner">
          <ControlRequestDock />
          {readonlyBranchView ? (
            <div className="lens-chat-shell-readonly-banner u-row u-gap-3">
              <Eye className="lens-chat-shell-readonly-icon u-shrink-0" />
              <span className="lens-chat-shell-readonly-text u-min-w-0 u-flex-1 u-truncate">
                Viewing {readonlyBranchView.auxiliaryKind || "auxiliary"} branch
                (read-only)
              </span>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                onClick={() =>
                  void chat.selectSession(readonlyBranchView.parentSessionId)
                }
              >
                Back to main session
              </Button>
            </div>
          ) : (
            <Composer />
          )}
          <BottomStatusBar />
        </div>
      </div>
    </PanelSurface>
  );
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
    activeModel,
    activeProfile,
    activeSessionMeta,
    bootError,
    inFlight,
    overseerStatus,
    ready,
    snapshot,
  } = useChatPort();
  const [tokenMode, setTokenMode] = useState<"current" | "total">("current");
  const currentTokens = snapshot?.usage?.loaded ?? null;
  const scaffoldTokens = sumScaffoldTokens(snapshot?.scaffolds);
  const sessionInputTokens = activeSessionMeta?.total_input_tokens ?? null;
  const sessionOutputTokens = activeSessionMeta?.total_output_tokens ?? null;
  const sessionTotalTokens =
    activeSessionMeta?.total_tokens ??
    sumIfKnown(sessionInputTokens, sessionOutputTokens);
  const lifetimeTokens = sessionTotalTokens ?? snapshot?.usage?.total ?? null;
  const profileName =
    activeProfile?.bundle.name ?? activeSessionMeta?.profile_name ?? "profile";
  const provider = activeModel?.provider ?? activeSessionMeta?.provider ?? "provider";
  const scaffoldTypes =
    snapshot?.scaffolds?.map((scaffold) => scaffold.type) ??
    activeProfile?.bundle.scaffolds ??
    [];
  const scaffoldNames = scaffoldTypes
    .map((type) => scaffoldDisplayName(type))
    .filter(Boolean)
    .slice(0, 4);
  const workspaceSummary =
    scaffoldNames.length > 0
      ? `${profileName} · ${provider} · ${scaffoldNames.join(" / ")}`
      : `${profileName} · ${provider}`;
  const status = bootError ? "Error" : inFlight ? "Processing" : ready ? "Ready" : "Booting…";
  const tone = bootError ? "danger" : inFlight ? "busy" : ready ? "ready" : "idle";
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
    <div className="lens-bottom-status-bar lens-chat-shell-status-bar">
      <span className="u-row u-gap-2" title={bootError ?? status}>
        <span className="lens-chat-shell-status-cluster u-row">
          {inFlight ? (
            <Loader2 className="lens-running-indicator lens-chat-shell-status-spinner" />
          ) : (
            <span className="lens-chat-shell-status-dot" data-tone={tone} />
          )}
          <span>{status}</span>
        </span>
        {visibleOverseerStatus ? (
          <span
            className="lens-chat-shell-overseer-badge u-center"
            data-state={
              visibleOverseerStatus.error
                ? "error"
                : visibleOverseerStatus.active
                ? "active"
                : "idle"
            }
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
            <Eye className="lens-chat-shell-icon-sm" />
          </span>
        ) : null}
      </span>
      <span
        className="lens-chat-shell-status-summary"
        title={workspaceSummary}
      >
        {workspaceSummary}
      </span>
      <span className="lens-chat-shell-status-end u-row u-gap-2">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="lens-chat-shell-token-button"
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
              <ArrowUp className="lens-chat-shell-token-up" strokeWidth={2.2} />
              <span className="lens-chat-shell-token-divider">/</span>
              <span>{formatOptionalTokens(sessionOutputTokens)}</span>
              <ArrowDown className="lens-chat-shell-token-down" strokeWidth={2.2} />
            </>
          ) : (
            <>tokens {currentTokens != null ? formatTokens(currentTokens) : "—"}</>
          )}
        </Button>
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
