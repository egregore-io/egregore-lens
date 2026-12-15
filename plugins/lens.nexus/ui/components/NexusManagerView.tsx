/**
 * Nexus Manager section inside `plugins/lens.nexus` (T-1310 §9 / T-976).
 *
 * Replaces the retired `plugins/lens.cli-manager` plugin. Talks strictly to Gateway's
 * neutral T-1234 `/api/v1/accounts*` and `/api/v1/identities/:agentId/accounts/*`
 * contract — works with any installed `accounts.provider` plugin, renders a neutral
 * empty state when none is installed, has zero login/OAuth UI, and never names any
 * third-party accounts plugin.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  alertToneForAccount,
  countManagerAlerts,
  createNexusManagerClient,
  loadNexusManagerPreferences,
  saveNexusManagerPreferences,
  type AccountView,
  type NexusManagerPreferences,
  type PluginBackend,
} from "../nexusManagerApi";

export type NexusManagerSection =
  | "accounts"
  | "usage"
  | "identities"
  | "proxy"
  | "secrets";

export interface NexusManagerMemberOption {
  agentId: string;
  name: string;
  harness?: string;
}

export interface NexusManagerViewProps {
  backend: PluginBackend;
  initialSection?: NexusManagerSection;
  availableIdentities?: NexusManagerMemberOption[];
  onBack?: () => void;
}

export const NEUTRAL_NO_PROVIDER_MESSAGE =
  "No accounts plugin installed — install an accounts plugin with 'nexus plugins add <source>'";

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

export function NexusManagerView({
  backend,
  initialSection = "accounts",
  availableIdentities = [],
  onBack,
}: NexusManagerViewProps) {
  const client = useMemo(() => createNexusManagerClient(backend), [backend]);
  const [section, setSection] = useState<NexusManagerSection>(initialSection);
  const [accounts, setAccounts] = useState<AccountView[]>([]);
  const [providerAvailable, setProviderAvailable] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftLabel, setDraftLabel] = useState("");
  const [attachAgentByAccount, setAttachAgentByAccount] = useState<Record<string, string>>({});
  const [prefs, setPrefs] = useState<NexusManagerPreferences>(() =>
    loadNexusManagerPreferences(),
  );

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await client.listAccounts();
      setProviderAvailable(res.providerAvailable);
      setAccounts(Array.isArray(res.accounts) ? res.accounts : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const updatePrefs = (next: NexusManagerPreferences) => {
    setPrefs(next);
    saveNexusManagerPreferences(next);
  };

  const togglePin = (accountRef: string) => {
    const pinned = prefs.pinnedAccountRefs.includes(accountRef)
      ? prefs.pinnedAccountRefs.filter((id) => id !== accountRef)
      : [...prefs.pinnedAccountRefs, accountRef];
    updatePrefs({ ...prefs, pinnedAccountRefs: pinned });
  };

  const handleRenameSubmit = async (acc: AccountView) => {
    const trimmed = draftLabel.trim();
    if (!trimmed || trimmed === acc.label) {
      setEditingId(null);
      return;
    }
    setBusyId(acc.id);
    setError(null);
    try {
      const updated = await client.renameAccount(acc.id, trimmed);
      setAccounts((prev) => prev.map((row) => (row.id === acc.id ? updated : row)));
      setEditingId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handlePauseToggle = async (acc: AccountView) => {
    setBusyId(acc.id);
    setError(null);
    try {
      const updated =
        acc.status === "disabled"
          ? await client.resumeAccount(acc.id)
          : await client.pauseAccount(acc.id);
      setAccounts((prev) => prev.map((row) => (row.id === acc.id ? updated : row)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleRefreshUsage = async (acc: AccountView) => {
    setBusyId(acc.id);
    setError(null);
    try {
      const updated = await client.refreshUsage(acc.id);
      setAccounts((prev) => prev.map((row) => (row.id === acc.id ? updated : row)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleAttach = async (acc: AccountView) => {
    const agentId = (attachAgentByAccount[acc.id] ?? "").trim();
    if (!agentId) return;
    setBusyId(acc.id);
    setError(null);
    try {
      await client.attachIdentityAccount(agentId, acc.id, true);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDetach = async (agentId: string, harness: string, accId: string) => {
    setBusyId(accId);
    setError(null);
    try {
      await client.detachIdentityAccount(agentId, harness);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const groupedByHarness = useMemo(() => {
    const map = new Map<string, AccountView[]>();
    for (const acc of accounts) {
      const list = map.get(acc.harness) ?? [];
      list.push(acc);
      map.set(acc.harness, list);
    }
    return Array.from(map.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [accounts]);

  const alertCounts = useMemo(() => countManagerAlerts(accounts, prefs), [accounts, prefs]);

  return (
    <div className="lens-nexus-manager" data-testid="nexus-manager-view">
      <header className="lens-nexus-manager-header">
        <div className="lens-nexus-manager-title-row">
          {onBack ? (
            <button type="button" onClick={onBack} className="lens-nexus-manager-back">
              Back to Nexus
            </button>
          ) : null}
          <h1>Nexus Manager</h1>
          {alertCounts.total > 0 ? (
            <span
              className="lens-nexus-manager-alert-badge"
              data-tone={alertCounts.critical > 0 ? "alert" : "warn"}
              data-testid="nexus-manager-alert-count"
            >
              {alertCounts.total} alert{alertCounts.total === 1 ? "" : "s"}
            </span>
          ) : null}
        </div>
        <nav aria-label="Nexus Manager sections" className="lens-nexus-manager-tabs">
          {(
            [
              ["accounts", "Accounts"],
              ["usage", "Usage & Allowance"],
              ["identities", "Identities"],
              ["proxy", "Proxying"],
              ["secrets", "Secrets"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-current={section === id ? "page" : undefined}
              className={`lens-nexus-manager-tab${section === id ? " is-active" : ""}`}
              onClick={() => setSection(id)}
            >
              {label}
            </button>
          ))}
        </nav>
      </header>

      {error ? (
        <div role="alert" className="lens-nexus-manager-error">
          {error}
        </div>
      ) : null}

      {loading && providerAvailable === null ? (
        <p className="lens-nexus-manager-muted">Loading Nexus Manager…</p>
      ) : null}

      {section === "accounts" || section === "usage" ? (
        providerAvailable === false ? (
          <section
            className="lens-nexus-manager-empty"
            data-testid="nexus-manager-no-provider"
          >
            <h2>Accounts Provider</h2>
            <p>{NEUTRAL_NO_PROVIDER_MESSAGE}</p>
          </section>
        ) : section === "accounts" ? (
          <section data-testid="nexus-manager-accounts-section">
            {groupedByHarness.length === 0 && !loading ? (
              <p className="lens-nexus-manager-muted">
                No accounts registered in the active accounts provider yet.
              </p>
            ) : (
              groupedByHarness.map(([harness, list]) => (
                <div key={harness} className="lens-nexus-manager-group" data-harness={harness}>
                  <h2>{harness}</h2>
                  {list.map((acc) => {
                    const isPinned = prefs.pinnedAccountRefs.includes(acc.id);
                    const isEditing = editingId === acc.id;
                    const busy = busyId === acc.id;
                    return (
                      <article
                        key={acc.id}
                        className="lens-nexus-manager-card"
                        data-account-ref={acc.id}
                      >
                        <div className="lens-nexus-manager-card-top">
                          {isEditing ? (
                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                void handleRenameSubmit(acc);
                              }}
                            >
                              <input
                                aria-label={`Rename ${acc.label}`}
                                value={draftLabel}
                                onChange={(e) => setDraftLabel(e.target.value)}
                                maxLength={64}
                                disabled={busy}
                              />
                              <button type="submit" disabled={busy}>
                                Save label
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingId(null)}
                                disabled={busy}
                              >
                                Cancel
                              </button>
                            </form>
                          ) : (
                            <div className="lens-nexus-manager-label-row">
                              <strong>{acc.label}</strong>
                              <code className="lens-nexus-manager-ref">{acc.id}</code>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  setEditingId(acc.id);
                                  setDraftLabel(acc.label);
                                }}
                              >
                                Rename
                              </button>
                            </div>
                          )}
                          <div className="lens-nexus-manager-meta">
                            <span data-status={acc.status}>{acc.status}</span>
                            <span>{acc.profileMode}</span>
                            {acc.expectedHandle ? <span>{acc.expectedHandle}</span> : null}
                            <span>config v{acc.configVersion}</span>
                            {acc.configDrifted ? (
                              <span data-tone="warn">config drifted</span>
                            ) : null}
                          </div>
                        </div>

                        {acc.status === "pending_signin" && acc.signinHint ? (
                          <p className="lens-nexus-manager-signin-hint">{acc.signinHint}</p>
                        ) : null}

                        <div className="lens-nexus-manager-attached">
                          <span>Attached identities:</span>
                          {acc.attachedIdentities.length === 0 ? (
                            <span className="lens-nexus-manager-muted">None</span>
                          ) : (
                            <ul>
                              {acc.attachedIdentities.map((idView) => (
                                <li key={idView.agentId}>
                                  <span>
                                    {idView.name ?? idView.agentId} ({idView.agentId})
                                    {idView.presence ? ` · ${idView.presence}` : ""}
                                  </span>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() =>
                                      void handleDetach(idView.agentId, acc.harness, acc.id)
                                    }
                                  >
                                    Detach
                                  </button>
                                </li>
                              ))}
                            </ul>
                          )}
                          <div className="lens-nexus-manager-attach-row">
                            {availableIdentities.length > 0 ? (
                              <select
                                aria-label={`Select identity for ${acc.label}`}
                                value={attachAgentByAccount[acc.id] ?? ""}
                                onChange={(e) =>
                                  setAttachAgentByAccount((prev) => ({
                                    ...prev,
                                    [acc.id]: e.target.value,
                                  }))
                                }
                              >
                                <option value="">Attach to identity…</option>
                                {availableIdentities.map((m) => (
                                  <option key={m.agentId} value={m.agentId}>
                                    {m.name} ({m.agentId})
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <input
                                aria-label={`Identity ID for ${acc.label}`}
                                placeholder="agt_..."
                                value={attachAgentByAccount[acc.id] ?? ""}
                                onChange={(e) =>
                                  setAttachAgentByAccount((prev) => ({
                                    ...prev,
                                    [acc.id]: e.target.value,
                                  }))
                                }
                              />
                            )}
                            <button
                              type="button"
                              disabled={busy || !(attachAgentByAccount[acc.id] ?? "").trim()}
                              onClick={() => void handleAttach(acc)}
                            >
                              Attach
                            </button>
                          </div>
                        </div>

                        <div className="lens-nexus-manager-actions">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handlePauseToggle(acc)}
                          >
                            {acc.status === "disabled" ? "Resume" : "Pause"}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleRefreshUsage(acc)}
                          >
                            Refresh usage
                          </button>
                          <button type="button" onClick={() => togglePin(acc.id)}>
                            {isPinned ? "Unpin from strip" : "Pin to strip"}
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              ))
            )}
          </section>
        ) : (
          <section data-testid="nexus-manager-usage-section">
            <div className="lens-nexus-manager-thresholds">
              <label>
                Warning threshold ({prefs.warnThreshold}%)
                <input
                  type="range"
                  min={2}
                  max={99}
                  value={prefs.warnThreshold}
                  onChange={(e) => {
                    const warn = Number(e.target.value);
                    const alert = Math.min(prefs.alertThreshold, warn - 1);
                    updatePrefs({ ...prefs, warnThreshold: warn, alertThreshold: alert });
                  }}
                />
              </label>
              <label>
                Critical alert threshold ({prefs.alertThreshold}%)
                <input
                  type="range"
                  min={1}
                  max={Math.max(1, prefs.warnThreshold - 1)}
                  value={prefs.alertThreshold}
                  onChange={(e) => {
                    const alert = Number(e.target.value);
                    updatePrefs({ ...prefs, alertThreshold: alert });
                  }}
                />
              </label>
            </div>
            {accounts.map((acc) => {
              const tone = alertToneForAccount(acc, prefs);
              return (
                <article
                  key={acc.id}
                  className="lens-nexus-manager-usage-card"
                  data-account-ref={acc.id}
                  data-tone={tone}
                >
                  <div className="lens-nexus-manager-label-row">
                    <strong>{acc.label}</strong>
                    <span>{acc.harness}</span>
                    <button
                      type="button"
                      disabled={busyId === acc.id}
                      onClick={() => void handleRefreshUsage(acc)}
                    >
                      Refresh
                    </button>
                  </div>
                  {acc.usage.windows.length === 0 ? (
                    <p className="lens-nexus-manager-muted">No allowance windows observed yet.</p>
                  ) : (
                    <ul>
                      {acc.usage.windows.map((win) => (
                        <li key={`${acc.id}:${win.label}`}>
                          <span>{win.label}</span>
                          <span>
                            {win.percentLeft !== null ? `${Math.round(win.percentLeft)}% left` : "—"}
                          </span>
                          {win.resetsAt ? <span>resets {win.resetsAt}</span> : null}
                        </li>
                      ))}
                    </ul>
                  )}
                </article>
              );
            })}
          </section>
        )
      ) : null}

      {section === "identities" ? (
        <section data-testid="nexus-manager-identities-section">
          <h2>Permanent Agent Identities</h2>
          <p>
            Manage permanent agent identities and operator-signed harness account attachments via
            the official identities plugin.
          </p>
        </section>
      ) : null}

      {section === "proxy" ? (
        <section data-testid="nexus-manager-proxy-section">
          <h2>Proxying &amp; Tool Interception</h2>
          <p>
            Per-agent egress routing and tool interception policies bind immutably to each
            launched session&apos;s resolved account reference.
          </p>
        </section>
      ) : null}

      {section === "secrets" ? (
        <section data-testid="nexus-manager-secrets-section">
          <h2>Tool &amp; API Secrets</h2>
          <p>
            Non-subscription API keys and MCP server secrets are managed separately from harness
            subscription accounts via the Nexus secrets vault.
          </p>
        </section>
      ) : null}
    </div>
  );
}
