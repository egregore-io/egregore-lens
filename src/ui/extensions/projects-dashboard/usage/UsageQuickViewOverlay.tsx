import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { DialogFrame } from "@/ui/design/patterns";
import { Button } from "@/ui/design/primitives";
import { useUsage, type UsageAccount } from "@/ports/usage/UsagePort";
import {
  getOverlay,
  registerOverlay,
  useNavigationOptional,
  type OverlayRenderProps,
} from "@/ui/extensions/host";
import {
  allowanceBarWindows,
  cliManagerView,
  currentPercent,
  isWindowElapsed,
  primaryStripWindow,
  profiles,
  readingStatus,
  resetTime,
  sortedWindows,
  tone,
  useUsageClock,
  windowAmount,
} from "./usagePresentation";
import { UsageProviderMark } from "./UsageProviderMark";
import "./usage.css";

function quickAccountLabel(
  account: UsageAccount,
  allAccounts: readonly UsageAccount[],
): string {
  const base =
    account.provider === "agy" ? "Antigravity" : profiles[account.provider].name;
  const multiple = allAccounts.some(
    (other) => other.provider === account.provider && other.slot !== account.slot,
  );
  return multiple ? `${base} · Account ${account.slot}` : base;
}

function shortWindowPrefix(weekly: boolean, key: string): string {
  if (key === "five_hour" || key === "session") return "5h";
  if (key === "seven_day" || key === "week" || weekly) return "7d";
  return "24h";
}

/** Compact Usage quick-view modal opened from the left-rail footer usage strip
 *  (v27 B-070). Shows one clean line per account (vendor mark, name, single bar,
 *  % left or Sign in, reset time); Thresholds, alerts, and multi-window splits
 *  stay one step away behind "Open CLI Manager". Traps keyboard focus while open
 *  and restores focus to the trigger on Escape/Close. */
export function UsageQuickViewModal({
  close,
}: OverlayRenderProps<"usage-quick-view">) {
  const usage = useUsage();
  const now = useUsageClock();
  const navigation = useNavigationOptional();
  const openManagerBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    openManagerBtnRef.current?.focus();
  }, []);

  const openCliManager = (section: "accounts" | "usage" = "usage") => {
    close({ restoreFocus: false });
    navigation?.to(cliManagerView(section));
  };

  const rows = usage.accounts.filter((a) => a.connected || a.enabled);

  return (
    <DialogFrame
      overlay={false}
      placement="center"
      ariaLabel="Usage"
      onClose={() => close()}
      returnFocusTo={null}
      panelClassName="lens-usage-modal"
      header={
        <header className="lens-usage-modal-head">
          <span className="lens-usage-modal-title">
            <h2>Usage</h2>
            <small>% left · 100% is full</small>
          </span>
          <div className="lens-usage-modal-actions">
            <Button
              ref={openManagerBtnRef}
              type="button"
              size="xs"
              variant="outline"
              onClick={() => openCliManager("usage")}
            >
              Open CLI Manager
            </Button>
            <button
              type="button"
              className="usage-icon"
              aria-label="Close usage"
              onClick={() => close()}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        </header>
      }
    >
      <div className="lens-usage-quick-list" role="list" aria-label="Account usage summary">
        {rows.length === 0 ? (
          <p className="lens-usage-quick-empty">
            {usage.loading ? "Checking usage…" : "No connected accounts yet."}
          </p>
        ) : (
          rows.map((account) => {
            const label = quickAccountLabel(account, usage.accounts);
            const signedOut =
              !account.connected ||
              account.auth_state === "expired" ||
              account.auth_state === "no_access";
            const { selected } = allowanceBarWindows(sortedWindows(account));
            const main = primaryStripWindow(selected, now);
            const pct = !signedOut && main ? currentPercent(main, now) : null;
            const rowTone = signedOut ? "off" : tone(pct, usage);
            const widthPct =
              pct === null ? 0 : Math.max(0, Math.min(100, Math.round(pct)));
            const statusText = readingStatus(account, usage.readFailed);

            const resetMeta = signedOut
              ? statusText
              : account.stale || usage.readFailed
                ? `${main ? shortWindowPrefix(main.weekly, main.key) + " · " : ""}${statusText}`
                : main
                  ? `${shortWindowPrefix(main.weekly, main.key)} · ${
                      isWindowElapsed(main, now)
                        ? "Awaiting"
                        : resetTime(main, now)
                    }`
                  : statusText;

            const valueText = main ? windowAmount(main, now, true) : "—";

            return (
              <div
                key={`${account.provider}:${account.slot}`}
                className="lens-usage-quick-row"
                role="listitem"
                data-provider={account.provider}
                data-tone={rowTone}
              >
                <span className="lens-usage-quick-vendor">
                  <UsageProviderMark provider={account.provider} size={14} />
                  <span className="lens-usage-quick-name">{label}</span>
                </span>
                <span className="lens-usage-quick-track" aria-hidden="true">
                  {!signedOut && pct !== null ? (
                    <span
                      className="lens-usage-quick-fill"
                      style={{ width: `${widthPct}%` }}
                    />
                  ) : null}
                </span>
                {signedOut ? (
                  <button
                    type="button"
                    className="lens-usage-quick-signin"
                    onClick={() => openCliManager("accounts")}
                  >
                    Sign in
                  </button>
                ) : (
                  <span className="lens-usage-quick-val">{valueText}</span>
                )}
                <span className="lens-usage-quick-reset">{resetMeta}</span>
              </div>
            );
          })
        )}
      </div>
    </DialogFrame>
  );
}

/** Register the centered Usage quick-view modal with OverlayHost (idempotent). */
export function registerUsageQuickViewOverlay(): void {
  if (getOverlay("usage-quick-view") !== null) return;
  registerOverlay(
    "usage-quick-view",
    UsageQuickViewModal,
    { escape: true, backdrop: true },
    { bandClassName: "lens-dialog-frame-overlay", bandPlacement: "center" },
  );
}
