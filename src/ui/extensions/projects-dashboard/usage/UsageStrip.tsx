import { useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Bell, ChevronDown, ChevronUp, Clock3, Gauge, Maximize2 } from "lucide-react";
import { useUsage, type UsageAccount } from "@/ports/usage/UsagePort";
import { useNavigation } from "@/ui/extensions/host";
import { Meter, Tooltip, TooltipProvider } from "@/ui/design/primitives";
import { amount, compactLabel, profiles, profileName, proxyView, readingStatus, resetTime, sortedWindows, tone, useUsageClock, weeklyWarning, type UsageData } from "./usagePresentation";
import { UsageDetails } from "./UsageDetails";
import "./usage.css";

function StripRow({ account, usage, now, onOpen }: {
  account: UsageAccount; usage: UsageData; now: number; onOpen: (el: HTMLElement) => void;
}) {
  const { mark } = profiles[account.provider];
  const name = profileName(account, usage);
  const [main, ...others] = sortedWindows(account);
  const warning = weeklyWarning(account, usage, now);
  const status = readingStatus(account);
  return (
    <li>
      <Tooltip side="top" label={
        <span className="usage-row-tip">
          <strong>{name} · {status}</strong>
          {account.auth_state === "ok" && account.windows.map(w => (
            <span key={w.key}>{w.label} · {amount(w)} · {resetTime(w, now)}</span>
          ))}
        </span>
      }>
        <button type="button" className="usage-strip-row" onClick={e => onOpen(e.currentTarget)}
          aria-label={name + " usage, " + (main ? main.label + " " + amount(main) + ", " : "") + status}
          data-tone={tone(main?.percent_left ?? null, usage)}>
          <span className="usage-mark" aria-hidden="true">{mark}</span>
          <span className="usage-strip-name">{name}</span>
          {main ? <>
            <span className="usage-strip-label" title={main.label}>{compactLabel(main)}</span>
            {main.percent_left === null ? <span /> :
              <Meter label={main.label + " left"} className="usage-meter" value={main.percent_left} max={100} warnAt={2} />}
            <strong className="usage-strip-value">{amount(main)}</strong>
            <span className="usage-countdown" title={resetTime(main, now)}>
              {account.stale ? status : main.resets_at === null ? "—" : main.resets_at <= now ? "Awaiting" : <><Clock3 />{resetTime(main, now)}</>}
            </span>
            <span className="usage-others">
              {others.slice(0, 2).map(w => <span className="usage-other" key={w.key} data-tone={tone(w.percent_left, usage)} title={w.label}>
                <span>{compactLabel(w)}</span>
                {w.percent_left === null ? <span /> :
                  <Meter label={w.label + " left"} className="usage-meter" value={w.percent_left} max={100} warnAt={2} />}
                <b>{amount(w)}</b>
              </span>)}
            </span>
            <span className="usage-bell">{warning && <Bell aria-label="Weekly allowance below threshold" />}</span>
          </> : <span className="usage-strip-state">{account.auth_state === "ok" && !account.stale ? "Awaiting a quota reading" : status}</span>}
        </button>
      </Tooltip>
    </li>
  );
}

export function UsageStrip({ paneRef }: {paneRef?: RefObject<HTMLDivElement | null>} = {}) {
  const usage = useUsage();
  const now = useUsageClock();
  const navigation = useNavigation();
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const accounts = usage.accounts.filter(a => a.enabled).sort((a, b) =>
    (sortedWindows(a)[0]?.percent_left ?? Infinity) - (sortedWindows(b)[0]?.percent_left ?? Infinity));
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!opener) return;
    const content = paneRef?.current?.querySelector<HTMLElement>(".lens-projects-dashboard-inner");
    content?.setAttribute("inert", "");
    closeButton.current?.focus({preventScroll: true});
    return () => { content?.removeAttribute("inert"); };
  }, [opener, paneRef]);
  function close() {
    paneRef?.current?.querySelector(".lens-projects-dashboard-inner")?.removeAttribute("inert");
    setOpener(null);
    opener?.focus({preventScroll: true});
  }
  const sheet = opener && <div className="usage-sheet-overlay"
    onMouseDown={e => { if (e.target === e.currentTarget) close(); }}>
    <section role="dialog" aria-label="Usage" className="usage-sheet"
      onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); close(); } }}>
      <header className="usage-sheet-header">
        <Gauge /><h2>Usage</h2><small>% of allowance left · 100% is full</small>
        <button type="button" className="usage-icon usage-trailing" title="Open in CLI Proxy" aria-label="Open in CLI Proxy"
          onClick={() => { close(); navigation.to(proxyView("usage")); }}><Maximize2 /></button>
        <button ref={closeButton} type="button" className="usage-icon" aria-label="Close usage" onClick={close}><ChevronDown /></button>
      </header>
      <div className="usage-sheet-scroll"><div className="usage-sheet-inner"><UsageDetails usage={usage} now={now} /></div></div>
    </section>
  </div>;
  return (
    <section aria-label="Usage" className="usage-strip">
      <button type="button" className="usage-strip-header" aria-label="Open usage quick view" aria-expanded={!!opener}
        onClick={e => setOpener(e.currentTarget)}>
        <Gauge />Usage<small>% left · 100% is full</small><ChevronUp className="usage-trailing" />
      </button>
      <TooltipProvider>
        <ul>{accounts.map(a => <StripRow key={a.provider + ":" + a.slot} account={a} usage={usage} now={now} onOpen={setOpener} />)}</ul>
      </TooltipProvider>
      {!accounts.length && <p className="usage-muted">{usage.error || (usage.loading ? "Checking usage…" : "No profiles included")}</p>}
      {!!accounts.length && usage.error && <p role="alert" className="usage-muted">{usage.error}</p>}
      {sheet && (paneRef?.current ? createPortal(sheet, paneRef.current) : sheet)}
    </section>
  );
}
