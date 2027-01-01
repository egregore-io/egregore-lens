import { useEffect, useMemo, useRef, useState } from "react";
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
  type ProviderGroupModel,
} from "./providerManagementModel";
import type { NexusUi } from "./runtime";

const MAX_ITEMS = 3;

function countWords(n: number, singular: string): string {
  return `${n} ${singular}${n === 1 ? "" : "s"}`;
}

function needsSignInWords(agentCount: number): string {
  return `${agentCount} ${agentCount === 1 ? "agent needs" : "agents need"} a new sign-in`;
}

function harnessKeyForLogin(providerKey: string): string {
  return providerKey === "antigravity" ? "agy" : providerKey;
}

function dispatchAccountsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(ACCOUNTS_CHANGED));
  }
}

function groupHasSignedIn(group: ProviderGroupModel): boolean {
  return group.accounts.some((item) => item.stateKind !== "signin");
}

function groupAgentCount(group: ProviderGroupModel): number {
  return group.accounts.reduce((sum, item) => sum + item.agents.length, 0);
}

function compareGroups(a: ProviderGroupModel, b: ProviderGroupModel): number {
  const aIn = groupHasSignedIn(a) ? 1 : 0;
  const bIn = groupHasSignedIn(b) ? 1 : 0;
  if (aIn !== bIn) return bIn - aIn;
  const aAgents = groupAgentCount(a);
  const bAgents = groupAgentCount(b);
  if (aAgents !== bAgents) return bAgents - aAgents;
  return a.providerLabel.localeCompare(b.providerLabel, undefined, { sensitivity: "base" });
}

function accountSortRank(account: ProviderAccountRowModel): number {
  if (account.stateKind !== "signin") return 0;
  return account.agents.length > 0 ? 1 : 2;
}

function compareAccounts(a: ProviderAccountRowModel, b: ProviderAccountRowModel): number {
  const rankDiff = accountSortRank(a) - accountSortRank(b);
  if (rankDiff !== 0) return rankDiff;
  if (a.agents.length !== b.agents.length) return b.agents.length - a.agents.length;
  return a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
}

type FrozenOrder = {
  programs: string[];
  accountsByProgram: Record<string, string[]>;
};

function computeOrder(groups: readonly ProviderGroupModel[]): FrozenOrder {
  const sortedGroups = [...groups].sort(compareGroups);
  const accountsByProgram: Record<string, string[]> = {};
  for (const group of sortedGroups) {
    accountsByProgram[group.providerKey] = [...group.accounts]
      .sort(compareAccounts)
      .map((item) => item.id);
  }
  return {
    programs: sortedGroups.map((group) => group.providerKey),
    accountsByProgram,
  };
}

function groupHasBlockedAgents(group: ProviderGroupModel): boolean {
  return group.accounts.some(
    (item) => item.stateKind === "signin" && item.agents.length > 0,
  );
}

function groupShouldStartOpen(group: ProviderGroupModel): boolean {
  return groupHasSignedIn(group) || groupHasBlockedAgents(group);
}

function computeInitialCollapsed(groups: readonly ProviderGroupModel[]): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const group of groups) {
    out[group.providerKey] = !groupShouldStartOpen(group);
  }
  return out;
}

function visibleProgramGroups(
  orderedGroups: readonly ProviderGroupModel[],
  showAll: boolean,
): ProviderGroupModel[] {
  if (showAll || orderedGroups.length <= MAX_ITEMS) {
    return [...orderedGroups];
  }
  const top = orderedGroups.slice(0, MAX_ITEMS);
  const topKeys = new Set(top.map((group) => group.providerKey));
  // Programs whose signed-out accounts are still used by agents are never hidden behind "Show all".
  const extraBlocked = orderedGroups.filter(
    (group) => !topKeys.has(group.providerKey) && groupHasBlockedAgents(group),
  );
  return [...top, ...extraBlocked];
}

function visibleAccountsForGroup(
  orderedAccounts: readonly ProviderAccountRowModel[],
  showAll: boolean,
): ProviderAccountRowModel[] {
  if (showAll || orderedAccounts.length <= MAX_ITEMS) {
    return [...orderedAccounts];
  }
  const top = orderedAccounts.slice(0, MAX_ITEMS);
  const topIds = new Set(top.map((item) => item.id));
  // Signed-out accounts used by agents stand after signed-in ones and are never hidden behind "Show all".
  const extraBlocked = orderedAccounts.filter(
    (item) =>
      !topIds.has(item.id) &&
      item.stateKind === "signin" &&
      item.agents.length > 0,
  );
  return [...top, ...extraBlocked];
}

export function ProfileAccountsSection({ ui }: { ui: NexusUi }) {
  const snapshot = useNexusSnapshot(ui.store);
  const accountsFact = useAgentAccountsFact(ui, { enabled: true });
  const prefs = useManagerPreferences();

  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [expandedLists, setExpandedLists] = useState<Record<string, boolean>>({});
  const [signInTarget, setSignInTarget] = useState<SignInTarget | null>(null);
  const [removeAccount, setRemoveAccount] = useState<ProviderAccountRowModel | null>(null);
  const [frozenOrder, setFrozenOrder] = useState<FrozenOrder | null>(null);
  const [resortNonce, setResortNonce] = useState(0);
  const pendingResortRef = useRef(false);
  const lastAccountsRef = useRef(accountsFact.accounts);

  const signInHost = useMemo(() => signInHostFromUi(ui), [ui]);
  const managerClient = useMemo(
    () => (ui.ctx?.backend ? createNexusManagerClient(ui.ctx.backend, { waitForLocalSource: () => typeof ui.waitForLocalAgentSource === "function" ? ui.waitForLocalAgentSource(null, null) : Promise.resolve("remote" as const) }) : null),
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

  // Freeze order when the page first loads ready data, and re-sort ONLY after sign-in or removal.
  // Never jump order when live agent counts change while the page stays open.
  useEffect(() => {
    if (accountsFact.status !== "ready") return;
    const accountsChanged = lastAccountsRef.current !== accountsFact.accounts;
    lastAccountsRef.current = accountsFact.accounts;

    if (frozenOrder === null) {
      setFrozenOrder(computeOrder(model.groups));
      setCollapsed(computeInitialCollapsed(model.groups));
      pendingResortRef.current = false;
      return;
    }

    if (pendingResortRef.current && accountsChanged) {
      pendingResortRef.current = false;
      setFrozenOrder(computeOrder(model.groups));
      setCollapsed((prev) => {
        const next = { ...prev };
        for (const group of model.groups) {
          if (groupShouldStartOpen(group) && next[group.providerKey] === true) {
            next[group.providerKey] = false;
          } else if (!(group.providerKey in next)) {
            next[group.providerKey] = !groupShouldStartOpen(group);
          }
        }
        return next;
      });
    }
  }, [accountsFact.status, accountsFact.accounts, frozenOrder, model.groups, resortNonce]);

  const requestResort = () => {
    pendingResortRef.current = true;
    setResortNonce((n) => n + 1);
  };

  // Hide the entire section whenever the Accounts plugin / provider is off or unavailable.
  if (accountsFact.status !== "ready") {
    return null;
  }

  const effectiveOrder = frozenOrder ?? computeOrder(model.groups);
  const programRank = new Map(effectiveOrder.programs.map((key, idx) => [key, idx]));
  const orderedGroups = [...model.groups].sort((a, b) => {
    const aIdx = programRank.get(a.providerKey);
    const bIdx = programRank.get(b.providerKey);
    if (aIdx !== undefined && bIdx !== undefined) return aIdx - bIdx;
    if (aIdx !== undefined) return -1;
    if (bIdx !== undefined) return 1;
    return compareGroups(a, b);
  });

  const showAllPrograms = Boolean(expandedLists["__programs__"]);
  const collapsedGroups = visibleProgramGroups(orderedGroups, false);
  const visibleGroups = showAllPrograms ? orderedGroups : collapsedGroups;
  const hasHiddenPrograms = collapsedGroups.length < orderedGroups.length;

  const toggleGroup = (key: string, defaultCollapsed: boolean) => {
    setCollapsed((prev) => ({
      ...prev,
      [key]: !(prev[key] ?? defaultCollapsed),
    }));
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
          const accOrder = effectiveOrder.accountsByProgram[group.providerKey];
          const accRank = accOrder
            ? new Map(accOrder.map((id, idx) => [id, idx]))
            : null;
          const orderedAccounts = [...group.accounts].sort((a, b) => {
            if (accRank) {
              const aIdx = accRank.get(a.id);
              const bIdx = accRank.get(b.id);
              if (aIdx !== undefined && bIdx !== undefined) return aIdx - bIdx;
              if (aIdx !== undefined) return -1;
              if (bIdx !== undefined) return 1;
            }
            return compareAccounts(a, b);
          });
          const hasSignedIn = groupHasSignedIn(group);
          const blockedAgents = orderedAccounts.reduce(
            (sum, item) => sum + (item.stateKind === "signin" ? item.agents.length : 0),
            0,
          );
          const totalAgents = groupAgentCount(group);
          const defaultCollapsed = !groupShouldStartOpen(group);
          const isCollapsed = collapsed[group.providerKey] ?? defaultCollapsed;
          const showAllGroup = Boolean(expandedLists[group.providerKey]);
          const collapsedAccounts = visibleAccountsForGroup(orderedAccounts, false);
          const shownAccounts = showAllGroup ? orderedAccounts : collapsedAccounts;
          const hasHiddenAccounts = collapsedAccounts.length < orderedAccounts.length;

          return (
            <div key={group.providerKey} className="lens-yp-har" data-provider={group.providerKey}>
              <div className="lens-yp-row lens-yp-hd">
                <button
                  type="button"
                  className="lens-yp-fold"
                  aria-expanded={!isCollapsed}
                  onClick={() => toggleGroup(group.providerKey, defaultCollapsed)}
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
                      {hasSignedIn ? (
                        <>
                          {countWords(orderedAccounts.length, "account")},{" "}
                          {totalAgents > 0 ? countWords(totalAgents, "agent") : "no agents"}
                          {blockedAgents > 0 ? (
                            <span className="lens-yp-bad">
                              {`, ${needsSignInWords(blockedAgents)}`}
                            </span>
                          ) : null}
                        </>
                      ) : blockedAgents > 0 ? (
                        <>
                          {countWords(orderedAccounts.length, "account")}
                          <span className="lens-yp-bad">
                            {`, ${needsSignInWords(blockedAgents)}`}
                          </span>
                        </>
                      ) : (
                        <>
                          {countWords(orderedAccounts.length, "account")}, Not signed in
                        </>
                      )}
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
                    const needsUrgentSignIn = signedOut && agentCount > 0;
                    const quietSignedOut = signedOut && agentCount === 0;
                    return (
                      <li
                        key={account.id}
                        className={
                          needsUrgentSignIn
                            ? "lens-yp-off"
                            : quietSignedOut
                              ? "lens-yp-off-quiet"
                              : undefined
                        }
                      >
                        <span className="lens-yp-t">
                          <b>{account.label}</b>
                          <small>
                            {needsUrgentSignIn ? (
                              <span className="lens-yp-bad">
                                {needsSignInWords(agentCount)}
                              </span>
                            ) : quietSignedOut ? (
                              <span className="lens-yp-quiet">Not signed in</span>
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
                  {hasHiddenAccounts ? (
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

      {hasHiddenPrograms ? (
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
            requestResort();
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
            requestResort();
            dispatchAccountsChanged();
          }}
          onGone={() => {
            requestResort();
            dispatchAccountsChanged();
            setRemoveAccount(null);
          }}
          onClose={() => setRemoveAccount(null)}
        />
      ) : null}
    </section>
  );
}
