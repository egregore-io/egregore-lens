import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Bell, BellOff, Clock3, Eye, RefreshCw, SlidersHorizontal } from "lucide-react";
import type { ResetOutcome, UsageAccount, UsageProvider, UsageWindow } from "@/ports/usage/UsagePort";
import { useAccountLogin } from "./AccountLogin";
import { Button, Meter } from "@/ui/design/primitives";
import { amount, duration, localLabel, profileName, profiles, readingStatus, resetTime, tone, weeklyWarning, type UsageData } from "./usagePresentation";

export function AccountSwitch({ account, usage }: { account: UsageAccount; usage: UsageData }) {
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const name = profileName(account, usage);
  return <span className="usage-switch-wrap">
    <button type="button" role="switch" aria-checked={account.enabled}
      aria-label={`Include ${name} in usage and alerts`} title="Include in Projects usage and agent alerts"
      disabled={saving} className="usage-switch" onClick={async () => {
        setSaving(true);
        setFailed(false);
        try { await usage.setEnabled(account.provider, !account.enabled, account.slot); }
        catch { setFailed(true); }
        finally { setSaving(false); }
      }} />
    {failed && <small role="alert">Could not save</small>}
  </span>;
}

function Thresholds({ usage }: { usage: UsageData }) {
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [draft, setDraft] = useState({ warn: String(usage.warn), alert: String(usage.alert) });
  useEffect(() => { setDraft({ warn: String(usage.warn), alert: String(usage.alert) }); }, [usage.warn, usage.alert]);
  async function save() {
    const warn = Number(draft.warn), alert = Number(draft.alert);
    if (!Number.isInteger(warn) || !Number.isInteger(alert) || alert < 1 || alert >= warn || warn > 99) {
      setError("Use 1–99%. Alert must be lower than warn.");
      return;
    }
    setError("");
    if (warn === usage.warn && alert === usage.alert) return;
    setPending(true);
    try { await usage.setThresholds(warn, alert); }
    catch { setError("Could not save thresholds."); }
    finally { setPending(false); }
  }
  return <section className="usage-box">
    <h3><SlidersHorizontal />Thresholds</h3>
    <div className="usage-zones" style={{ "--usage-warn": usage.warn + "%", "--usage-alert": usage.alert + "%" } as CSSProperties} />
    <div className="usage-flex">{(["warn", "alert"] as const).map(k =>
      <label key={k} className="usage-threshold" data-tone={k}>
        <i />{k === "warn" ? "Warn" : "Alert"}
        <input type="number" min={k === "warn" ? 2 : 1} max={k === "warn" ? 99 : 98} step={1}
          disabled={pending} value={draft[k]} aria-label={k === "warn" ? "Warn below percent left" : "Alert below percent left"}
          onChange={e => setDraft({ ...draft, [k]: e.target.value })}
          onBlur={() => void save()} onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }} />
        <span>% left</span>
      </label>)}</div>
    {error && <p role="alert">{error}</p>}
  </section>;
}

function AgentAlerts({ usage, now }: { usage: UsageData; now: number }) {
  const alerts = usage.accounts.flatMap(a => {
    const w = weeklyWarning(a, usage, now);
    if (!w) return [];
    const hours = w.resets_at === null ? null : Math.round((w.resets_at - now) / 3600);
    const reset = hours === null ? "reset time unavailable" : hours + (hours === 1 ? " hour" : " hours") + " to reset";
    const profile = profiles[a.provider];
    return [<li key={a.provider + ":" + a.slot} data-tone={tone(w.percent_left, usage)}>
      <span className="usage-mark" aria-hidden="true">{profile.mark}</span>
      <span>{profile.name}{a.slot > 1 ? " profile " + a.slot : ""}: {amount(w)} weekly left, {reset}</span>
    </li>];
  });
  return <section className="usage-box">
    <h3><Bell />Agent alerts</h3>
    {alerts.length ? <><p>Weekly allowance below threshold</p><ul className="usage-alerts">{alerts}</ul></>
      : <p className="usage-flex"><BellOff />No current weekly alerts</p>}
  </section>;
}

function QuotaWindow({ w, now, usage }: { w: UsageWindow; now: number; usage: UsageData }) {
  return <div className="usage-window" data-tone={tone(w.percent_left, usage)}>
    <div className="usage-window-head"><span title={w.label}>{w.label}</span><b>{amount(w)}{w.percent_left !== null && <small> left</small>}</b></div>
    {w.percent_left !== null && <Meter className="usage-meter" label={w.label + " left"} value={w.percent_left} max={100} warnAt={2} />}
    <p>{w.resets_at !== null && w.resets_at > now ? <time dateTime={new Date(w.resets_at * 1000).toISOString()}
      title={new Date(w.resets_at * 1000).toLocaleString()}>In {duration(w.resets_at - now)} · {new Date(w.resets_at * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</time>
      : resetTime(w, now)}</p>
  </div>;
}

const resetMessages: Record<ResetOutcome, string> = {
  reset: "Reset applied. Awaiting the next usage reading.",
  already_redeemed: "This reset was already applied.",
  uncertain: "Reset unconfirmed. Retry the same request to check its result.",
  refused: "Reset unavailable. Check the account and its latest credits.",
};

function ResetCredits({ account, usage, now }: { account: UsageAccount; usage: UsageData; now: number }) {
  const credits = account.reset_credits;
  const fingerprint = resetState(account);
  const [confirm, setConfirm] = useState<string | null>(null);
  useEffect(() => { setConfirm(null); }, [fingerprint]);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<ResetOutcome | null>(null);
  const lastRequest = useRef("");
  const requestId = useRef<string | null>(null);
  const sending = useRef(false);
  const expired = credits?.expires_at.filter(t => t <= now).length ?? 0;
  const eligible = !!(account.connected && account.account_version && account.enabled && !account.stale &&
    account.auth_state === "ok" && credits && credits.available_count > expired &&
    (credits.applicable_count ?? credits.available_count) > 0);
  async function redeem() {
    if (!eligible || !account.account_version || confirm !== fingerprint || sending.current) return;
    sending.current = true; setConfirm(null); setBusy(true);
    lastRequest.current = fingerprint;
    try {
      requestId.current ??= crypto.randomUUID();
      const result = await usage.redeemReset(account.slot, account.account_version, requestId.current);
      setOutcome(result);
    } catch { setOutcome("uncertain"); }
    finally { sending.current = false; setBusy(false); }
  }
  if (!credits && !outcome) return null;
  return <div className="usage-credit" role="group" aria-label="Codex reset credits">
    <div>Manual resets</div>{credits && <><p><b>{credits.available_count}</b> available</p>
      {credits.expires_at.map((t, i) => <small key={i}>
        Reset {i + 1} · {t <= now ? "expiry reached" : "expires in " + duration(t - now)}
      </small>)}</>}
    {eligible && confirm === fingerprint && credits ? <>
      <p>Refill the weekly limit to 100% now? This spends 1 of {credits.available_count} banked resets.</p>
      <div className="usage-flex"><Button size="xs" variant="outline" onClick={() => void redeem()}>Reset now</Button>
        <Button size="xs" variant="ghost" onClick={() => setConfirm(null)}>Cancel</Button></div>
    </> : credits && <Button size="xs" variant="outline" disabled={!eligible || busy || (outcome !== null && outcome !== "uncertain" && lastRequest.current === fingerprint)}
      onClick={() => { if (outcome !== "uncertain") requestId.current = null; setConfirm(fingerprint); }}><RefreshCw />{busy ? "Resetting…" : outcome === "uncertain" ? "Retry reset" : "Reset"}</Button>}
    {outcome && <p role="status">{resetMessages[outcome]}</p>}
  </div>;
}

function resetState(a: UsageAccount) {
  return JSON.stringify([a.account_version, a.enabled, a.connected, a.stale, a.auth_state,
    a.observed_at, a.reset_credits?.available_count, a.reset_credits?.applicable_count, a.reset_credits?.expires_at]);
}

function History({ account, usage }: { account: UsageAccount; usage: UsageData }) {
  const rows = account.history;
  if (rows.length < 2) return null;
  const from = rows[0].at, span = rows[rows.length - 1].at - from;
  if (span <= 0) return null;
  const y = (p: number) => 21 - p / 5;
  const points = rows.map(p => (72 * (p.at - from) / span).toFixed(1) + "," + y(p.percent_left).toFixed(1)).join(" ");
  return <svg className="usage-history" viewBox="0 0 72 22" role="img" aria-label="Observed weekly allowance left">
    <title>Observed weekly allowance left</title>
    <line x2="72" y1={y(usage.warn)} y2={y(usage.warn)} stroke="var(--lens-warning)" />
    <line x2="72" y1={y(usage.alert)} y2={y(usage.alert)} stroke="var(--lens-danger)" />
    <polyline points={points} fill="none" stroke="currentColor" />
  </svg>;
}

export function Seen({ a, now }: { a: UsageAccount; now: number }) {
  if (a.stale && a.observed_at === null) return <span className="usage-seen" aria-hidden="true" />;
  return <span className="usage-seen" title={a.observed_at === null ? "No observation" : new Date(a.observed_at * 1000).toLocaleString()}>
    <Eye />{a.observed_at === null ? "Never seen" : duration(now - a.observed_at) + " ago"}
  </span>;
}

export function UsageDetails({ usage, now }: { usage: UsageData; now: number }) {
  const [refreshError, setRefreshError] = useState(false);
  return <div className="usage-details">
    <div className="usage-top"><Thresholds usage={usage} /><AgentAlerts usage={usage} now={now} /></div>
    {(usage.error || refreshError) && <p role="alert">{usage.error || "Could not refresh usage."}</p>}
    {usage.loading && !usage.accounts.length && <p role="status">Checking usage…</p>}
    {(Object.keys(profiles) as UsageProvider[]).map(provider =>
      <VendorDetails key={provider} provider={provider} usage={usage} now={now} onCheckError={setRefreshError} />)}
  </div>;
}

function VendorDetails({provider, usage, now, onCheckError}: {
  provider: UsageProvider; usage: UsageData; now: number; onCheckError: (failed: boolean) => void;
}) {
  const {name, mark, source} = profiles[provider];
  const login = useAccountLogin(provider, usage);
  const accounts = usage.accounts.filter(a => a.provider === provider);
  if (!accounts.length) return null;
  return <section key={provider} className="usage-group" aria-label={name}>
    <h3><span className="usage-mark">{mark}</span>{name}<small>{accounts.length}</small></h3>
    {login.editor}
    {accounts.map(a => <div key={a.slot} className="usage-account-detail" data-enabled={a.enabled}>
      <div className="usage-who"><strong>{localLabel(a, usage)}</strong><p>{a.plan && <b>{a.plan} · </b>}{source}</p></div>
      <div className="usage-windows">
        {a.auth_state === "ok" && a.windows.map(w => <QuotaWindow key={w.key} w={w} now={now} usage={usage} />)}
        {a.auth_state === "ok" && !a.windows.length && !a.stale && <p>Awaiting a quota reading</p>}
        {a.auth_state === "expired" && <div className="usage-flex"><Button size="xs" variant="outline"
          disabled={login.busy} onClick={e => void login.start(e.currentTarget, a)}>Log in again</Button></div>}
        {a.provider === "codex" && <ResetCredits key={JSON.stringify([a.account_version, a.enabled, a.connected])} account={a} usage={usage} now={now} />}
      </div>
      <div className="usage-account-side">
        <div className="usage-flex"><History account={a} usage={usage} />
          <span className="usage-auth" data-state={a.auth_state}>{readingStatus(a)}</span>
          <AccountSwitch account={a} usage={usage} /></div>
        <Seen a={a} now={now} />
        {a.next_check_at !== null && <div className="usage-check">
          <Clock3 />{a.next_check_at > now ? duration(a.next_check_at - now) : "Check due"}
          <button type="button" className="usage-icon" aria-label={"Check " + name + " usage"}
            title="Check eligible subscriptions" disabled={usage.loading || !a.enabled || a.next_check_at > now}
            onClick={async () => { onCheckError(false); try { await usage.refresh(); } catch { onCheckError(true); } }}><RefreshCw /></button>
        </div>}
      </div>
    </div>)}
  </section>;
}
