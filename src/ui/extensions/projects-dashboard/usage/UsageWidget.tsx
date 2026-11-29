import { useId } from "react";
import { useUsage } from "@/ports/usage/UsagePort";
import { useNavigation } from "@/ui/extensions/host";
import { duration, profiles, profileName, proxyView, readingStatus, sortedWindows, useUsageClock } from "./usagePresentation";
import { UsageAllowanceBars } from "./UsageAllowanceBars";
import "./UsageWidget.css";

/** Machine-wide quota view, subscribed to the same store as CLI Proxy and the monitor host. */
export function UsageWidget() {
  const usage = useUsage();
  const now = useUsageClock();
  const navigation = useNavigation();
  const titleId = useId();
  return <section className="usage-widget" aria-labelledby={titleId}>
    <header>
      <div><h2 id={titleId}>Harness usage</h2><p>Machine-wide · allowance left, not tokens spent</p></div>
      <button type="button" onClick={() => navigation.to(proxyView("usage"))}>Usage details</button>
    </header>
    {(usage.error || usage.readFailed) && <p role="alert" className="usage-widget-error">{usage.error || "Usage check unavailable."} Open Usage details to retry.</p>}
    <div className="usage-widget-rows">
      {Object.entries(profiles).map(([provider, profile]) => {
        const accounts = usage.accounts.filter(account => account.provider === provider);
        if (!accounts.length) return <div className="usage-widget-row" key={provider}>
          <h3>{profile.name}</h3><p>{usage.loading ? "Checking usage…" : "Usage unavailable"}</p>
        </div>;
        return accounts.map(account => {
          const windows = account.enabled ? sortedWindows(account) : [];
          const status = !account.enabled ? "Not monitored" : readingStatus(account, usage.readFailed);
          return <div className="usage-widget-row" key={`${provider}:${account.slot}`}>
            <div className="usage-widget-name"><h3>{profileName(account, usage)}</h3>
              <small>{status}{account.enabled && account.observed_at !== null
                ? ` · Checked ${duration(now - account.observed_at)} ago` : ""}</small>
            </div>
            {windows.length ? <UsageAllowanceBars windows={windows} now={now} label={profileName(account, usage)} />
              : <p>{!account.enabled ? "Include this account in Usage details" : usage.loading ? "Checking usage…"
              : account.auth_state === "ok" && !account.stale && !usage.readFailed ? "Awaiting a quota reading" : status}</p>}
          </div>;
        });
      })}
    </div>
  </section>;
}
