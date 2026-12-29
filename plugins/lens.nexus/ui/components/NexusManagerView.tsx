/**
 * Nexus Manager: Accounts, Allowance, Identities, Proxy and Secrets.
 *
 * Talks strictly to Gateway's neutral `/api/v1/accounts*` and
 * `/api/v1/identities/:agentId/accounts/*` contract through `lens.nexus`
 * backend commands. Works with any installed `accounts.provider` plugin,
 * shows "Accounts unavailable" when none is installed and never names a
 * third-party accounts plugin. Add account / Sign in again start the
 * harness's own login through Nexus (AccountSignIn); Lens handles no OAuth. Accounts and agents are
 * addressed by id, never by label.
 */
import { AccessLead, InsetBox } from "./access/AccessKit";
import { FormField } from "@/ui/design/patterns/forms";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowUpRight,
  Clock,
  Code2,
  ExternalLink,
  FolderLock,
  Gauge,
  Link2,
  LogIn,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Settings2,
  SlidersHorizontal,
  Trash2,
  UserPlus,
} from "lucide-react";
import { Button, Input, Select } from "@/ui/design/primitives/controls";
import { humanAccountStatusLabel, humanAgentName } from "@/lib/humanLabels";
import type { NexusRuntime } from "../model";
import { mergeRuntimeQuotaByAccountRef } from "../usageRuntimeQuota";
import {
  ACCOUNTS_CHANGED,
  afterDetaching,
  MANAGER_PREFS_CHANGED,
  alertToneForAccount,
  createNexusManagerClient,
  loadNexusManagerPreferences,
  lowestWindowPercentLeft,
  sameLogin,
  saveNexusManagerPreferences,
  type AccountView,
  type NexusManagerPreferences,
  type PluginBackend,
} from "../nexusManagerApi";
import { HarnessMark } from "./HarnessMark";
import { AccountSignInDialog, ProxyField, type SignInTarget } from "./AccountSignIn";
import { OpenCodeKeys } from "./OpenCodeKeys";
import { RemoveAccount } from "./RemoveAccount";
import { useOpenCodeKeys } from "../opencodeKeys";
import { displayProxyUrl, parseProxyUrl, sameHarness, type SignInHost } from "../accountSignIn";
import {
  AllowanceReading,
  accountWindows,
  agoWords,
  hasReading,
} from "./NexusAllowance";
import {
  AgentAvatar,
  harnessName,
  joinNames,
  type NexusManagerMemberOption,
} from "./managerShared";
import { AllowanceTab, UsageStripPage } from "./NexusManagerAllowance";
import {
  IdentityDirectory,
  ProviderUnavailable,
  ProxySessions,
  SecretReferences,
} from "./NexusManagerPanels";
import {
  DetailPage,
  FocusCard,
  ListRow,
  PageHeader,
  Panel,
  SearchField,
  SegmentedTabs,
  StatePanel,
  StatusPill,
  ToggleRow,
  type StatusPillTone,
} from "./kit";
import "./nexusManager.css";

export type NexusManagerSection =
  | "accounts"
  | "usage"
  | "identities"
  | "proxy"
  | "secrets";

export type { NexusManagerMemberOption } from "./managerShared";

export interface NexusManagerViewProps {
  backend: PluginBackend;
  runtimes?: readonly NexusRuntime[];
  onOpenSettings?: (section: "gateway" | "voice", model?: string) => void;
  onOpenProfile?: (agentId: string) => void;
  /** The connection to Nexus; the OpenCode keys are read again when it changes. */
  source?: string;
  /** Left out where Lens cannot install programs. */
  onInstallOpenCode?: () => void;
  initialAgentId?: string;
  initialSection?: NexusManagerSection;
  availableIdentities?: NexusManagerMemberOption[];
  addAccountRequest?: string;
  reSignInRequest?: { key: string; accountId: string; harness: string };
  onAccountRequestHandled?: () => void;
  signIn?: SignInHost;
}

export function normalizeNexusManagerSection(raw: unknown): NexusManagerSection {
  if (
    raw === "accounts" ||
    raw === "usage" ||
    raw === "identities" ||
    raw === "proxy" ||
    raw === "secrets"
  ) {
    return raw;
  }
  return "accounts";
}

const TABS = [
  { id: "accounts", label: "Accounts" },
  { id: "usage", label: "Allowance" },
  { id: "identities", label: "Identities" },
  { id: "proxy", label: "Proxy" },
  { id: "secrets", label: "Secrets" },
] as const;

export type ManagerPage =
  | { kind: "tab" }
  | { kind: "account"; id: string }
  | { kind: "attach"; id: string; agentId?: string; back: ManagerPage; section: NexusManagerSection }
  | { kind: "strip" };

const NUMBER_WORDS = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];

/** The pill an account row shows: Ready, Low · 16%, Available, Sign-in needed… */
export function accountPill(
  account: AccountView,
  prefs: Pick<NexusManagerPreferences, "warnThreshold" | "alertThreshold">,
): { label: string; tone: StatusPillTone } {
  switch (account.status) {
    case "pending_signin":
      return { label: "Sign-in needed", tone: "warning" };
    case "missing_local":
    case "provider_disabled":
      return { label: humanAccountStatusLabel(account.status), tone: "warning" };
    case "disabled":
      return { label: "Paused", tone: "default" };
    case "archived":
      return { label: "Archived", tone: "default" };
  }
  if (alertToneForAccount(account, prefs) !== "ok") {
    const low = lowestWindowPercentLeft(account);
    return { label: `Low · ${Math.round(low ?? 0)}%`, tone: "warning" };
  }
  return account.attachedIdentities.length
    ? { label: "Ready", tone: "good" }
    : { label: "Available", tone: "default" };
}

function agentNames(account: AccountView) {
  return account.attachedIdentities.map((agent) => humanAgentName(agent.name, agent.agentId));
}

function accountSubline(account: AccountView) {
  const names = agentNames(account);
  const same = sameLogin(account);
  if (account.status === "pending_signin")
    return [...names, "Open the harness to finish signing in"].join(" · ");
  return [names.length ? names.join(", ") : "No agents yet", ...(same ? [same] : [])].join(" · ");
}

export function NexusManagerView({
  backend,
  runtimes,
  onOpenSettings,
  onOpenProfile,
  source: connection = "",
  onInstallOpenCode,
  initialAgentId,
  initialSection = "accounts",
  availableIdentities = [],
  signIn,
  addAccountRequest,
  reSignInRequest,
  onAccountRequestHandled,
}: NexusManagerViewProps) {
  const client = useMemo(() => createNexusManagerClient(backend), [backend]);
  const [section, setSection] = useState<NexusManagerSection>(initialSection);
  const [page, setPage] = useState<ManagerPage>({ kind: "tab" });
  const [source, setAccounts] = useState<AccountView[]>([]);
  const accounts = useMemo(
    () => mergeRuntimeQuotaByAccountRef(source, runtimes),
    [source, runtimes],
  );
  const [providerAvailable, setProviderAvailable] = useState<boolean | null>(null);
  const [canRemove, setCanRemove] = useState(false);
  const [removing, setRemoving] = useState<AccountView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [prefs, setPrefs] = useState<NexusManagerPreferences>(() =>
    loadNexusManagerPreferences(),
  );
  const [signInTarget, setSignInTarget] = useState<SignInTarget | null>(null);
  const addAccount = signIn ? () => setSignInTarget({}) : undefined;
  const consumedRequest = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (reSignInRequest || !addAccountRequest || consumedRequest.current === addAccountRequest) return;
    consumedRequest.current = addAccountRequest;
    setPage({ kind: "tab" });
    setSection("accounts");
    if (signIn) setSignInTarget({});
    onAccountRequestHandled?.();
  }, [addAccountRequest, reSignInRequest, onAccountRequestHandled, signIn]);
  const signInDialog =
    signIn && signInTarget ? (
      <AccountSignInDialog
        host={signIn}
        target={signInTarget}
        onClose={() => setSignInTarget(null)}
        onSignedIn={() => void refresh()}
        onAssigned={() => void refresh()}
      />
    ) : null;

  useEffect(() => {
    setSection(initialSection);
    setPage({ kind: "tab" });
    setError(null);
  }, [initialSection, initialAgentId]);

  const refreshRevision = useRef(0);
  const refresh = useCallback(async () => {
    const revision = ++refreshRevision.current;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await client.listAccounts();
      if (revision !== refreshRevision.current) return;
      setProviderAvailable(res.providerAvailable);
      setCanRemove(res.providerAvailable && res.canRemove === true);
      const rows = Array.isArray(res.accounts) ? res.accounts : [];
      setAccounts(rows);
      return res.providerAvailable ? rows : [];
    } catch (err) {
      if (revision === refreshRevision.current) setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      if (revision === refreshRevision.current) setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    if (!reSignInRequest) void refresh();
  }, [refresh, reSignInRequest?.key]);

  useEffect(() => {
    if (!reSignInRequest || consumedRequest.current === reSignInRequest.key) return;
    const { key, accountId, harness } = reSignInRequest;
    consumedRequest.current = key;
    setSection("accounts");
    setPage({ kind: "tab" });
    setSignInTarget(null);
    setError(null);
    void refresh().then((rows) => {
      if (consumedRequest.current !== key) return;
      const account = rows?.find((row) => row.id === accountId && sameHarness(row.harness, harness));
      if (account && signIn) setSignInTarget({ account });
      else setError("Unable to open sign-in for this account.");
      onAccountRequestHandled?.();
    });
  }, [refresh, reSignInRequest, signIn, onAccountRequestHandled]);

  useEffect(() => {
    const sync = () => setPrefs(loadNexusManagerPreferences());
    window.addEventListener(MANAGER_PREFS_CHANGED, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(MANAGER_PREFS_CHANGED, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const tick = () => setNow(Date.now() / 1000);
    tick();
    const timer = window.setInterval(tick, 30_000);
    return () => window.clearInterval(timer);
  }, [accounts]);

  const updatePrefs = (next: NexusManagerPreferences) => {
    setPrefs(next);
    saveNexusManagerPreferences(next);
  };

  const togglePin = (accountRef: string) => {
    const pinned = prefs.pinnedAccountRefs.includes(accountRef)
      ? prefs.pinnedAccountRefs.filter((id) => id !== accountRef)
      : [...prefs.pinnedAccountRefs, accountRef];
    updatePrefs({ ...prefs, pinnedAccountRefs: pinned, stripCustomized: true });
  };

  /** Runs one account mutation; replaces the row or reloads the list. */
  const run = async (work: () => Promise<AccountView | void>, reload = false) => {
    setBusy(true);
    setError(null);
    try {
      const updated = await work();
      if (updated && updated.id)
        setAccounts((prev) => prev.map((row) => (row.id === updated.id ? updated : row)));
      window.dispatchEvent(new Event(ACCOUNTS_CHANGED));
      if (reload) await refresh();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  /** Here and wherever else accounts are shown. */
  const reread = () => {
    window.dispatchEvent(new Event(ACCOUNTS_CHANGED));
    void refresh();
  };

  const identities = useMemo(() => {
    const map = new Map(availableIdentities.map((agent) => [agent.agentId, agent]));
    for (const account of accounts)
      for (const agent of account.attachedIdentities)
        if (!map.has(agent.agentId))
          map.set(agent.agentId, { agentId: agent.agentId, name: humanAgentName(agent.name, agent.agentId) });
    return map;
  }, [availableIdentities, accounts]);

  const goTab = (id: NexusManagerSection) => {
    setSection(id);
    setPage({ kind: "tab" });
    setError(null);
  };
  const openAccount = (id: string) => {
    setSection("accounts");
    setPage({ kind: "account", id });
    setError(null);
  };
  const openAttach = (id: string, agentId?: string) => {
    setPage({ kind: "attach", id, agentId, back: page, section });
    setError(null);
  };

  const byId = new Map(accounts.map((account) => [account.id, account]));
  const shared = accounts
    .filter((account) => account.attachedIdentities.length > 1)
    .sort((a, b) => b.attachedIdentities.length - a.attachedIdentities.length);
  const featured =
    shared[0] ?? accounts.find((account) => account.status === "active") ?? accounts[0];

  const errorBanner = error ? (
    <div role="alert" className="nx-mgr-error">
      {error}
    </div>
  ) : null;

  if (page.kind === "attach") {
    const account = byId.get(page.id);
    const close = () => {
      setSection(page.section);
      setPage(page.back);
    };
    return (
      <DetailPage width="solo" data-testid="nexus-manager-view">
        {account ? (
          <AttachPage
            account={account}
            accounts={accounts}
            identities={[...identities.values()]}
            initialAgentId={page.agentId ?? initialAgentId}
            now={now}
            busy={busy}
            error={errorBanner}
            prefs={prefs}
            onCancel={close}
            onAttach={async (agentId) => {
              const ok = await run(() => client.attachIdentityAccount(agentId, account.id, true).then(() => undefined), true);
              if (ok) goTab("identities");
            }}
          />
        ) : (
          <StatePanel title="Account not found" body="It may have been removed." actions={
            <Button variant="outline" onClick={close}>Back</Button>} />
        )}
      </DetailPage>
    );
  }

  const accountPage = page.kind === "account" ? byId.get(page.id) : undefined;
  const providerMissing =
    providerAvailable === false && (section === "accounts" || section === "usage");
  const addButton = (
    <Button variant="primary" disabled={!addAccount || providerMissing} onClick={addAccount}>
      <Plus size={14} aria-hidden="true" />
      Add account
    </Button>
  );
  const header = accountPage
    ? {
        leading: <HarnessMark harness={accountPage.harness} size={22} />,
        title: `${accountPage.label} · ${harnessName(accountPage.harness)}`,
        subtitle: sameLogin(accountPage) ? `${sameLogin(accountPage)}. They share one limit.` : "This account was discovered on the current machine.",
      }
    : providerMissing
      ? { title: "Accounts unavailable", subtitle: "No accounts provider is connected.", actions: section === "accounts" ? addButton : undefined }
      : page.kind === "strip"
        ? {
            title: "Usage strip",
            subtitle: "Select a meter to inspect its two windows. Pins belong to individual accounts.",
          }
        : {
            accounts: {
              title: "Accounts",
              subtitle: signIn ? "Manage the sign-ins Nexus found on this machine." : "Sign-in is unavailable here. Open Nexus on the host machine to add an account.",
              actions: (
                <>
                  <Button variant="outline" disabled={loading || busy} onClick={() => void refresh()}>
                    <RefreshCw size={14} aria-hidden="true" />
                    Check again
                  </Button>
                  {addButton}
                </>
              ),
            },
            usage: {
              title: "Allowance",
              subtitle: "Each account has independent usage windows. Times show when they reset.",
              actions: (
                <Button variant="outline" onClick={() => setPage({ kind: "strip" })}>
                  <SlidersHorizontal size={14} aria-hidden="true" />
                  Edit strip
                </Button>
              ),
            },
            identities: {
              title: "Permanent identities",
              subtitle: "An agent keeps its name and connections across sessions.",
            },
            proxy: {
              title: "Proxy & tools",
              subtitle: "Inspect the route used by each running agent.",
            },
            secrets: {
              title: "Tool & API secrets",
              subtitle: "Keep model keys and tool connections separate from subscription accounts.",
            },
          }[section];

  let body: ReactNode;
  if ((section === "accounts" || section === "usage") && page.kind !== "account") {
    if (providerMissing)
      body = (
        <ProviderUnavailable
          busy={loading}
          onGateway={onOpenSettings ? () => onOpenSettings("gateway") : undefined}
          onRetry={() => void refresh()}
        />
      );
    else if (loading && providerAvailable === null)
      body = <StatePanel tone="loading" title="Loading accounts…" />;
    else if (loadError && providerAvailable === null)
      body = (
        <StatePanel
          tone="error"
          title="Couldn't read accounts"
          body={loadError}
          actions={<Button variant="primary" onClick={() => void refresh()}>Try again</Button>}
        />
      );
    else if (section === "accounts")
      body = (
        <AccountsTab
          accounts={accounts}
          shared={shared}
          featured={featured}
          prefs={prefs}
          now={now}
          openAccount={openAccount}
          openAllowance={() => goTab("usage")}
          openAttach={(id) => openAttach(id)}
          openIdentities={() => goTab("identities")}
          addAccount={addAccount}
        />
      );
    else if (page.kind === "strip")
      body = (
        <UsageStripPage
          accounts={accounts}
          prefs={prefs}
          now={now}
          updatePrefs={updatePrefs}
          onDone={() => setPage({ kind: "tab" })}
          onManager={() => goTab("accounts")}
        />
      );
    else
      body = (
        <AllowanceTab
          accounts={accounts}
          prefs={prefs}
          now={now}
          busy={busy}
          updatePrefs={updatePrefs}
          openAccount={openAccount}
          refreshUsage={(ids) =>
            void run(async () => {
              for (const id of ids) {
                const updated = await client.refreshUsage(id);
                setAccounts((prev) => prev.map((row) => (row.id === id ? updated : row)));
              }
            })
          }
        />
      );
  } else if (page.kind === "account") {
    body = accountPage ? (
      <AccountPage
        key={accountPage.id}
        account={accountPage}
        identities={identities}
        prefs={prefs}
        now={now}
        busy={busy}
        togglePin={togglePin}
        openAllowance={() => goTab("usage")}
        openAttach={() => openAttach(accountPage.id)}
        onOpenProfile={onOpenProfile}
        rename={(label) => void run(() => client.renameAccount(accountPage.id, label))}
        setProxy={(proxyUrl) => void run(() => client.setAccountProxy(accountPage.id, proxyUrl))}
        signInAgain={signIn ? () => setSignInTarget({ account: accountPage }) : undefined}
        setPaused={(paused) =>
          void run(() =>
            paused ? client.pauseAccount(accountPage.id) : client.resumeAccount(accountPage.id),
          )
        }
        detach={(agentId) =>
          void run(
            () => client.detachIdentityAccount(agentId, accountPage.harness).then(() => undefined),
            true,
          )
        }
        refreshUsage={() => void run(() => client.refreshUsage(accountPage.id))}
        remove={canRemove ? () => setRemoving(accountPage) : undefined}
      />
    ) : (
      <StatePanel
        title={loading ? "Loading account…" : "Account not found"}
        tone={loading ? "loading" : "empty"}
        actions={loading ? undefined : <Button variant="outline" onClick={() => goTab("accounts")}>All accounts</Button>}
      />
    );
  } else if (section === "identities") {
    body = (
      <IdentityDirectory
        accounts={accounts}
        identities={[...identities.values()]}
        featured={featured}
        loading={loading && providerAvailable === null}
        onOpenProfile={onOpenProfile}
        openAccount={openAccount}
        openAttach={openAttach}
      />
    );
  } else if (section === "proxy") {
    body = (
      <ProxySessions
        backend={backend}
        runtimes={runtimes ?? []}
        accounts={accounts}
        identities={identities}
        onOpenProfile={onOpenProfile}
        openIdentities={() => goTab("identities")}
      />
    );
  } else {
    body = (
      <SecretReferences
        backend={backend}
        openModel={onOpenSettings ? (name) => onOpenSettings("voice", name) : undefined}
        onOpenProfile={onOpenProfile}
      />
    );
  }

  const activeTab = page.kind === "account" ? "accounts" : page.kind === "strip" ? "usage" : section;
  return (
    <DetailPage data-testid="nexus-manager-view" className="nx-mgr">
      <PageHeader eyebrow="Nexus Manager" {...header} />
      <SegmentedTabs
        ariaLabel="Nexus Manager sections"
        items={TABS}
        value={activeTab}
        onChange={(id) => goTab(id)}
      />
      {errorBanner}
      {body}
      {section === "accounts" && page.kind === "tab" && <OpenCodeKeysPanel backend={backend} source={connection} onInstall={onInstallOpenCode} />}
      {signInDialog}
      {removing ? (
        <RemoveAccount
          account={removing}
          accounts={accounts}
          client={client}
          nameOf={(agentId) => { const name = identities.get(agentId)?.name; return name === agentId ? undefined : name; }}
          onChanged={reread}
          onGone={() => {
            setAccounts((prev) => prev.filter((row) => row.id !== removing.id));
            goTab("accounts");
            reread();
          }}
          onClose={() => setRemoving(null)}
        />
      ) : null}
    </DetailPage>
  );
}

/** Keys need no accounts provider, so this stands beside whatever the list above says. */
function OpenCodeKeysPanel({ backend, source, onInstall }: { backend: PluginBackend; source: string; onInstall?: () => void }) {
  const keys = useOpenCodeKeys(backend, source, true);
  if (keys.state === "absent" || keys.state === "reading") return null;
  return (
    <Panel
      className="nx-account-keys"
      title={<><HarnessMark harness="opencode" size={16} decorative />OpenCode</>}
      action={keys.state === "ready" && <small>Free models work without this</small>}
    >
      {keys.state === "ready" ? <OpenCodeKeys keys={keys} />
        : <p className="nx-panel-note">{keys.state === "missing" ? "OpenCode is not installed yet." : keys.problem}</p>}
      {keys.state === "missing" && onInstall && <Button variant="outline" onClick={onInstall}>Install OpenCode</Button>}
    </Panel>
  );
}

function AccountsTab({
  accounts,
  shared,
  featured,
  prefs,
  now,
  openAccount,
  openAllowance,
  openAttach,
  openIdentities,
  addAccount,
}: {
  accounts: AccountView[];
  shared: AccountView[];
  featured: AccountView | undefined;
  prefs: NexusManagerPreferences;
  now: number;
  openAccount: (id: string) => void;
  openAllowance: () => void;
  openAttach: (id: string) => void;
  openIdentities: () => void;
  addAccount?: () => void;
}) {
  const [query, setQuery] = useState("");
  if (!accounts.length)
    return (
      <StatePanel
        title="No accounts found on this machine yet"
        body={addAccount ? "Add an account to sign in to a harness." : "Sign in to a harness, then check again."}
      />
    );
  const term = query.trim().toLowerCase();
  const visible = accounts.filter(
    (account) =>
      !term ||
      [account.label, account.harness, harnessName(account.harness), ...agentNames(account)].some(
        (value) => value?.toLowerCase().includes(term),
      ),
  );
  const lead = shared[0];
  const compare = lead
    ? [lead, ...accounts.filter((a) => a.id !== lead.id && a.harness === lead.harness && hasReading(a, now))].slice(0, 3)
    : accounts.filter((a) => hasReading(a, now)).slice(0, 2);
  // The same login is the same limit, whatever the account is called.
  const others = compare.filter((a) => a !== lead && !sameLogin(a)).map((a) => a.label);
  const oneLogin = accounts.some((a) => sameLogin(a));
  const attention = accounts.filter(
    (account) =>
      account.status !== "disabled" &&
      account.status !== "archived" &&
      (account.configDrifted || alertToneForAccount(account, prefs) !== "ok"),
  );
  return (
    <>
      <AccessLead
        data-testid="nexus-manager-accounts-lead"
        eyebrow={
          lead ? (
            <>
              {lead.label}
              <HarnessMark harness={lead.harness} size={16} />
            </>
          ) : (
            "This machine"
          )
        }
        title={
          lead
            ? `${NUMBER_WORDS[lead.attachedIdentities.length] ?? lead.attachedIdentities.length} agents share this account`
            : "Each agent has its own account"
        }
        body={
          lead
            ? `${joinNames(agentNames(lead))} draw from the same allowance.${
                others.length
                  ? ` ${joinNames(others)} ${others.length === 1 ? "has its" : "have their"} own limits.`
                  : ""
              }`
            : oneLogin ? "Accounts with the same login draw from the same allowance." : "No two agents draw from the same allowance."
        }
        action={
          <Button variant="outline" onClick={openAllowance}>
            <Gauge size={14} aria-hidden="true" />
            View allowance
          </Button>
        }
        diagram={
          compare.length ? (
            <div className="nx-readings">
              {compare.map((account) => (
                <AllowanceReading key={account.id} account={account} now={now} />
              ))}
            </div>
          ) : undefined
        }
      />
      <div className="nx-split">
        <Panel title="On this machine" data-testid="nexus-manager-accounts-section">
          <SearchField
            label="Filter accounts"
            placeholder="Find an account or agent"
            value={query}
            onChange={setQuery}
          />
          <div className="nx-mgr-list">
            {visible.length ? (
              visible.map((account) => {
                const pill = accountPill(account, prefs);
                return (
                  <ListRow
                    key={account.id}
                    data-account-ref={account.id}
                    leading={<HarnessMark harness={account.harness} size={21} />}
                    title={account.label}
                    subtitle={accountSubline(account)}
                    trailing={<StatusPill tone={pill.tone}>{pill.label}</StatusPill>}
                    ariaLabel={`${account.label} · ${harnessName(account.harness)}`}
                    onClick={() => openAccount(account.id)}
                  />
                );
              })
            ) : (
              <p className="nx-panel-note">No accounts match this search.</p>
            )}
          </div>
        </Panel>
        <div className="nx-stack">
          <Panel title="Needs attention" data-testid="nexus-manager-attention">
            {attention.length ? (
              attention.map((account) => (
                <AttentionRow
                  key={account.id}
                  account={account}
                  prefs={prefs}
                  now={now}
                  openAccount={openAccount}
                  openAllowance={openAllowance}
                />
              ))
            ) : (
              <p className="nx-panel-note">Nothing needs attention.</p>
            )}
          </Panel>
          <Panel title="Account connections">
            <ListRow
              leading={<UserPlus size={17} aria-hidden="true" />}
              title="Assign an account"
              subtitle="Choose a permanent identity"
              chevron
              onClick={() => (featured ? openAttach(featured.id) : openIdentities())}
            />
          </Panel>
        </div>
      </div>
    </>
  );
}

function AttentionRow({
  account,
  prefs,
  now,
  openAccount,
  openAllowance,
}: {
  account: AccountView;
  prefs: NexusManagerPreferences;
  now: number;
  openAccount: (id: string) => void;
  openAllowance: () => void;
}) {
  const mark = (
    <>
      <HarnessMark harness={account.harness} size={16} />
      {account.label}
    </>
  );
  if (account.status === "pending_signin")
    return (
      <ListRow
        data-account-ref={account.id}
        leading={<ExternalLink size={17} aria-hidden="true" />}
        title={<span className="nx-mgr-inline">{mark}</span>}
        subtitle="Finish signing in outside Lens"
        chevron
        onClick={() => openAccount(account.id)}
      />
    );
  if (account.status !== "active")
    return (
      <ListRow
        data-account-ref={account.id}
        leading={<HarnessMark harness={account.harness} size={21} />}
        title={account.label}
        subtitle={humanAccountStatusLabel(account.status)}
        chevron
        onClick={() => openAccount(account.id)}
      />
    );
  if (alertToneForAccount(account, prefs) !== "ok") {
    const { week, short } = accountWindows(account, now);
    const low = [week, short]
      .filter((r) => r && r.value !== null)
      .sort((a, b) => a!.value! - b!.value!)[0];
    const pct = Math.round(low?.value ?? lowestWindowPercentLeft(account) ?? 0);
    return (
      <ListRow
        data-account-ref={account.id}
        leading={<HarnessMark harness={account.harness} size={21} />}
        title={account.label}
        subtitle={`${pct}% left ${!low || low === week ? "this week" : `in the ${low.label} window`}`}
        chevron
        onClick={openAllowance}
      />
    );
  }
  return (
    <ListRow
      data-account-ref={account.id}
      leading={<Settings2 size={17} aria-hidden="true" />}
      title={<span className="nx-mgr-inline">{mark}</span>}
      subtitle="Settings changed on this machine"
      chevron
      onClick={() => openAccount(account.id)}
    />
  );
}

function AccountPage({
  account,
  identities,
  prefs,
  now,
  busy,
  togglePin,
  openAllowance,
  openAttach,
  onOpenProfile,
  rename,
  setProxy,
  signInAgain,
  setPaused,
  detach,
  refreshUsage,
  remove,
}: {
  account: AccountView;
  identities: Map<string, NexusManagerMemberOption>;
  prefs: NexusManagerPreferences;
  now: number;
  busy: boolean;
  togglePin: (id: string) => void;
  openAllowance: () => void;
  openAttach: () => void;
  onOpenProfile?: (agentId: string) => void;
  rename: (label: string) => void;
  setProxy: (proxyUrl: string | null) => void;
  signInAgain?: () => void;
  setPaused: (paused: boolean) => void;
  detach: (agentId: string) => void;
  refreshUsage: () => void;
  /** Only where Nexus can do it. */
  remove?: () => void;
}) {
  const [label, setLabel] = useState(account.label);
  const savedProxy = displayProxyUrl(account.proxyUrl);
  const [proxy, setProxyDraft] = useState(savedProxy);
  const [proxyError, setProxyError] = useState<string | null>(null);
  const [confirmPause, setConfirmPause] = useState(false);
  const [detaching, setDetaching] = useState<string | null>(null);
  useEffect(() => setLabel(account.label), [account.label]);
  useEffect(() => setProxyDraft(savedProxy), [savedProxy]);
  const paused = account.status === "disabled";
  const draft = label.trim();
  const proxyChanged = proxy.trim() !== savedProxy;
  const labelChanged = Boolean(draft) && draft !== account.label;
  const checked = agoWords(account.lastVerifiedAt);
  return (
    <div className="nx-split" data-testid="nexus-manager-account" data-account-ref={account.id}>
      <div className="nx-stack">
        <Panel title="Account details">
          <form
            className="nx-mgr-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (proxyChanged) {
                const parsed = parseProxyUrl(proxy);
                if ("error" in parsed) {
                  setProxyError(parsed.error);
                  return;
                }
                setProxyError(null);
                setProxy(parsed.value);
              }
              if (labelChanged) rename(draft);
            }}
          >
            <FormField className="nx-field" label="Display name">
              <Input
                value={label}
                maxLength={64}
                disabled={busy}
                onChange={(event) => setLabel(event.currentTarget.value)}
              />
            </FormField>
            <ProxyField
              className="nx-field"
              value={proxy}
              onChange={setProxyDraft}
              error={proxyError}
              disabled={busy}
            />
            <p className="nx-panel-note">
              Renaming this account keeps its agents, allowance and pins intact.
            </p>
            <div className="nx-page-actions">
              <Button type="submit" variant="primary" disabled={busy || !draft || (!labelChanged && !proxyChanged)}>
                Save
              </Button>
              {signInAgain ? (
                <Button type="button" variant="outline" disabled={busy} onClick={signInAgain}>
                  <LogIn size={14} aria-hidden="true" />
                  Sign in again
                </Button>
              ) : null}
              {paused ? (
                <Button type="button" variant="outline" disabled={busy} onClick={() => setPaused(false)}>
                  <Play size={14} aria-hidden="true" />
                  Resume
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  aria-expanded={confirmPause}
                  onClick={() => setConfirmPause(!confirmPause)}
                >
                  <Pause size={14} aria-hidden="true" />
                  Pause
                </Button>
              )}
              {remove && account.profileMode !== "host_default" ? (
                <Button type="button" variant="outline" disabled={busy} onClick={remove}>
                  <Trash2 size={14} aria-hidden="true" />
                  Remove
                </Button>
              ) : null}
            </div>
            {remove && account.profileMode === "host_default" ? (
              <p className="nx-panel-note">This is the computer’s own account. You can sign it out or change it, but not remove it.</p>
            ) : null}
            {confirmPause && !paused ? (
              <InsetBox layout="inline" role="group" aria-label="Pause account">
                <p>New sessions will stop using {account.label}.</p>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setConfirmPause(false);
                    setPaused(true);
                  }}
                >
                  Confirm pause
                </Button>
              </InsetBox>
            ) : null}
          </form>
        </Panel>
        <Panel
          title="Attached agents"
          action={
            <Button variant="outline" size="sm" onClick={openAttach}>
              <Plus size={14} aria-hidden="true" />
              Attach
            </Button>
          }
        >
          {account.attachedIdentities.length ? (
            account.attachedIdentities.map((agent) => {
              const known = identities.get(agent.agentId);
              const name = humanAgentName(agent.name || known?.name, agent.agentId);
              return (
                <ListRow
                  key={agent.agentId}
                  data-agent-id={agent.agentId}
                  leading={<AgentAvatar seed={known?.avatar ?? name} />}
                  title={
                    onOpenProfile ? (
                      <button
                        type="button"
                        className="nx-list-title-btn"
                        onClick={() => onOpenProfile(agent.agentId)}
                      >
                        {name}
                      </button>
                    ) : (
                      name
                    )
                  }
                  subtitle={known?.role}
                  trailing={
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      aria-expanded={detaching === agent.agentId}
                      onClick={() => setDetaching(detaching === agent.agentId ? null : agent.agentId)}
                    >
                      Detach
                    </Button>
                  }
                  extra={
                    detaching === agent.agentId ? (
                      <InsetBox layout="stacked">
                        <p>{afterDetaching(name)}</p>
                        <Button
                          variant="outline"
                          disabled={busy}
                          onClick={() => {
                            setDetaching(null);
                            detach(agent.agentId);
                          }}
                        >
                          Detach {name}
                        </Button>
                      </InsetBox>
                    ) : undefined
                  }
                />
              );
            })
          ) : (
            <p className="nx-panel-note">No agents use this account yet.</p>
          )}
        </Panel>
      </div>
      <div className="nx-stack">
        <Panel title="Remaining allowance">
          {hasReading(account, now) ? (
            <AllowanceReading account={account} now={now} />
          ) : (
            <p className="nx-panel-note">No reading reported yet.</p>
          )}
          <div className="nx-page-actions">
            <Button variant="outline" onClick={openAllowance}>
              <ArrowUpRight size={14} aria-hidden="true" />
              All windows
            </Button>
            {!hasReading(account, now) ? (
              <Button variant="outline" disabled={busy} onClick={refreshUsage}>
                <RefreshCw size={14} aria-hidden="true" />
                Refresh
              </Button>
            ) : null}
          </div>
        </Panel>
        <Panel title="Monitoring">
          <ToggleRow
            title="Pin to usage strip"
            subtitle="Show this account separately."
            checked={prefs.pinnedAccountRefs.includes(account.id)}
            onChange={() => togglePin(account.id)}
          />
          <ListRow
            leading={<FolderLock size={17} aria-hidden="true" />}
            title="Profile"
            subtitle={
              account.profileMode === "isolated"
                ? "Isolated on this machine"
                : "Uses this machine's default sign-in"
            }
          />
          <ListRow
            leading={<Clock size={17} aria-hidden="true" />}
            title="Last checked"
            subtitle={checked ?? "Not checked yet"}
          />
        </Panel>
      </div>
    </div>
  );
}

function AttachPage({
  account,
  accounts,
  identities,
  initialAgentId,
  now,
  busy,
  error,
  prefs,
  onCancel,
  onAttach,
}: {
  account: AccountView;
  accounts: AccountView[];
  identities: NexusManagerMemberOption[];
  initialAgentId?: string;
  now: number;
  busy: boolean;
  error: ReactNode;
  prefs: NexusManagerPreferences;
  onCancel: () => void;
  onAttach: (agentId: string) => void;
}) {
  const options = [...identities].sort((a, b) => a.name.localeCompare(b.name));
  const attached = (agentId: string) =>
    account.attachedIdentities.some((agent) => agent.agentId === agentId);
  const [agentId, setAgentId] = useState(
    () =>
      (initialAgentId && options.some((o) => o.agentId === initialAgentId) && initialAgentId) ||
      options.find((o) => !attached(o.agentId))?.agentId ||
      options[0]?.agentId ||
      "",
  );
  const chosen = options.find((o) => o.agentId === agentId);
  const current = accounts.find(
    (other) =>
      other.id !== account.id &&
      other.harness === account.harness &&
      other.attachedIdentities.some((agent) => agent.agentId === agentId),
  );
  const pill = accountPill(account, prefs);
  const { week } = accountWindows(account, now);
  const harness = harnessName(account.harness);
  return (
    <FocusCard
      data-testid="nexus-manager-attach"
      icon={<Link2 size={22} />}
      title="Attach an account"
      subtitle={`Choose which identity should use ${account.label} for new ${harness} sessions.`}
      footer={
        <>
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={busy || !agentId || attached(agentId)}
            onClick={() => onAttach(agentId)}
          >
            Attach {account.label}
          </Button>
        </>
      }
    >
      <ListRow
        leading={<Code2 size={17} aria-hidden="true" />}
        title={
          <span className="nx-mgr-inline">
            {account.label}
            <HarnessMark harness={account.harness} size={16} />
          </span>
        }
        subtitle={
          week?.value != null
            ? `${Math.round(week.value)}% left this week`
            : hasReading(account, now)
              ? "Allowance reported"
              : "No reading reported yet"
        }
        trailing={<StatusPill tone={pill.tone}>{pill.label}</StatusPill>}
      />
      {options.length ? (
        <FormField className="nx-field" label="Agent identity">
          <Select value={agentId} disabled={busy} onChange={(event) => setAgentId(event.currentTarget.value)}>
            {options.map((option) => (
              <option key={option.agentId} value={option.agentId}>
                {option.name}
              </option>
            ))}
          </Select>
        </FormField>
      ) : (
        <p className="nx-panel-note">No agents on this Gateway yet.</p>
      )}
      <p className="nx-panel-note">
        {chosen && attached(chosen.agentId)
          ? `${chosen.name} already uses ${account.label}.`
          : `Running sessions keep their original account. Review this change before confirming.${
              chosen && current ? ` ${chosen.name} uses ${current.label} now.` : ""
            }`}
      </p>
      {error}
    </FocusCard>
  );
}
