import { useState } from "react";
import { Gauge, KeyRound, List, Plus, Route, Server, Trash2, Users } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { useNavigation, type ExtensionSurfaceRenderProps } from "@/ui/extensions/host";
import { useUsage, type UsageAccount } from "@/ports/usage/UsagePort";
import { AccountSwitch, Seen, UsageDetails } from "./UsageDetails";
import { authLabels, localLabel, profiles, proxyView, useUsageClock, type ProxySection, type UsageData } from "./usagePresentation";
import "./usage.css";

function CaptureSetup({ account }: { account: UsageAccount }) {
  const [copied, setCopied] = useState("");
  const command = account.capture_command;
  if (!command) return null;
  const file = account.provider === "agy" ? "~/.gemini/antigravity-cli/settings.json" : "~/.claude/settings.json";
  return <details className="usage-setup"><summary>Status-line setup</summary>
    <p>In this profile’s <code>{file}</code>, set <code>statusLine.type</code> to <code>command</code> and
      use this value for <code>statusLine.command</code>.</p>
    <code className="usage-command">{command}</code>
    <p>To keep an existing status line, append <code> -- </code> and its executable with arguments.
      For a shell pipeline, pass the existing command to <code>sh -c</code> as one quoted argument.
      {account.provider === "agy" && <> To keep the built-in display, set <code>stack_with_default</code> to <code>true</code>.</>}
      {" "}Usage appears after the next native status-line update.</p>
    <Button size="xs" variant="outline" onClick={async () => {
      try { await navigator.clipboard.writeText(command); setCopied("Copied"); }
      catch { setCopied("Copy failed. Select the command above."); }
    }}>Copy capture command</Button>{copied && <span role="status">{copied}</span>}
  </details>;
}

function Accounts({ usage, now }: { usage: UsageData; now: number }) {
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function change(action: () => Promise<void>) {
    setBusy(true); setError("");
    try { await action(); setConfirm(""); } catch { setError("Could not save local profiles."); }
    finally { setBusy(false); }
  }
  return <>
    {usage.error && <p role="alert">{usage.error}</p>}{error && <p role="alert">{error}</p>}
    {usage.loading && !usage.accounts.length && <p role="status">Checking local profiles…</p>}
    {Object.entries(profiles).map(([provider, { name, mark, source }]) => {
      const accounts = usage.accounts.filter(a => a.provider === provider);
      if (!accounts.length) return null;
      const native = provider === "claude" || provider === "agy" ? provider : null;
      return <section key={provider} className="usage-group" aria-label={name}>
        <h3><span className="usage-mark">{mark}</span>{name}<small>{accounts.length}</small>
          {native && <Button className="usage-trailing" size="xs" variant="outline" disabled={busy}
            onClick={() => void change(() => usage.addProfile(native))}><Plus />Add local profile</Button>}</h3>
        {accounts.map(a => <div key={a.slot} className="usage-account">
          <div className="usage-account-row">
            <div className="usage-who"><strong>{localLabel(a, usage)}</strong><p>{a.plan && <b>{a.plan} · </b>}{source}</p></div>
            <span className="usage-auth" data-state={a.auth_state}><KeyRound />{authLabels[a.auth_state]}</span>
            <Seen a={a} now={now} /><AccountSwitch account={a} usage={usage} />
            {native && a.slot > 1 && <button type="button" className="usage-icon" aria-label={"Remove " + name + " profile " + a.slot}
              onClick={() => setConfirm(provider + a.slot)}><Trash2 /></button>}
          </div>
          {native && confirm === provider + a.slot && <div className="usage-flex usage-removal">
            Remove this local profile and its usage history?
            <Button size="xs" disabled={busy} variant="outline" onClick={() => void change(() => usage.removeProfile(native, a.slot))}>Remove profile</Button>
            <Button size="xs" disabled={busy} variant="ghost" onClick={() => setConfirm("")}>Cancel</Button></div>}
          <CaptureSetup account={a} />
        </div>)}
      </section>;
    })}
  </>;
}

export function CliProxyPage({ section, onSection }: { section: ProxySection; onSection: (s: ProxySection) => void }) {
  const usage = useUsage();
  const now = useUsageClock();
  return <div className="usage-page"><div className="usage-page-inner">
    <h1>CLI Proxy</h1>
    <div className="usage-page-columns">
      <nav className="usage-nav" aria-label="CLI Proxy sections">
        <button type="button" aria-current={section === "accounts" ? "page" : undefined} onClick={() => onSection("accounts")}>
          <Users />Accounts <small>{usage.accounts.length}</small></button>
        <button type="button" aria-current={section === "usage" ? "page" : undefined} onClick={() => onSection("usage")}><Gauge />Usage and quotas</button>
        {([{ name: "Routing", Icon: Route }, { name: "Proxy", Icon: Server }, { name: "Logs", Icon: List }]).map(({ name, Icon }) =>
          <button type="button" key={name} disabled><Icon />{name} <small>later</small></button>)}
      </nav>
      <section className="usage-page-body">
        <header><h2>{section === "accounts" ? "Accounts" : "Usage and quotas"}</h2>
          {section === "usage" && <small>% of allowance left · 100% is full</small>}</header>
        {section === "accounts" ? <Accounts usage={usage} now={now} /> : <UsageDetails usage={usage} now={now} />}
      </section>
    </div>
  </div></div>;
}

export function CliProxySurface({ contract, pane }: ExtensionSurfaceRenderProps) {
  const navigation = useNavigation();
  const section = (contract.params ?? pane.params)?.section === "usage" ? "usage" : "accounts";
  return <CliProxyPage section={section} onSection={next => navigation.to(proxyView(next))} />;
}
