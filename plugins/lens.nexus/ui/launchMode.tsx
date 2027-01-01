import { useState } from "react";
import { useHarnessAvailabilityFact, type HarnessAvailabilityRow } from "./harnessInventoryStore";
import type { LaunchableHarness } from "./model";
import type { NexusUi } from "./runtime";

type Program = Pick<HarnessAvailabilityRow, "kind" | "launchable">;

/** A single-mode program constrains the launch without changing the user's preference. */
export function useLaunchMode(ui: NexusUi, kind: LaunchableHarness, availability?: readonly Program[]) {
  const [terminal, setTerminal] = useState(false);
  const inventory = useHarnessAvailabilityFact(ui, { enabled: availability === undefined });
  const modes = (availability ?? inventory.harnesses).find(row => row.kind === kind)?.launchable;
  // Keep both choices available when Nexus has no mode information.
  const offers = modes?.headed || modes?.headless ? modes : { headed: true, headless: true };
  const headless = offers.headless && !(offers.headed && terminal);
  return { offers, headless, setTerminal };
}

export function LaunchModeChoices({ offers, headless, setTerminal }: ReturnType<typeof useLaunchMode>) {
  return (
    <div className="nx-newagent-chips" role="group" aria-label="Mode">
      {offers.headless && <button type="button" className="nx-newagent-chip"
        aria-pressed={headless} data-on={headless} onClick={() => setTerminal(false)}>Headless</button>}
      {offers.headed && <button type="button" className="nx-newagent-chip"
        aria-pressed={!headless} data-on={!headless} onClick={() => setTerminal(true)}>Headed</button>}
    </div>
  );
}
