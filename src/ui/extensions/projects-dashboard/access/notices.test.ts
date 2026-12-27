import { expect, it } from "vitest";
import type { UsageAccount } from "@/ports/usage/UsagePort";
import type { UsageData } from "../usage/usagePresentation";
import { nearlyUsedUp } from "./notices";

const NOW = 1_800_000_000_000;
const account = (extra: Partial<UsageAccount>, left: number | null): UsageAccount => ({
  provider: "claude", slot: 1, enabled: true, connected: true, account_version: "1", stale: false, auth_state: "ok",
  windows: [{ key: "week", label: "Week", weekly: true, percent_left: left, remaining_amount: null, resets_at: NOW / 1000 + 9000 }],
  observed_at: NOW / 1000, next_check_at: null, plan: null, reset_credits: null, history: [], ...extra,
});
const usage = (...accounts: UsageAccount[]) => ({ accounts, warn: 40, alert: 15, loading: false, error: null, readFailed: false }) as unknown as UsageData;

it("tells of an allowance below the mark, and of no other", () => {
  const told = nearlyUsedUp(usage(account({}, 8), account({ provider: "codex" }, 15), account({ provider: "agy", stale: true }, 2), account({ provider: "glm" }, null)), NOW, () => {});
  expect(told.map(({ text }) => text)).toEqual([expect.stringMatching(/8% left this week$/)]);
  expect(nearlyUsedUp({ ...usage(account({}, 8)), readFailed: true }, NOW, () => {})).toEqual([]);
});
