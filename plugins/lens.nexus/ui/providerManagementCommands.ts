/**
 * Separated side-effect commands for Settings > Provider Management.
 *
 * All account mutations flow through the shared `AgentAccountStore` or the
 * single Nexus Manager client and dispatch `ACCOUNTS_CHANGED` so every viewer
 * (Provider Management, Agents page, Agent page, Chat Header Card) refreshes
 * in unison. Sign-in flows use the existing `AccountSignInDialog` directly so
 * every sign-in stays bound to the Nexus it opened with and never keeps
 * sign-in addresses in a second store.
 */

import { accountErrorText } from "./accountSignIn";
import { getAgentAccountStore } from "./agentAccountStore";
import {
  ACCOUNTS_CHANGED,
  createNexusManagerClient,
  forgetAccount,
  type AccountRemoval,
  type AccountRemoved,
  type LoginHarnessView,
} from "./nexusManagerApi";
import { updateManagerPreferences } from "./managerPreferencesStore";
import { openProfile } from "./components/NexusDirectory";
import type { NexusMember } from "./model";
import type { NexusUi } from "./runtime";

export type BatchAccountRefreshResult = Readonly<{
  succeeded: readonly string[];
  failed: readonly Readonly<{ accountId: string; reason: string }>[];
}>;

export type BatchAgentMoveResult = Readonly<{
  succeeded: readonly string[];
  failed: readonly Readonly<{ agentId: string; reason: string }>[];
}>;

function notifyAccountsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(ACCOUNTS_CHANGED));
  }
}

function clientFor(ui: NexusUi) {
  if (!ui.ctx?.backend) {
    throw new Error("Account management backend is unavailable");
  }
  return createNexusManagerClient(ui.ctx.backend, { waitForLocalSource: () => typeof ui.waitForLocalAgentSource === "function" ? ui.waitForLocalAgentSource(null, null) : Promise.resolve("remote" as const) });
}

export async function refreshAccountUsageCommand(
  ui: NexusUi,
  accountId: string,
): Promise<void> {
  await clientFor(ui).refreshUsage(accountId);
  notifyAccountsChanged();
}

/**
 * Refreshes every requested account, continues past individual failures,
 * always announces `ACCOUNTS_CHANGED` at the end, and reports which accounts
 * succeeded and which failed with plain-word reasons.
 */
export async function refreshAllAccountsUsageCommand(
  ui: NexusUi,
  accountIds: readonly string[],
): Promise<BatchAccountRefreshResult> {
  const client = clientFor(ui);
  const succeeded: string[] = [];
  const failed: Array<{ accountId: string; reason: string }> = [];
  try {
    const settled = await Promise.allSettled(
      accountIds.map((id) => client.refreshUsage(id)),
    );
    settled.forEach((entry, index) => {
      const accountId = accountIds[index]!;
      if (entry.status === "fulfilled") {
        succeeded.push(accountId);
      } else {
        failed.push({
          accountId,
          reason: accountErrorText(
            entry.reason,
            "Could not check this account right now.",
          ),
        });
      }
    });
  } finally {
    notifyAccountsChanged();
  }
  return { succeeded, failed };
}

export async function renameAccountCommand(
  ui: NexusUi,
  accountId: string,
  label: string,
): Promise<void> {
  const trimmed = label.trim().slice(0, 64);
  if (!trimmed) throw new Error("Enter a name first.");
  await clientFor(ui).renameAccount(accountId, trimmed);
  notifyAccountsChanged();
}

export async function pauseAccountCommand(
  ui: NexusUi,
  accountId: string,
): Promise<void> {
  await clientFor(ui).pauseAccount(accountId);
  notifyAccountsChanged();
}

export async function resumeAccountCommand(
  ui: NexusUi,
  accountId: string,
): Promise<void> {
  await clientFor(ui).resumeAccount(accountId);
  notifyAccountsChanged();
}

export async function setAccountProxyCommand(
  ui: NexusUi,
  accountId: string,
  proxyUrl: string | null,
): Promise<void> {
  const clean = proxyUrl?.trim() || null;
  await clientFor(ui).setAccountProxy(accountId, clean);
  notifyAccountsChanged();
}

/**
 * Moves one agent onto `targetAccountId` through the shared
 * `AgentAccountStore.attachAccount` method so all viewers share one mutation
 * path and refresh together.
 */
export async function moveAgentToAccountCommand(
  ui: NexusUi,
  agentId: string,
  targetAccountId: string,
): Promise<void> {
  await getAgentAccountStore(ui).attachAccount(agentId, targetAccountId);
}

/**
 * Moves every requested agent onto `targetAccountId` through the shared
 * `AgentAccountStore`. Continues past individual failures, always notifies
 * `ACCOUNTS_CHANGED` at the end so moved agents are announced, and returns
 * who moved and who did not with plain-word reasons.
 */
export async function moveAllAgentsToAccountCommand(
  ui: NexusUi,
  agentIds: readonly string[],
  targetAccountId: string,
): Promise<BatchAgentMoveResult> {
  const store = getAgentAccountStore(ui);
  const succeeded: string[] = [];
  const failed: Array<{ agentId: string; reason: string }> = [];
  try {
    for (const agentId of agentIds) {
      try {
        await store.attachAccount(agentId, targetAccountId);
        succeeded.push(agentId);
      } catch (error) {
        failed.push({
          agentId,
          reason: accountErrorText(
            error,
            "Could not move this agent right now.",
          ),
        });
      }
    }
  } finally {
    notifyAccountsChanged();
  }
  return { succeeded, failed };
}

export async function detachAgentAccountCommand(
  ui: NexusUi,
  agentId: string,
  harness: string,
): Promise<void> {
  await clientFor(ui).detachIdentityAccount(agentId, harness);
  notifyAccountsChanged();
}

export async function inspectAccountRemovalCommand(
  ui: NexusUi,
  accountId: string,
): Promise<AccountRemoval> {
  return clientFor(ui).removalOf(accountId);
}

export async function removeAccountCommand(
  ui: NexusUi,
  accountId: string,
  revision: string,
): Promise<AccountRemoved> {
  const res = await clientFor(ui).removeAccount(accountId, revision);
  if (res.outcome === "removed") {
    forgetAccount(accountId);
    notifyAccountsChanged();
  }
  return res;
}

export async function showKeptAccountFolderCommand(
  ui: NexusUi,
  accountId: string,
): Promise<void> {
  await clientFor(ui).showKept(accountId);
}

export async function listLoginHarnessesCommand(
  ui: NexusUi,
): Promise<readonly LoginHarnessView[]> {
  const res = await clientFor(ui).loginHarnesses();
  return Array.isArray(res.harnesses) ? res.harnesses : [];
}

export function toggleRailPinAccountCommand(
  accountId: string,
  allActiveIds: readonly string[],
): void {
  updateManagerPreferences((prev) => {
    const current =
      prev.stripCustomized || prev.pinnedAccountRefs.length > 0
        ? [...prev.pinnedAccountRefs]
        : [...allActiveIds];
    const has = current.includes(accountId);
    const next = has
      ? current.filter((id) => id !== accountId)
      : [...current, accountId];
    return {
      ...prev,
      stripCustomized: true,
      pinnedAccountRefs: next,
    };
  });
}

export function moveRailPinUpCommand(
  accountId: string,
  allActiveIds: readonly string[],
): void {
  updateManagerPreferences((prev) => {
    const current =
      prev.stripCustomized || prev.pinnedAccountRefs.length > 0
        ? [...prev.pinnedAccountRefs]
        : [...allActiveIds];
    const index = current.indexOf(accountId);
    if (index <= 0) return prev;
    const next = [...current];
    const [moved] = next.splice(index, 1);
    next.splice(index - 1, 0, moved!);
    return {
      ...prev,
      stripCustomized: true,
      pinnedAccountRefs: next,
    };
  });
}

export function stepAlertThresholdCommand(
  which: "warn" | "alert",
  delta: number,
): void {
  updateManagerPreferences((prev) => {
    if (which === "warn") {
      const warn = Math.max(
        prev.alertThreshold + 1,
        Math.min(95, prev.warnThreshold + delta),
      );
      return { ...prev, warnThreshold: warn };
    }
    const alert = Math.max(
      1,
      Math.min(prev.warnThreshold - 1, prev.alertThreshold + delta),
    );
    return { ...prev, alertThreshold: alert };
  });
}

export function openAgentProfileFromProvidersCommand(
  ui: NexusUi,
  member: NexusMember,
): void {
  openProfile(ui, member);
}

export function openHarnessFromProvidersCommand(
  ui: NexusUi,
  harness: string,
): void {
  ui.ctx.nav.openSurface(
    "nexus",
    { view: "harness-status", harness },
    { title: "Harness" },
  );
}

export async function restartAgentFromProvidersCommand(
  ui: NexusUi,
  member: NexusMember,
): Promise<void> {
  if (!ui.runAgentLifecycleAction) {
    throw new Error("Restarting agents is unavailable here.");
  }
  await ui.runAgentLifecycleAction(member, "restart");
}
