import { expect, it } from "vitest";
import { selectAgentAccountSummary } from "./agentSessionSelectors";
import type { AccountView } from "./nexusManagerApi";

it("shows an account that comes without a usage reading as one with no limit reported", () => {
  const current = { id: "acc_1", harness: "codex", label: "Work account" } as AccountView;
  expect(selectAgentAccountSummary({ current, accounts: [current], stale: false }))
    .toEqual({ status: "ready", accountLabel: "Work account", windows: [], stale: false });
});
