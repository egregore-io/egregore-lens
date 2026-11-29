import { useEffect, useRef, useState } from "react";
import { Gauge, KeyRound, List, Plus, Route, Server, Trash2, Users } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { useNavigation, type ExtensionSurfaceRenderProps } from "@/ui/extensions/host";
import { useUsage, type ActiveProviderAgent, type UsageProvider } from "@/ports/usage/UsagePort";
import { useAccountLogin } from "./AccountLogin";
import { AccountSwitch, Seen, UsageDetails } from "./UsageDetails";
import { localLabel, profiles, proxyView, readingStatus, useUsageClock, type ProxySection, type UsageData } from "./usagePresentation";
import "./usage.css";

function VendorAccounts({ provider, usage, now }: {provider: UsageProvider; usage: UsageData; now: number}) {
  const { name, mark, source } = profiles[provider];
  const accounts = usage.accounts.filter(a => a.provider === provider);
  const login = useAccountLogin(provider, usage);
  const [remove, setRemove] = useState<{slot: number; version: string | null} | null>(null);
  const [affectedAgents, setAffectedAgents] = useState<ActiveProviderAgent[]>([]);
  const [checkingAgents, setCheckingAgents] = useState(false);
  const [resumeAgents, setResumeAgents] = useState<ActiveProviderAgent[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const checkSeqRef = useRef(0);
  useEffect(() => {
    if (remove && !usage.accounts.some(a =>
      a.provider === provider && a.slot === remove.slot && a.account_version === remove.version)) {
      checkSeqRef.current++;
      setRemove(null);
      setAffectedAgents([]);
      setCheckingAgents(false);
    }
  }, [provider, remove, usage.accounts]);
  const cancelRemove = () => {
    checkSeqRef.current++;
    setRemove(null);
    setAffectedAgents([]);
    setCheckingAgents(false);
  };
  const startRemove = (slot: number, version: string | null, connected: boolean) => {
    setError("");
    setRemove({ slot, version });
    setAffectedAgents([]);
    if (provider !== "claude" || !connected) {
      checkSeqRef.current++;
      setCheckingAgents(false);
      return;
    }
    const seq = ++checkSeqRef.current;
    setCheckingAgents(true);
    const request = typeof usage.listActiveAgents === "function"
      ? usage.listActiveAgents("claude")
      : Promise.resolve([]);
    void request
      .then(agents => {
        if (checkSeqRef.current === seq) {
          setAffectedAgents(Array.isArray(agents) ? agents : []);
        }
      })
      .catch(() => {
        if (checkSeqRef.current === seq) {
          setAffectedAgents([]);
        }
      })
      .finally(() => {
        if (checkSeqRef.current === seq) {
          setCheckingAgents(false);
        }
      });
  };
  return <section className="usage-group" aria-label={name}>
    <h3><span className="usage-mark">{mark}</span>{name}<small>{accounts.filter(a => a.connected).length}</small>
      <Button className="usage-trailing" size="xs" variant="outline" disabled={login.busy || busy}
        onClick={e => void login.start(e.currentTarget)}><Plus />Add account</Button></h3>
    {login.editor}
    {accounts.map(a => <div key={a.slot} className="usage-account">
      <div className="usage-account-row">
        <div className="usage-who"><strong>{localLabel(a, usage)}</strong><p>{a.plan && <b>{a.plan} · </b>}{source}</p></div>
        <span className="usage-auth" data-state={a.auth_state}><KeyRound />{readingStatus(a, usage.readFailed)}</span>
        <Seen a={a} now={now} /><AccountSwitch account={a} usage={usage} />
        {(a.connected || a.slot > 1) && <button type="button" className="usage-icon" aria-label={`Remove ${name} account ${a.slot}`}
          disabled={login.busy || busy} onClick={() => startRemove(a.slot, a.account_version, a.connected)}><Trash2 /></button>}
      </div>
      {(a.auth_state === "expired" || a.auth_state === "no_access" || (a.connected && a.auth_state === "not_seen")) && <Button size="xs" variant="outline" disabled={login.busy || busy}
        onClick={e => void login.start(e.currentTarget, a)}><KeyRound />Log in again</Button>}
      {remove?.slot === a.slot && remove.version === a.account_version && <div className="usage-removal">
        {provider === "claude" && checkingAgents && <p className="usage-muted" role="status">Checking active Claude agents…</p>}
        {provider === "claude" && affectedAgents.length > 0 && <div className="usage-removal-warning" role="alert">
          <p><strong>{`${affectedAgents.length} Claude ${affectedAgents.length === 1 ? "agent" : "agents"} will stop or need sign-in`}</strong></p>
          <ul className="usage-agent-list" aria-label="Affected Claude agents">
            {affectedAgents.map(agent => <li key={agent.agentId || agent.sessionId || agent.name}>
              <span>{agent.name}</span>
              {agent.presence && <small className="usage-agent-presence">{agent.presence}</small>}
            </li>)}
          </ul>
        </div>}
        <div className="usage-flex">Remove this login from Lens?
          <Button size="xs" disabled={busy || checkingAgents} variant="outline" onClick={async () => {
            const target = remove;
            const pendingAgents = provider === "claude" ? affectedAgents : [];
            checkSeqRef.current++;
            setBusy(true); setError(""); setRemove(null); setAffectedAgents([]); setCheckingAgents(false);
            try {
              await usage.removeAccount(provider, target.slot, target.version);
              if (provider === "claude" && pendingAgents.length > 0) {
                setResumeAgents(pendingAgents);
              }
            }
            catch (error) {
              setError(error instanceof Error && error.message === "Account changed. Confirm removal again."
                ? error.message : "Could not remove account.");
            }
            finally { setBusy(false); }
          }}>Remove</Button><Button size="xs" disabled={busy} variant="ghost" onClick={cancelRemove}>Cancel</Button>
        </div>
      </div>}
    </div>)}
    {provider === "claude" && resumeAgents.length > 0 && <div className="usage-resume-notice" role="status">
      <div className="usage-flex">
        <p><strong>{resumeAgents.length === 1 ? "Resume this Claude agent after signing back in:" : "Resume these Claude agents after signing back in:"}</strong></p>
        <Button className="usage-trailing" size="xs" variant="ghost" onClick={() => setResumeAgents([])}>Dismiss</Button>
      </div>
      <ul className="usage-agent-list" aria-label="Claude agents to resume">
        {resumeAgents.map(agent => <li key={agent.agentId || agent.sessionId || agent.name}>
          <span>{agent.name}</span>
          {agent.presence && <small className="usage-agent-presence">{agent.presence}</small>}
        </li>)}
      </ul>
    </div>}
    {error && <p role="alert">{error}</p>}
  </section>;
}

function Accounts({usage, now}: {usage: UsageData; now: number}) {
  return <>{usage.error && <p role="alert">{usage.error}</p>}
    {usage.loading && !usage.accounts.length && <p role="status">Loading accounts…</p>}
    {(Object.keys(profiles) as UsageProvider[]).map(provider =>
      <VendorAccounts key={provider} provider={provider} usage={usage} now={now} />)}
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
          <Users />Accounts <small>{usage.accounts.filter(a => a.connected).length}</small></button>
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
