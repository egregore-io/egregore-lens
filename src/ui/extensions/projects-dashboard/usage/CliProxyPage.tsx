import { useEffect, useRef, useState } from "react";
import { Gauge, KeyRound, Pencil, Plus, Route, Trash2, Users } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { useNavigation, type ExtensionSurfaceRenderProps } from "@/ui/extensions/host";
import { parseActiveProviderAgentsResult, useUsage, type ActiveProviderAgent, type UsageProvider } from "@/ports/usage/UsagePort";
import { useAccountLogin } from "./AccountLogin";
import { AccountSwitch, Seen, UsageDetails } from "./UsageDetails";
import { UsageProviderMark } from "./UsageProviderMark";
import { cliManagerView, countCliManagerAlerts, localLabel, profiles, readingStatus, useUsageClock, type ProxySection, type UsageData } from "./usagePresentation";
import "./usage.css";

const AGENT_PRESENCE_LABELS: Readonly<Record<string, string>> = {
  online: "Online",
  busy: "Busy",
  needs_setup: "Needs setup",
  not_responding: "Not responding",
  waiting: "Waiting",
  needs_input: "Waiting",
  awaiting_input: "Waiting",
  held: "Held",
  idle: "Idle",
};

function agentPresenceLabel(presence: string): string {
  const key = presence.trim().toLowerCase();
  if (!key) return "";
  return AGENT_PRESENCE_LABELS[key] ?? `${key.charAt(0).toUpperCase()}${key.slice(1).replaceAll("_", " ")}`;
}

type AgentCheckState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "available"; agents: ActiveProviderAgent[] }
  | { status: "unavailable" };

function VendorAccounts({ provider, usage, now }: {provider: UsageProvider; usage: UsageData; now: number}) {
  const { name, source } = profiles[provider];
  const accounts = usage.accounts.filter(a => a.provider === provider);
  const login = useAccountLogin(provider, usage);
  const [remove, setRemove] = useState<{slot: number; version: string | null} | null>(null);
  const [renaming, setRenaming] = useState<{slot: number; draft: string} | null>(null);
  const [agentCheck, setAgentCheck] = useState<AgentCheckState>({ status: "idle" });
  const [acknowledgeUnknown, setAcknowledgeUnknown] = useState(false);
  const [preflightAgents, setPreflightAgents] = useState<ActiveProviderAgent[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const checkSeqRef = useRef(0);
  useEffect(() => {
    if (remove && !usage.accounts.some(a =>
      a.provider === provider && a.slot === remove.slot && a.account_version === remove.version)) {
      checkSeqRef.current++;
      setRemove(null);
      setAgentCheck({ status: "idle" });
      setAcknowledgeUnknown(false);
    }
  }, [provider, remove, usage.accounts]);
  const cancelRemove = () => {
    checkSeqRef.current++;
    setRemove(null);
    setAgentCheck({ status: "idle" });
    setAcknowledgeUnknown(false);
  };
  const runAgentCheck = () => {
    setAcknowledgeUnknown(false);
    const seq = ++checkSeqRef.current;
    if (typeof usage.listActiveAgents !== "function") {
      setAgentCheck({ status: "unavailable" });
      return;
    }
    setAgentCheck({ status: "checking" });
    void Promise.resolve(usage.listActiveAgents("claude"))
      .then(raw => {
        if (checkSeqRef.current !== seq) return;
        const parsed = parseActiveProviderAgentsResult(raw);
        setAgentCheck(parsed.status === "available"
          ? { status: "available", agents: parsed.agents }
          : { status: "unavailable" });
      })
      .catch(() => {
        if (checkSeqRef.current === seq) {
          setAgentCheck({ status: "unavailable" });
        }
      });
  };
  const startRemove = (slot: number, version: string | null, connected: boolean) => {
    setError("");
    setRemove({ slot, version });
    setAcknowledgeUnknown(false);
    if (provider !== "claude" || !connected) {
      checkSeqRef.current++;
      setAgentCheck({ status: "idle" });
      return;
    }
    runAgentCheck();
  };
  const removeDisabled = busy
    || agentCheck.status === "checking"
    || (provider === "claude" && agentCheck.status === "unavailable" && !acknowledgeUnknown);
  return <section className="usage-group" aria-label={name}>
    <h3><UsageProviderMark provider={provider} size={15} />{name}<small>{accounts.filter(a => a.connected).length}</small>
      <Button className="usage-trailing" size="xs" variant="outline" disabled={login.busy || busy}
        onClick={e => void login.start(e.currentTarget)}><Plus />Add account</Button></h3>
    {login.editor}
    {accounts.map(a => <div key={a.slot} className="usage-account">
      <div className="usage-account-row">
        <div className="usage-who"><strong>{localLabel(a, usage)}</strong><p>{a.plan && <b>{a.plan} · </b>}{source}</p></div>
        <span className="usage-auth" data-state={a.auth_state}><KeyRound />{readingStatus(a, usage.readFailed)}</span>
        <Seen a={a} now={now} /><AccountSwitch account={a} usage={usage} />
        <button type="button" className="usage-icon" aria-label={`Rename ${name} account ${a.slot}`}
          disabled={login.busy || busy} onClick={() => { setError(""); setRenaming({ slot: a.slot, draft: a.label ?? "" }); }}><Pencil /></button>
        {(a.connected || a.slot > 1) && <button type="button" className="usage-icon" aria-label={`Remove ${name} account ${a.slot}`}
          disabled={login.busy || busy} onClick={() => startRemove(a.slot, a.account_version, a.connected)}><Trash2 /></button>}
      </div>
      {renaming?.slot === a.slot && <form className="usage-flex" onSubmit={async e => {
        e.preventDefault();
        if (busy || typeof usage.renameAccount !== "function") return;
        const nextLabel = renaming.draft.trim() || null;
        setBusy(true); setError("");
        try {
          await usage.renameAccount(provider, a.slot, nextLabel);
          setRenaming(null);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      }}>
        <input
          type="text"
          aria-label="Account label"
          maxLength={64}
          placeholder={`Account ${a.slot}`}
          value={renaming.draft}
          disabled={busy}
          onChange={e => setRenaming({ slot: a.slot, draft: e.target.value })}
        />
        <Button type="submit" size="xs" disabled={busy}>Save</Button>
        <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={() => setRenaming(null)}>Cancel</Button>
      </form>}
      {(a.auth_state === "expired" || a.auth_state === "no_access" || (a.connected && a.auth_state === "not_seen")) && <Button size="xs" variant="outline" disabled={login.busy || busy}
        onClick={e => void login.start(e.currentTarget, a)}><KeyRound />Log in again</Button>}
      {remove?.slot === a.slot && remove.version === a.account_version && <div className="usage-removal">
        {provider === "claude" && agentCheck.status === "checking" && <p className="usage-muted" role="status">Checking active Claude agents…</p>}
        {provider === "claude" && agentCheck.status === "available" && agentCheck.agents.length > 0 && <div className="usage-removal-warning" role="alert">
          <p><strong>{`${agentCheck.agents.length} active Claude ${agentCheck.agents.length === 1 ? "agent" : "agents"} detected`}</strong></p>
          <p className="usage-muted">
            Removing this login clears only Lens&apos;s saved credential and does not stop running agents. Lens cannot verify which Claude account each agent uses, and this list is a point-in-time snapshot; check any agent that shares this login.
          </p>
          <ul className="usage-agent-list" aria-label="Active Claude agents">
            {agentCheck.agents.map(agent => {
              const label = agentPresenceLabel(agent.presence);
              return <li key={agent.agentId || agent.sessionId || agent.name}>
                <span>{agent.name}</span>
                {label && <small className="usage-agent-presence">{label}</small>}
              </li>;
            })}
          </ul>
        </div>}
        {provider === "claude" && agentCheck.status === "unavailable" && <div className="usage-removal-warning" role="alert">
          <p><strong>Active Claude agent status unavailable</strong></p>
          <p className="usage-muted">
            Lens could not check active Claude agents. Removing this login clears only Lens&apos;s saved credential, but Lens cannot confirm whether any active Claude agents rely on this account.
          </p>
          <div className="usage-flex">
            <Button size="xs" variant="outline" disabled={busy} onClick={runAgentCheck}>Retry check</Button>
            <label className="usage-check">
              <input
                type="checkbox"
                checked={acknowledgeUnknown}
                disabled={busy}
                onChange={e => setAcknowledgeUnknown(e.target.checked)}
              />
              <span>Remove without active-agent check</span>
            </label>
          </div>
        </div>}
        <div className="usage-flex">Remove this login from Lens?
          <Button size="xs" disabled={removeDisabled} variant="outline" onClick={async () => {
            const target = remove;
            const pendingAgents = provider === "claude" && agentCheck.status === "available" ? agentCheck.agents : [];
            checkSeqRef.current++;
            setBusy(true); setError(""); setRemove(null); setAgentCheck({ status: "idle" }); setAcknowledgeUnknown(false);
            try {
              await usage.removeAccount(provider, target.slot, target.version);
              if (provider === "claude" && pendingAgents.length > 0) {
                setPreflightAgents(pendingAgents);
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
    {provider === "claude" && preflightAgents.length > 0 && <div className="usage-resume-notice" role="status">
      <div className="usage-flex">
        <p><strong>{preflightAgents.length === 1 ? "Active Claude agent from preflight check:" : "Active Claude agents from preflight check:"}</strong></p>
        <Button className="usage-trailing" size="xs" variant="ghost" onClick={() => setPreflightAgents([])}>Dismiss</Button>
      </div>
      <p className="usage-muted">
        Lens removed only its saved login and cannot verify which account each agent uses. Check or resume any affected agent after signing back in.
      </p>
      <ul className="usage-agent-list" aria-label="Active Claude agents from preflight check">
        {preflightAgents.map(agent => {
          const label = agentPresenceLabel(agent.presence);
          return <li key={agent.agentId || agent.sessionId || agent.name}>
            <span>{agent.name}</span>
            {label && <small className="usage-agent-presence">{label}</small>}
          </li>;
        })}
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

function FailoverRoutingHeld() {
  return (
    <div className="usage-routing-held" role="note">
      <div className="usage-routing-held-head">
        <Route size={15} aria-hidden="true" />
        <strong>Not available yet</strong>
        <span className="usage-routing-badge">Soon</span>
      </div>
      <p className="usage-muted">
        Automatic 5-hour overflow failover, provider fallback rules, and per-account routing toggles are not available yet.
      </p>
      <p className="usage-muted">
        Use <strong>Accounts</strong> to manage harness sign-ins and include accounts in usage monitoring, or <strong>Allowance Windows</strong> to track quotas and alert thresholds.
      </p>
    </div>
  );
}

function normalizeSection(raw: unknown): ProxySection {
  if (raw === "usage" || raw === "routing") return raw;
  return "accounts";
}

export function CliManagerPage({
  section,
  onSection,
  showInlineNav = false,
}: {
  section: ProxySection;
  onSection: (s: ProxySection) => void;
  showInlineNav?: boolean;
}) {
  const usage = useUsage();
  const now = useUsageClock();
  const connectedCount = usage.accounts.filter((a) => a.connected).length;
  const alertCount = countCliManagerAlerts(usage, now);
  const hasObservedReading = usage.accounts.some(
    (a) => a.enabled && a.observed_at !== null && a.windows.length > 0,
  );

  const sectionHeading =
    section === "accounts"
      ? "Accounts"
      : section === "usage"
        ? "Allowance Windows"
        : "Failover Routing";

  return (
    <div className={`usage-page${showInlineNav ? "" : " is-solo"}`}>
      <div className="usage-page-inner">
        <header className="usage-page-hero">
          <div>
            <h1>CLI Manager</h1>
            <p>Local harness authentication, rolling allowance windows, and usage alerts.</p>
          </div>
          <span
            className="usage-hero-pill"
            data-tone={
              alertCount > 0 ? "warn" : hasObservedReading ? "good" : "muted"
            }
          >
            {alertCount > 0
              ? `${alertCount} ${alertCount === 1 ? "alert" : "alerts"}`
              : hasObservedReading
                ? "No current alerts"
                : "No readings yet"}
          </span>
        </header>
        <div className={`usage-page-columns${showInlineNav ? "" : " is-solo"}`}>
          {showInlineNav ? (
            <nav className="usage-nav" aria-label="CLI Manager sections">
              <button
                type="button"
                aria-current={section === "accounts" ? "page" : undefined}
                onClick={() => onSection("accounts")}
              >
                <Users />
                Accounts <small>{connectedCount}</small>
              </button>
              <button
                type="button"
                aria-current={section === "usage" ? "page" : undefined}
                onClick={() => onSection("usage")}
              >
                <Gauge />
                Allowance Windows
                {alertCount > 0 ? (
                  <small className="usage-nav-warn">{alertCount} low</small>
                ) : null}
              </button>
              <button
                type="button"
                aria-current={section === "routing" ? "page" : undefined}
                onClick={() => onSection("routing")}
              >
                <Route />
                Failover Routing <small>Soon</small>
              </button>
            </nav>
          ) : null}
          <section className="usage-page-body">
            <header>
              <h2>{sectionHeading}</h2>
              {section === "usage" && (
                <small>% of allowance left · 100% is full</small>
              )}
            </header>
            {section === "accounts" ? (
              <Accounts usage={usage} now={now} />
            ) : section === "usage" ? (
              <UsageDetails usage={usage} now={now} />
            ) : (
              <FailoverRoutingHeld />
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

export const CliProxyPage = CliManagerPage;

export function CliManagerSurface({ contract, pane, updateParams }: ExtensionSurfaceRenderProps) {
  const navigation = useNavigation();
  const section = normalizeSection((contract.params ?? pane.params)?.section);
  const surfaceRegionId = contract.chrome?.regionId ?? pane?.slot ?? "main";
  const inMain =
    surfaceRegionId === "main" &&
    contract.chrome?.frame !== "floating" &&
    contract.chrome?.frame !== "native";
  const selectSection = (next: ProxySection) => {
    if (!inMain) {
      if (contract.capabilities?.layout?.available) {
        contract.actions.updateParams({ section: next });
      } else {
        updateParams({ section: next });
      }
      return;
    }
    navigation.to(cliManagerView(next));
  };
  return (
    <CliManagerPage
      section={section}
      onSection={selectSection}
      showInlineNav={!inMain}
    />
  );
}

export const CliProxySurface = CliManagerSurface;
