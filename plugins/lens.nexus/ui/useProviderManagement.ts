/**
 * Thin subscriber hook for Settings > Provider Management.
 *
 * Subscribes exclusively to the ONE shared `AgentAccountStore`, `NexusStore`,
 * `ManagerPreferencesStore`, and `ProxyActivityStore`. Keeps only ephemeral
 * page UI state (`view`, `search`, `selectedAccountId`, `expandedProviders`,
 * `activeSheet`, `busyKey`, `notice`, `restartedPendingAgents`). Data and
 * commands stay strictly apart.
 */

import { humanAgentName } from "@/lib/humanLabels";
import { useCallback, useMemo, useState } from "react";
import { accountErrorText } from "./accountSignIn";
import { useAgentAccountsFact } from "./agentAccountStore";
import { useNexusSnapshot } from "./hooks";
import { useManagerPreferences } from "./managerPreferencesStore";
import type { NexusMember } from "./model";
import {
  detachAgentAccountCommand,
  moveAgentToAccountCommand,
  moveAllAgentsToAccountCommand,
  moveRailPinUpCommand,
  openAgentProfileFromProvidersCommand,
  openHarnessFromProvidersCommand,
  pauseAccountCommand,
  refreshAccountUsageCommand,
  refreshAllAccountsUsageCommand,
  renameAccountCommand,
  restartAgentFromProvidersCommand,
  resumeAccountCommand,
  setAccountProxyCommand,
  stepAlertThresholdCommand,
  toggleRailPinAccountCommand,
} from "./providerManagementCommands";
import {
  buildProviderManagementViewModel,
  type ProviderAccountRowModel,
  type ProviderKey,
  type ProviderManagementViewModel,
} from "./providerManagementModel";
import { useProxyActivityFact } from "./proxyActivityStore";
import type { NexusUi } from "./runtime";

export type ProviderManagementViewMode = "cards" | "list";

export type ProviderManagementSheet =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "account"; accountId: string }>
  | Readonly<{ kind: "add"; providerKey: ProviderKey | null }>
  | Readonly<{ kind: "signin"; accountId: string }>
  | Readonly<{ kind: "remove"; accountId: string }>
  | Readonly<{ kind: "traffic"; accountId: string | null }>
  | Readonly<{ kind: "rail" }>;

export type ProviderManagementNotice = Readonly<{
  tone: "good" | "error";
  text: string;
  /** Optional agent that can be restarted immediately after a move. */
  restartMember?: NexusMember | null;
}>;

export type ProviderManagementHookState = Readonly<{
  loading: boolean;
  unavailable: boolean;
  view: ProviderManagementViewMode;
  search: string;
  selectedAccount: ProviderAccountRowModel | null;
  expandedProviders: ReadonlySet<ProviderKey>;
  sheet: ProviderManagementSheet;
  busyKey: string | null;
  notice: ProviderManagementNotice | null;
  model: ProviderManagementViewModel;
}>;

export type ProviderManagementHookActions = Readonly<{
  setView: (view: ProviderManagementViewMode) => void;
  setSearch: (query: string) => void;
  openAccount: (accountId: string) => void;
  openAddSheet: (providerKey?: ProviderKey | null) => void;
  openSignInSheet: (accountId: string) => void;
  openRemoveSheet: (accountId: string) => void;
  openTrafficSheet: (accountId?: string | null) => void;
  openRailSheet: () => void;
  closeSheet: () => void;
  dismissNotice: () => void;
  toggleProviderExpanded: (providerKey: ProviderKey) => void;
  refreshAccountUsage: (accountId: string) => Promise<void>;
  refreshAllUsage: () => Promise<void>;
  renameAccount: (accountId: string, label: string) => Promise<void>;
  pauseAccount: (accountId: string) => Promise<void>;
  resumeAccount: (accountId: string) => Promise<void>;
  setAccountProxy: (accountId: string, proxyUrl: string | null) => Promise<void>;
  moveAgent: (agentId: string, targetAccountId: string) => Promise<void>;
  moveAllAgents: (agentIds: readonly string[], targetAccountId: string) => Promise<void>;
  detachAgent: (agentId: string, harness: string) => Promise<void>;
  toggleRailPin: (accountId: string) => void;
  moveRailPinUp: (accountId: string) => void;
  stepThreshold: (which: "warn" | "alert", delta: number) => void;
  openAgentProfile: (member: NexusMember) => void;
  openHarness: (harness: string) => void;
  restartAgent: (member: NexusMember) => Promise<void>;
}>;

export function useProviderManagement(
  ui: NexusUi,
  options?: { initialAccountId?: string | null },
): Readonly<{
  state: ProviderManagementHookState;
  actions: ProviderManagementHookActions;
}> {
  const snapshot = useNexusSnapshot(ui.store);
  const accountsFact = useAgentAccountsFact(ui, { enabled: true });
  const prefs = useManagerPreferences();
  const proxyActivity = useProxyActivityFact(ui, { enabled: true });

  const [view, setViewState] = useState<ProviderManagementViewMode>("cards");
  const [search, setSearch] = useState("");
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(
    options?.initialAccountId ?? null,
  );
  const [expandedProviders, setExpandedProviders] = useState<Set<ProviderKey>>(
    () => new Set(),
  );
  const [sheet, setSheet] = useState<ProviderManagementSheet>(
    options?.initialAccountId
      ? { kind: "account", accountId: options.initialAccountId }
      : { kind: "none" },
  );
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<ProviderManagementNotice | null>(null);

  const model = useMemo(
    () =>
      buildProviderManagementViewModel({
        accounts: accountsFact.accounts,
        canRemove: accountsFact.canRemove === true,
        members: snapshot.members,
        runtimes: snapshot.runtimes,
        prefs,
        proxyActivity,
        search,
      }),
    [
      accountsFact.accounts,
      accountsFact.canRemove,
      snapshot.members,
      snapshot.runtimes,
      prefs,
      proxyActivity,
      search,
    ],
  );

  const selectedAccount = useMemo(() => {
    const bySelected = selectedAccountId
      ? model.filteredAccounts.find((a) => a.id === selectedAccountId) ??
        model.accounts.find((a) => a.id === selectedAccountId) ??
        null
      : null;
    return bySelected ?? model.filteredAccounts[0] ?? model.accounts[0] ?? null;
  }, [model.accounts, model.filteredAccounts, selectedAccountId]);

  const activeAccountIds = useMemo(
    () =>
      model.accounts
        .filter((a) => a.raw.status === "active")
        .map((a) => a.id),
    [model.accounts],
  );

  const accountLabelById = useMemo(
    () => new Map(model.accounts.map((a) => [a.id, a.label])),
    [model.accounts],
  );

  const memberByAgentId = useMemo(() => {
    const map = new Map<string, NexusMember>();
    for (const m of snapshot.members) {
      if (m.agentId) map.set(m.agentId, m);
    }
    return map;
  }, [snapshot.members]);

  const runMutation = useCallback(
    async (
      key: string,
      fn: () => Promise<ProviderManagementNotice | null>,
    ) => {
      if (busyKey !== null) return;
      setBusyKey(key);
      setNotice(null);
      try {
        const resultNotice = await fn();
        if (resultNotice) setNotice(resultNotice);
      } catch (error) {
        setNotice({
          tone: "error",
          text: accountErrorText(error, "Something went wrong. Try again."),
        });
      } finally {
        setBusyKey(null);
      }
    },
    [busyKey],
  );

  const setView = useCallback((next: ProviderManagementViewMode) => {
    setViewState(next);
    setSheet({ kind: "none" });
  }, []);

  const openAccount = useCallback(
    (accountId: string) => {
      setSelectedAccountId(accountId);
      if (view === "cards") {
        setSheet({ kind: "account", accountId });
      } else {
        setSheet({ kind: "none" });
      }
    },
    [view],
  );

  const toggleProviderExpanded = useCallback((providerKey: ProviderKey) => {
    setExpandedProviders((prev) => {
      const next = new Set(prev);
      if (next.has(providerKey)) next.delete(providerKey);
      else next.add(providerKey);
      return next;
    });
  }, []);

  const actions: ProviderManagementHookActions = useMemo(
    () => ({
      setView,
      setSearch,
      openAccount,
      openAddSheet: (providerKey = null) =>
        setSheet({ kind: "add", providerKey }),
      openSignInSheet: (accountId) => setSheet({ kind: "signin", accountId }),
      openRemoveSheet: (accountId) => setSheet({ kind: "remove", accountId }),
      openTrafficSheet: (accountId = null) =>
        setSheet({ kind: "traffic", accountId }),
      openRailSheet: () => setSheet({ kind: "rail" }),
      closeSheet: () => setSheet({ kind: "none" }),
      dismissNotice: () => setNotice(null),
      toggleProviderExpanded,
      refreshAccountUsage: (accountId) =>
        runMutation(`check:${accountId}`, async () => {
          await refreshAccountUsageCommand(ui, accountId);
          return { tone: "good", text: "Checked allowance." };
        }),
      refreshAllUsage: () =>
        runMutation("check:all", async () => {
          const res = await refreshAllAccountsUsageCommand(ui, activeAccountIds);
          if (res.failed.length === 0) {
            return { tone: "good", text: "Checked all active accounts." };
          }
          const failedList = res.failed
            .map(
              (item) =>
                `${accountLabelById.get(item.accountId) ?? "Account"} (${item.reason})`,
            )
            .join("; ");
          const prefix =
            res.succeeded.length > 0
              ? `Checked ${res.succeeded.length} ${res.succeeded.length === 1 ? "account" : "accounts"}. Could not check: `
              : "Could not check: ";
          return { tone: "error", text: `${prefix}${failedList}` };
        }),
      renameAccount: (accountId, label) =>
        runMutation(`rename:${accountId}`, async () => {
          await renameAccountCommand(ui, accountId, label);
          return { tone: "good", text: "Renamed." };
        }),
      pauseAccount: (accountId) =>
        runMutation(`pause:${accountId}`, async () => {
          await pauseAccountCommand(ui, accountId);
          return {
            tone: "good",
            text: "New sessions do not use it. Running ones go on.",
          };
        }),
      resumeAccount: (accountId) =>
        runMutation(`resume:${accountId}`, async () => {
          await resumeAccountCommand(ui, accountId);
          return { tone: "good", text: "Account resumed." };
        }),
      setAccountProxy: (accountId, proxyUrl) =>
        runMutation(`proxy:${accountId}`, async () => {
          await setAccountProxyCommand(ui, accountId, proxyUrl);
          return { tone: "good", text: "Route saved." };
        }),
      moveAgent: (agentId, targetAccountId) =>
        runMutation(`move:${agentId}`, async () => {
          await moveAgentToAccountCommand(ui, agentId, targetAccountId);
          const member = memberByAgentId.get(agentId) ?? null;
          const targetLabel =
            accountLabelById.get(targetAccountId) ?? "the chosen account";
          const agentLabel = member?.name ?? "This agent";
          return {
            tone: "good",
            text: `${agentLabel} will use ${targetLabel} from its next start.`,
            restartMember: member,
          };
        }),
      moveAllAgents: (agentIds, targetAccountId) =>
        runMutation("move:all", async () => {
          const res = await moveAllAgentsToAccountCommand(
            ui,
            agentIds,
            targetAccountId,
          );
          const targetLabel =
            accountLabelById.get(targetAccountId) ?? "the chosen account";
          const movedNames = res.succeeded.map(
            (id) => humanAgentName(memberByAgentId.get(id)?.name, id),
          );
          if (res.failed.length === 0) {
            return {
              tone: "good",
              text:
                movedNames.length === 1
                  ? `${movedNames[0]} will use ${targetLabel} from its next start.`
                  : `Moved ${movedNames.join(", ")} to ${targetLabel}. Counts from each agent's next start.`,
              restartMember:
                res.succeeded.length === 1
                  ? (memberByAgentId.get(res.succeeded[0]!) ?? null)
                  : null,
            };
          }
          const failedText = res.failed
            .map(
              (f) =>
                `${humanAgentName(memberByAgentId.get(f.agentId)?.name, f.agentId)} (${f.reason})`,
            )
            .join("; ");
          const movedPrefix =
            movedNames.length > 0
              ? `Moved ${movedNames.join(", ")} (counts from next start). Could not move: `
              : "Could not move: ";
          return { tone: "error", text: `${movedPrefix}${failedText}` };
        }),
      detachAgent: (agentId, harness) =>
        runMutation(`detach:${agentId}`, async () => {
          await detachAgentAccountCommand(ui, agentId, harness);
          const member = memberByAgentId.get(agentId) ?? null;
          return {
            tone: "good",
            text: `${member?.name ?? "Agent"} will use this computer's own login from its next start.`,
            restartMember: member,
          };
        }),
      toggleRailPin: (accountId) =>
        toggleRailPinAccountCommand(accountId, activeAccountIds),
      moveRailPinUp: (accountId) =>
        moveRailPinUpCommand(accountId, activeAccountIds),
      stepThreshold: (which, delta) => stepAlertThresholdCommand(which, delta),
      openAgentProfile: (member) =>
        openAgentProfileFromProvidersCommand(ui, member),
      openHarness: (harness) => openHarnessFromProvidersCommand(ui, harness),
      restartAgent: (member) =>
        runMutation(`restart:${member.agentId ?? member.name}`, async () => {
          await restartAgentFromProvidersCommand(ui, member);
          return {
            tone: "good",
            text: `${member.name} is starting again.`,
          };
        }),
    }),
    [
      setView,
      openAccount,
      toggleProviderExpanded,
      runMutation,
      ui,
      activeAccountIds,
      accountLabelById,
      memberByAgentId,
    ],
  );

  const state: ProviderManagementHookState = {
    loading: accountsFact.status === "idle" || accountsFact.status === "loading",
    unavailable: accountsFact.status === "unavailable",
    view,
    search,
    selectedAccount,
    expandedProviders,
    sheet,
    busyKey,
    notice,
    model,
  };

  return { state, actions };
}
