import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Bell, ChevronDown, ChevronUp, Clock3, Gauge, Maximize2 } from "lucide-react";
import { useUsage, type UsageAccount } from "@/ports/usage/UsagePort";
import { useNavigation } from "@/ui/extensions/host";
import { Tooltip, TooltipProvider } from "@/ui/design/primitives";
import { currentPercent, groupStripAccounts, isWindowElapsed, primaryStripWindow, profiles, profileName, proxyView, readingStatus, resetTime, sortedWindows, stripAccountLabel, tone, useUsageClock, weeklyWarning, windowAmount, type UsageData } from "./usagePresentation";
import { UsageDetails } from "./UsageDetails";
import { allowanceBarWindows, allowanceChipLabel, UsageAllowanceBars } from "./UsageAllowanceBars";
import "./usage.css";

type StripOpener = { kind: "header" } | { kind: "account"; key: string };

function StripRow({ account, usage, now, nested = false, onOpen, onRowRef }: {
  account: UsageAccount; usage: UsageData; now: number; nested?: boolean;
  onOpen: (key: string) => void;
  onRowRef: (key: string, el: HTMLButtonElement | null) => void;
}) {
  const { mark } = profiles[account.provider];
  const accountKey = account.provider + ":" + account.slot;
  const buttonRef = useCallback((el: HTMLButtonElement | null) => onRowRef(accountKey, el), [accountKey, onRowRef]);
  const fullName = profileName(account, usage);
  const label = stripAccountLabel(account, usage, nested);
  const windows = sortedWindows(account);
  const { selected } = allowanceBarWindows(windows);
  const main = primaryStripWindow(selected, now);
  const mainElapsed = main ? isWindowElapsed(main, now) : false;
  const livePercent = !account.stale && !usage.readFailed && main ? currentPercent(main, now) : null;
  const warning = weeklyWarning(account, usage, now);
  const status = readingStatus(account, usage.readFailed);
  return (
    <li>
      <Tooltip side="top" label={
        <span className="usage-row-tip">
          <strong>{fullName} · {status}</strong>
          {account.auth_state === "ok" && account.windows.map(w => (
            <span key={w.key}>
              {isWindowElapsed(w, now)
                ? `${w.label} · ${windowAmount(w, now)}`
                : `${w.label} · ${windowAmount(w, now)} · ${resetTime(w, now)}`}
            </span>
          ))}
        </span>
      }>
        <button ref={buttonRef} type="button" className="usage-strip-row" data-nested={nested || undefined} onClick={() => onOpen(accountKey)}
          aria-label={fullName + " usage, " + (main ? main.label + " " + windowAmount(main, now) + ", " : "") + status}
          data-tone={tone(livePercent, usage)}>
          {nested ? <span className="usage-strip-indent" aria-hidden="true" /> : <span className="usage-mark" aria-hidden="true">{mark}</span>}
          <span className="usage-strip-name">{label}</span>
          {main ? <>
            <span className="usage-strip-label" title={selected.map(w => w.label).join(" · ")}>{selected.map(allowanceChipLabel).join("·")}</span>
            <UsageAllowanceBars windows={windows} now={now} trackOnly />
            <strong className="usage-strip-value">{windowAmount(main, now, true)}</strong>
            <span className="usage-countdown" title={resetTime(main, now)}>
              {account.stale || usage.readFailed ? status : main.resets_at === null || mainElapsed ? "—" : <><Clock3 />{resetTime(main, now)}</>}
            </span>
            <span className="usage-others" aria-hidden="true" />
            <span className="usage-bell">{warning && <Bell aria-label="Weekly allowance below threshold" />}</span>
          </> : <span className="usage-strip-state">{account.auth_state === "ok" && !account.stale && !usage.readFailed ? "Awaiting a quota reading" : status}</span>}
        </button>
      </Tooltip>
    </li>
  );
}

export function UsageStrip({ paneRef }: {paneRef?: RefObject<HTMLDivElement | null>} = {}) {
  const usage = useUsage();
  const now = useUsageClock();
  const navigation = useNavigation();
  const [opener, setOpener] = useState<StripOpener | null>(null);
  const groups = groupStripAccounts(usage.accounts, now);
  const headerButtonRef = useRef<HTMLButtonElement>(null);
  const rowButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const closeButton = useRef<HTMLButtonElement>(null);
  const registerRowButton = useCallback((key: string, el: HTMLButtonElement | null) => {
    if (el) rowButtonRefs.current.set(key, el);
    else if (!rowButtonRefs.current.get(key)?.isConnected) rowButtonRefs.current.delete(key);
  }, []);
  const openAccount = useCallback((key: string) => setOpener({ kind: "account", key }), []);
  useEffect(() => {
    if (!opener) return;
    const content = paneRef?.current?.querySelector<HTMLElement>(".lens-projects-dashboard-inner");
    content?.setAttribute("inert", "");
    closeButton.current?.focus({preventScroll: true});
    return () => { content?.removeAttribute("inert"); };
  }, [opener, paneRef]);
  function close() {
    paneRef?.current?.querySelector(".lens-projects-dashboard-inner")?.removeAttribute("inert");
    const rowTarget = opener?.kind === "account" ? rowButtonRefs.current.get(opener.key) : undefined;
    const target = (rowTarget?.isConnected ? rowTarget : undefined) ?? headerButtonRef.current;
    setOpener(null);
    target?.focus({preventScroll: true});
  }
  const sheet = opener && <div className="usage-sheet-overlay"
    onMouseDown={e => { if (e.target === e.currentTarget) close(); }}>
    <section role="dialog" aria-modal="true" aria-label="Usage" className="usage-sheet"
      onKeyDown={e => {
        if (e.key === "Escape") {
          if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return;
          e.preventDefault();
          e.stopPropagation();
          close();
        }
      }}>
      <header className="usage-sheet-header">
        <Gauge /><h2>Usage</h2><small>% of allowance left · 100% is full</small>
        <button type="button" className="usage-icon usage-trailing" title="Open in CLI Manager" aria-label="Open in CLI Manager"
          onClick={() => { close(); navigation.to(proxyView("usage")); }}><Maximize2 /></button>
        <button ref={closeButton} type="button" className="usage-icon" aria-label="Close usage" onClick={close}><ChevronDown /></button>
      </header>
      <div className="usage-sheet-scroll"><div className="usage-sheet-inner"><UsageDetails usage={usage} now={now} /></div></div>
    </section>
  </div>;
  return (
    <section aria-label="Usage" className="usage-strip">
      <button ref={headerButtonRef} type="button" className="usage-strip-header" aria-label="Open usage quick view" aria-expanded={!!opener}
        onClick={() => setOpener({ kind: "header" })}>
        <Gauge />Usage<small>% left · 100% is full</small><ChevronUp className="usage-trailing" />
      </button>
      <TooltipProvider>
        <ul className="usage-strip-list">
          {groups.map(group => {
            const vendor = profiles[group.provider];
            if (group.accounts.length === 1) {
              const account = group.accounts[0];
              return <StripRow key={account.provider + ":" + account.slot} account={account} usage={usage} now={now} onOpen={openAccount} onRowRef={registerRowButton} />;
            }
            return (
              <li key={group.provider} className="usage-strip-group">
                <div className="usage-strip-vendor">
                  <span className="usage-mark" aria-hidden="true">{vendor.mark}</span>
                  <span className="usage-strip-vendor-name">{vendor.name}</span>
                </div>
                <ul className="usage-strip-sublist" aria-label={vendor.name}>
                  {group.accounts.map(account => (
                    <StripRow key={account.provider + ":" + account.slot} account={account} usage={usage} now={now} nested onOpen={openAccount} onRowRef={registerRowButton} />
                  ))}
                </ul>
              </li>
            );
          })}
        </ul>
      </TooltipProvider>
      {!groups.length && <p className="usage-muted">{usage.error || (usage.loading ? "Checking usage…" : "No profiles included")}</p>}
      {!!groups.length && usage.error && <p role="alert" className="usage-muted">{usage.error}</p>}
      {sheet && (paneRef?.current ? createPortal(sheet, paneRef.current) : sheet)}
    </section>
  );
}
