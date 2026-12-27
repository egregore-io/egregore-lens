/**
 * Commands for the redesigned Harness page — strictly separate from
 * serializable facts and pure selectors.
 */

import { getAgentRamStore, saveAgentRamSettingsCommand } from "./agentRamStore";
import {
  openAgentFromAgentsPage,
  openHarnessFromAgentsPage,
  openNewAgentFromAgentsPage,
  openProviderManagementFromAgentsPage,
} from "./agentsPageCommands";
import { getHarnessInventoryStore } from "./harnessInventoryStore";
import { toLaunchableHarness } from "./harnessPageModel";
import {
  fromGbField,
  parseGoMemoryLimit,
  validateMemoryLimitPair,
} from "./memorySettingsApi";
import type { HarnessKind } from "./model";
import type { NexusUi } from "./runtime";

export type HarnessCommandResult = Readonly<
  | { ok: true }
  | { ok: false; error: string }
>;

export function openAgentsFromHarnessPage(
  ui: NexusUi,
  filterHarness?: HarnessKind,
): void {
  ui.ctx.nav.openSurface(
    "nexus",
    { view: "agents", ...(filterHarness ? { harness: filterHarness } : {}) },
    { title: "Agents" },
  );
}

export function switchHarnessPage(ui: NexusUi, harness: HarnessKind): void {
  openHarnessFromAgentsPage(ui, harness);
}

export function openNewAgentForHarness(ui: NexusUi, harness: HarnessKind): void {
  openNewAgentFromAgentsPage(ui, harness);
}

export function openAgentProfileFromHarness(
  ui: NexusUi,
  agentKey: string,
): void {
  openAgentFromAgentsPage(ui, agentKey);
}

export function openProviderManagementFromHarness(ui: NexusUi): void {
  openProviderManagementFromAgentsPage(ui);
}

export function refreshHarnessInventoryCommand(
  ui: NexusUi,
  harness: HarnessKind,
): void {
  const store = getHarnessInventoryStore(ui);
  store.invalidateAvailability();
  const launchable = toLaunchableHarness(harness);
  if (launchable) {
    store.invalidateModels(launchable, true);
  }
}

export async function saveHarnessRamLimitsCommand(
  ui: NexusUi,
  harness: HarnessKind,
  input: Readonly<{
    ownLimits: boolean;
    highGb: number;
    maxGb: number;
    agyCapGb?: number | null;
    agyGogc?: "50" | "100";
  }>,
): Promise<HarnessCommandResult> {
  const ramStore = getAgentRamStore(ui);
  const currentSettings = ramStore.getSnapshot().settings;
  if (!currentSettings) {
    return { ok: false, error: "RAM limits are not loaded yet." };
  }

  const nextHarnesses = { ...currentSettings.harnesses };
  const existing = nextHarnesses[harness] ?? {};

  if (input.ownLimits) {
    const highStr = fromGbField(String(input.highGb), "G");
    const maxStr = fromGbField(String(input.maxGb), "G");
    const checked = validateMemoryLimitPair(highStr, maxStr);
    if (!checked.ok) {
      return { ok: false, error: checked.error };
    }
    nextHarnesses[harness] = {
      ...existing,
      memoryHigh: checked.memoryHigh,
      memoryMax: checked.memoryMax,
    };
  } else {
    const { memoryHigh: _h, memoryMax: _m, ...rest } = existing;
    if (Object.keys(rest).length === 0) {
      delete nextHarnesses[harness];
    } else {
      nextHarnesses[harness] = rest;
    }
  }

  if (harness === "agy" && (input.agyCapGb !== undefined || input.agyGogc !== undefined)) {
    const entry = nextHarnesses.agy ?? {};
    const nextEnv = { ...(entry.env ?? {}) };
    if (input.agyCapGb !== undefined && input.agyCapGb !== null) {
      const capChecked = parseGoMemoryLimit(fromGbField(String(input.agyCapGb), "GiB"));
      if (!capChecked.ok) {
        return { ok: false, error: capChecked.error };
      }
      nextEnv.GOMEMLIMIT = capChecked.normalized;
    }
    if (input.agyGogc) {
      nextEnv.GOGC = input.agyGogc;
    }
    nextHarnesses.agy = { ...entry, env: nextEnv };
  }

  try {
    await saveAgentRamSettingsCommand(ui, {
      global: currentSettings.global,
      harnesses: nextHarnesses,
      agents: currentSettings.agents,
    });
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Could not save RAM limits.",
    };
  }
}
