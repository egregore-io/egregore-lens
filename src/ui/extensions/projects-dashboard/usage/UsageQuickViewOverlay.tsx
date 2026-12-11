import { useEffect, useId, useRef, useState } from "react";
import { Gauge, X } from "lucide-react";
import { DialogFrame } from "@/ui/design/patterns";
import { Button } from "@/ui/design/primitives";
import { useUsage, type UsageAccount, type UsageProvider, type UsageWindow } from "@/ports/usage/UsagePort";
import {
  getOverlay,
  registerOverlay,
  useNavigationOptional,
  type OverlayRenderProps,
} from "@/ui/extensions/host";
import {
  accountDisplayLabel,
  authLabels,
  cliManagerView,
  profiles,
  resetTime,
  tone,
  useUsageClock,
  type UsageData,
} from "./usagePresentation";
import { UsageProviderMark } from "./UsageProviderMark";
import { UsageStripEditor } from "./UsageStripEditor";
import { AllowanceSwatch, projectedAllowanceLayers, UsageAllowanceTrack } from "./UsageAllowanceBars";
import {
  projectUsageStripWindows,
  usageStripWindowFreshness,
  type UsageStripWindow,
} from "./usageStripWindows";
import "./usage.css";
import "./UsageQuickViewOverlay.css";

type AccountState = "signed-in" | "connected" | "expired" | "no-access" | "sign-in" | "unverified";

function accountState(account: UsageAccount, readFailed: boolean): AccountState {
  // Native providers can confirm sign-in without a Lens-managed credential.
  // Conversely an explicit rejection wins even if such a credential exists.
  if (account.auth_state === "expired") return "expired";
  if (account.auth_state === "no_access") return "no-access";
  if (account.auth_state === "ok") return "signed-in";
  if (account.connected) return "connected";
  if (account.stale || readFailed) return "unverified";
  return "sign-in";
}

const providerOrder = Object.keys(profiles) as UsageProvider[];

function accountGroups(accounts: readonly UsageAccount[]) {
  return providerOrder.flatMap((provider) => {
    const rows = accounts
      .filter(account => account.provider === provider &&
        (account.connected || account.enabled || account.auth_state !== "not_seen"))
      .sort((left, right) => left.slot - right.slot);
    return rows.length ? [{ provider, rows }] : [];
  });
}

type QuickViewWindow = {
  label: string;
  status: UsageStripWindow["status"];
  window: UsageWindow | undefined;
  percent: number | null;
  count: number | null;
  kind?: UsageStripWindow["kind"];
};

function additionalWindows(
  account: UsageAccount, bars: readonly UsageStripWindow[], now: number, readFailed: boolean,
) {
  if (account.auth_state !== "ok" || !account.enabled) return [];
  const primary = new Set(bars.map(reading => reading.window));
  return account.windows.flatMap((window, index) => {
    // The rail represents percentages for two specific durations. Preserve
    // other limits and counts in the dialogue, under their actual labels.
    const { percent_left, remaining_amount } = window;
    const percent = !primary.has(window) && percent_left !== null &&
      Number.isFinite(percent_left) && percent_left >= 0 && percent_left <= 100
      ? percent_left : null;
    const count = remaining_amount !== null && Number.isFinite(remaining_amount) && remaining_amount >= 0
      ? remaining_amount : null;
    if (percent === null && count === null) return [];
    const status = usageStripWindowFreshness(window, account, now, readFailed);
    const showValue = status === "current" || status === "last-known";
    return [{
      key: `${window.key}:${index}`,
      label: window.label,
      status,
      window,
      percent: showValue ? percent : null,
      count: showValue ? count : null,
    }];
  });
}

function QuickViewLimit({ reading, usage, now }: { reading: QuickViewWindow; usage: UsageData; now: number }) {
  const current = reading.status === "current";
  const readingTone = tone(current ? reading.percent : null, usage);
  const freshness = reading.status === "last-known"
    ? "Last known"
    : reading.status === "awaiting"
      ? "Awaiting update"
      : reading.status === "unreported" ? "Not reported" : null;
  return (
    <div
      className="lens-usage-quick-reading"
      data-window={reading.kind}
      data-reading={reading.status}
      data-tone={readingTone}
    >
      <dt className="lens-usage-quick-window">
        {reading.kind && <AllowanceSwatch series={reading.kind} />}
        {reading.label}
      </dt>
      <dd className="lens-usage-quick-reading-details">
        <span className="lens-usage-quick-reading-line">
          {reading.percent !== null && (
            <strong className="lens-usage-quick-amount">{Math.round(reading.percent)}% left</strong>
          )}
          {reading.count !== null && (
            <strong className="lens-usage-quick-amount">{reading.count.toLocaleString()} left</strong>
          )}
          {readingTone !== "neutral" && (
            <span className="lens-usage-quick-warning">
              {readingTone === "alert" ? "Very low" : "Low"}
            </span>
          )}
          {freshness && !reading.kind && <span className="lens-usage-quick-freshness">{freshness}</span>}
        </span>
        {freshness && reading.kind && <span className="lens-usage-quick-freshness">{freshness}</span>}
        {current && reading.window?.resets_at != null && (
          <span className="lens-usage-quick-freshness">
            Resets in {resetTime(reading.window, now)}
          </span>
        )}
      </dd>
    </div>
  );
}

function QuickViewReading({ account, usage, now }: { account: UsageAccount; usage: UsageData; now: number }) {
  const windows = projectUsageStripWindows(account, now, usage.readFailed).filter(reading => reading.window);
  const extra = additionalWindows(account, windows, now, usage.readFailed);
  const unavailable = (account.stale || usage.readFailed) &&
    windows.every(reading => reading.status === "unreported") &&
    extra.every(reading => reading.status === "unreported");

  return (
    <div className="lens-usage-quick-allowances">
      {!account.enabled ? (
        <span className="lens-usage-quick-freshness">Monitoring off</span>
      ) : unavailable && (
        <span className="lens-usage-quick-freshness">Usage unavailable</span>
      )}
      {windows.length > 0 && <>
        <UsageAllowanceTrack layers={projectedAllowanceLayers(windows)} />
        <dl className="lens-usage-quick-windows lens-usage-quick-legend" aria-label="Allowance windows">
          {windows.map(reading => (
            <QuickViewLimit
              key={reading.kind}
              reading={{ ...reading, percent: reading.percent ?? reading.lastKnownPercent, count: null }}
              usage={usage}
              now={now}
            />
          ))}
        </dl>
      </>}
      {account.enabled && !unavailable && !windows.length && !extra.length && (
        <span className="lens-usage-quick-freshness">Awaiting a usage reading</span>
      )}
      {extra.length > 0 && (
        <dl className="lens-usage-quick-windows lens-usage-quick-other-windows" aria-label="Other reported limits">
          {extra.map(reading => (
            <QuickViewLimit key={reading.key} reading={reading} usage={usage} now={now} />
          ))}
        </dl>
      )}
    </div>
  );
}

/** Account states and allowance readings in the left-rail quick view (v27 B-070). */
export function UsageQuickViewModal({
  close,
}: OverlayRenderProps<"usage-quick-view">) {
  const usage = useUsage();
  const now = useUsageClock();
  const navigation = useNavigationOptional();
  const editStripButtonRef = useRef<HTMLButtonElement | null>(null);
  const groupIdPrefix = useId();
  const stripEditorId = useId();
  const [editingStrip, setEditingStrip] = useState(false);

  useEffect(() => {
    editStripButtonRef.current?.focus();
  }, []);

  const openCliManager = (section: "accounts" | "usage" = "usage") => {
    close({ restoreFocus: false });
    navigation?.to(cliManagerView(section));
  };

  const groups = accountGroups(usage.accounts);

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
            <Gauge size={15} aria-hidden="true" />
            <h2>Usage</h2>
            <small>% left · 100% is full</small>
          </span>
          <div className="lens-usage-modal-actions">
            <Button
              ref={editStripButtonRef}
              type="button"
              size="xs"
              variant="outline"
              aria-expanded={editingStrip}
              aria-controls={stripEditorId}
              onClick={() => setEditingStrip(value => !value)}
            >
              Edit strip
            </Button>
            <Button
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
      <div className="lens-usage-quick-list">
        <div id={stripEditorId} hidden={!editingStrip}>
          {editingStrip && <UsageStripEditor />}
        </div>
        {groups.length === 0 && (
          <p className="lens-usage-quick-empty">
            {usage.loading ? "Checking usage…" : usage.readFailed || usage.error ? "Usage unavailable" : "No connected accounts yet."}
          </p>
        )}
        {groups.map(({ provider, rows }) => {
          const providerName = provider === "agy" ? "Antigravity" : profiles[provider].name;
          const groupId = `${groupIdPrefix}-${provider}`;
          return (
            <section className="lens-usage-quick-section" key={provider} aria-labelledby={groupId}>
              <h3 id={groupId}>
                <UsageProviderMark provider={provider} size={14} monochrome />
                {providerName}
                <span className="lens-usage-quick-count" aria-hidden="true">{rows.length}</span>
              </h3>
              <ul className="lens-usage-quick-accounts" aria-label={`${providerName} accounts`}>
                {rows.map(account => {
                  const state = accountState(account, usage.readFailed);
                  const signIn = state === "expired" || state === "sign-in";
                  return (
                    <li className="lens-usage-quick-account" key={account.slot} data-account-state={state}>
                      <div className="lens-usage-quick-identity">
                        <strong>{accountDisplayLabel(account)}</strong>
                        {state === "signed-in" && <span>{authLabels.ok}</span>}
                        {state === "connected" && <span>Connected</span>}
                        {state === "expired" && <span>{authLabels.expired}</span>}
                        {state === "no-access" && <span>{authLabels.no_access}</span>}
                      </div>
                      {signIn ? (
                        <button
                          type="button"
                          className="lens-usage-quick-signin"
                          aria-label={`Sign in to ${providerName} account ${account.slot}`}
                          onClick={() => openCliManager("accounts")}
                        >
                          Sign in
                        </button>
                      ) : state === "no-access" ? null : (
                        <QuickViewReading account={account} usage={usage} now={now} />
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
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
