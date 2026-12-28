import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Plus } from "lucide-react";
import { HarnessIcon } from "@/ui/features/references/chips/HarnessIcon";
import { openSettingsLink } from "@/ui/features/app-pages/settings/settingsLinks";
import { signInHostFromUi } from "./accountSignIn";
import { useAgentAccountsFact } from "./agentAccountStore";
import { AccountSignInDialog, type SignInTarget } from "./components/AccountSignIn";
import { RemoveAccount } from "./components/RemoveAccount";
import { useNexusSnapshot } from "./hooks";
import { useManagerPreferences } from "./managerPreferencesStore";
import { ACCOUNTS_CHANGED, createNexusManagerClient } from "./nexusManagerApi";
import { NEXUS_PROVIDERS_SETTINGS_PAGE_ID } from "./nexusSettingsCommands";
import {
  buildProviderManagementViewModel,
  type ProviderAccountRowModel,
} from "./providerManagementModel";
import type { NexusUi } from "./runtime";

const MAX_ITEMS = 3;

function countWords(n: number, singular: string): string {
  return `${n} ${singular}${n === 1 ? "" : "s"}`;
}

function harnessKeyForLogin(providerKey: string): string {
  return providerKey === "antigravity" ? "agy" : providerKey;
}

function dispatchAccountsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(ACCOUNTS_CHANGED));
  }
}

export function ProfileAccountsSection({ ui }: { ui: NexusUi }) {
  const snapshot = useNexusSnapshot(ui.store);
  const accountsFact = useAgentAccountsFact(ui, { enabled: true });
  const prefs = useManagerPreferences();

  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [expandedLists, setExpandedLists] = useState<Record<string, boolean>>({});
  const [signInTarget, setSignInTarget] = useState<SignInTarget | null>(null);
  const [removeAccount, setRemoveAccount] = useState<ProviderAccountRowModel | null>(null);

  const signInHost = useMemo(() => signInHostFromUi(ui), [ui]);
  const managerClient = useMemo(
    () => (ui.ctx?.backend ? createNexusManagerClient(ui.ctx.backend) : null),
    [ui.ctx?.backend],
  );

  const model = useMemo(
    () =>
      buildProviderManagementViewModel({
        accounts: accountsFact.accounts,
        canRemove: accountsFact.canRemove === true,
        members: snapshot.members,
        runtimes: snapshot.runtimes,
        prefs,
        proxyActivity: {
          status: "idle",
          activity: null,
          policy: null,
          observedAt: null,
          revision: 0,
        },
        search: "",
      }),
    [
      accountsFact.accounts,
      accountsFact.canRemove,
      snapshot.members,
      snapshot.runtimes,
      prefs,
    ],
  );

  // Hide the entire section whenever the Accounts plugin / provider is off or unavailable.
  if (accountsFact.status !== "ready") {
    return null;
  }

  // Sort programs with any account needing sign-in first so nothing needing action is hidden.
  const orderedGroups = [...model.groups].sort((a, b) => {
    const aNeeds = a.accounts.some((item) => item.stateKind === "signin") ? 1 : 0;
    const bNeeds = b.accounts.some((item) => item.stateKind === "signin") ? 1 : 0;
    return bNeeds - aNeeds;
  });

  const showAllPrograms = Boolean(expandedLists["__programs__"]);
  const visibleGroups = showAllPrograms
    ? orderedGroups
    : orderedGroups.slice(0, MAX_ITEMS);

  const toggleGroup = (key: string) => {
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const toggleShowAll = (key: string) => {
    setExpandedLists((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <section
      className="lens-yp-sec"
      aria-label="Your accounts"
      data-settings-row="your-accounts"
      data-testid="profile-accounts-section"
    >
      <h2>
        Your accounts
        <small>from the plugin Accounts</small>
      </h2>

      {orderedGroups.length === 0 ? (
        <div className="lens-yp-row">
          <span className="lens-yp-t">
            <b>No accounts connected yet</b>
            <small>Add an account for any program you use in Lens.</small>
          </span>
        </div>
      ) : (
        visibleGroups.map((group) => {
          const orderedAccounts = [...group.accounts].sort((a, b) => {
            const aOff = a.stateKind === "signin" ? 1 : 0;
            const bOff = b.stateKind === "signin" ? 1 : 0;
            return bOff - aOff;
          });
          const needsCount = orderedAccounts.filter(
            (item) => item.stateKind === "signin",
          ).length;
          const totalAgents = orderedAccounts.reduce(
            (sum, item) => sum + item.agents.length,
            0,
          );
          const isCollapsed = Boolean(collapsed[group.providerKey]);
          const showAllGroup = Boolean(expandedLists[group.providerKey]);
          const shownAccounts = showAllGroup
            ? orderedAccounts
            : orderedAccounts.slice(0, MAX_ITEMS);

          return (
            <div key={group.providerKey} className="lens-yp-har">
              <div className="lens-yp-row lens-yp-hd">
                <button
                  type="button"
                  className="lens-yp-fold"
                  aria-expanded={!isCollapsed}
                  onClick={() => toggleGroup(group.providerKey)}
                >
                  <span className="lens-yp-logo" aria-hidden="true">
                    <HarnessIcon
                      harness={harnessKeyForLogin(group.providerKey)}
                      size={22}
                    />
                  </span>
                  <span className="lens-yp-t">
                    <b>{group.providerLabel}</b>
                    <small>
                      {countWords(orderedAccounts.length, "account")},{" "}
                      {totalAgents > 0 ? countWords(totalAgents, "agent") : "no agents"}
                      {needsCount > 0 ? (
                        <span className="lens-yp-bad">
                          {orderedAccounts.length > 1
                            ? `, ${needsCount} ${needsCount === 1 ? "needs" : "need"} a new sign-in`
                            : ", sign in again"}
                        </span>
                      ) : null}
                    </small>
                  </span>
                  <span className="lens-yp-turn" aria-hidden="true">
                    <ChevronDown size={16} />
                  </span>
                </button>
                <button
                  type="button"
                  className="lens-yp-btn lens-yp-btn-q lens-yp-btn-ic"
                  aria-label={`Add an account for ${group.providerLabel}`}
                  title={`Add an account for ${group.providerLabel}`}
                  disabled={!signInHost}
                  onClick={() =>
                    setSignInTarget({
                      harness: harnessKeyForLogin(group.providerKey),
                    })
                  }
                >
                  <Plus size={15} aria-hidden="true" />
                </button>
              </div>

              {isCollapsed ? null : (
                <ul>
                  {shownAccounts.map((account) => {
                    const signedOut = account.stateKind === "signin";
                    const agentCount = account.agents.length;
                    return (
                      <li
                        key={account.id}
                        className={signedOut ? "lens-yp-off" : undefined}
                      >
                        <span className="lens-yp-t">
                          <b>{account.label}</b>
                          <small>
                            {signedOut ? (
                              <span className="lens-yp-bad">Signed out</span>
                            ) : (
                              account.handle || "No address known"
                            )}
                          </small>
                        </span>
                        <span className="lens-yp-num">
                          {signedOut
                            ? ""
                            : agentCount > 0
                              ? countWords(agentCount, "agent")
                              : "Not in use"}
                        </span>
                        {signedOut ? (
                          <button
                            type="button"
                            className="lens-yp-btn"
                            disabled={!signInHost}
                            onClick={() =>
                              setSignInTarget({
                                account: {
                                  id: account.id,
                                  label: account.label,
                                  harness: account.raw.harness,
                                },
                              })
                            }
                          >
                            Sign in
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="lens-yp-btn lens-yp-btn-q"
                            disabled={!managerClient || !accountsFact.canRemove}
                            onClick={() => setRemoveAccount(account)}
                          >
                            Remove
                          </button>
                        )}
                      </li>
                    );
                  })}
                  {orderedAccounts.length > MAX_ITEMS ? (
                    <li className="lens-yp-rest">
                      <button
                        type="button"
                        className="lens-yp-more"
                        aria-expanded={showAllGroup}
                        onClick={() => toggleShowAll(group.providerKey)}
                      >
                        {showAllGroup
                          ? "Show fewer"
                          : `Show all ${orderedAccounts.length} accounts`}
                        <ChevronDown size={14} aria-hidden="true" />
                      </button>
                    </li>
                  ) : null}
                </ul>
              )}
            </div>
          );
        })
      )}

      {orderedGroups.length > MAX_ITEMS ? (
        <button
          type="button"
          className="lens-yp-more"
          aria-expanded={showAllPrograms}
          onClick={() => toggleShowAll("__programs__")}
        >
          {showAllPrograms
            ? "Show fewer"
            : `Show all ${orderedGroups.length} programs`}
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      ) : null}

      <div className="lens-yp-acts">
        <button
          type="button"
          className="lens-yp-btn"
          disabled={!signInHost}
          onClick={() => setSignInTarget({})}
        >
          <Plus size={14} aria-hidden="true" />
          Add another program
        </button>
        <button
          type="button"
          className="lens-yp-btn lens-yp-btn-q"
          onClick={() =>
            openSettingsLink({ pageId: NEXUS_PROVIDERS_SETTINGS_PAGE_ID })
          }
        >
          Provider Management
          <ChevronRight size={14} aria-hidden="true" />
        </button>
      </div>

      {signInTarget && signInHost ? (
        <AccountSignInDialog
          host={signInHost}
          target={signInTarget}
          onClose={() => setSignInTarget(null)}
          onSignedIn={() => {
            dispatchAccountsChanged();
          }}
        />
      ) : null}

      {removeAccount && managerClient ? (
        <RemoveAccount
          account={removeAccount.raw}
          accounts={model.accounts.map((a) => a.raw)}
          client={managerClient}
          nameOf={(agentId) =>
            snapshot.members.find((m) => m.agentId === agentId)?.name
          }
          onChanged={() => {
            dispatchAccountsChanged();
          }}
          onGone={() => {
            dispatchAccountsChanged();
            setRemoveAccount(null);
          }}
          onClose={() => setRemoveAccount(null)}
        />
      ) : null}
    </section>
  );
}
