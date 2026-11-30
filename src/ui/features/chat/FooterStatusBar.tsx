import { ArrowDown, ArrowUp, Bot, Eye } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import type { FooterStatusContract } from "@/ui/workbench/contracts";
import { ChatStatusPill } from "./ChatStatusPill";

export type FooterStatusBarProps = {
  contract: FooterStatusContract;
  onPagerAction?(action: NonNullable<FooterStatusContract["pager"]>["action"]): void;
  onTokenModeToggle?(): void;
};

export function FooterStatusBar({
  contract,
  onPagerAction,
  onTokenModeToggle,
}: FooterStatusBarProps) {
  const { lifecycle, overseer, pager, tokenMeter, workspaceSummary } = contract;

  return (
    <div className="lens-bottom-status-bar lens-chat-shell-status-bar">
      <span className="lens-chat-shell-status-start u-row u-gap-2 u-min-w-0" title={lifecycle.title}>
        <ChatStatusPill
          status={lifecycle.label}
          tone={lifecycle.tone}
          inFlight={lifecycle.indicator === "spinner"}
          stalled={false}
        />
        {overseer ? (
          <span
            className="lens-chat-shell-overseer-badge u-center"
            data-state={overseer.state}
            aria-label={overseer.label}
            title={overseer.title}
          >
            <Eye className="lens-chat-shell-icon-sm" />
          </span>
        ) : null}
        {pager ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="lens-chat-shell-token-button lens-chat-shell-aux-chip"
            data-state={pager.state}
            onClick={() => onPagerAction?.(pager.action)}
            title={pager.title}
          >
            <Bot className="lens-chat-shell-icon-sm" />
            {pager.label}
            {pager.count != null && pager.count > 0 ? (
              <span className="lens-chat-shell-aux-count">{pager.count}</span>
            ) : null}
          </Button>
        ) : null}
      </span>
      <span
        className="lens-chat-shell-status-summary"
        title={workspaceSummary.title}
      >
        {workspaceSummary.text}
      </span>
      <span className="lens-chat-shell-status-end u-row u-gap-2">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="lens-chat-shell-token-button"
          onClick={onTokenModeToggle}
          title={tokenMeter.title}
        >
          {tokenMeter.mode === "total" ? (
            <>
              <span>tokens</span>
              <span>{formatOptionalTokens(tokenMeter.inputTokens)}</span>
              <ArrowUp className="lens-chat-shell-token-up" strokeWidth={2.2} />
              <span className="lens-chat-shell-token-divider">/</span>
              <span>{formatOptionalTokens(tokenMeter.outputTokens)}</span>
              <ArrowDown className="lens-chat-shell-token-down" strokeWidth={2.2} />
            </>
          ) : (
            <>{tokenMeter.label}</>
          )}
        </Button>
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

function formatOptionalTokens(n: number | null): string {
  return n == null ? "—" : formatTokens(n);
}
