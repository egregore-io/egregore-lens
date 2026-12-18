// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UsageAccount } from "@/ports/usage/UsagePort";
import type { UsageData } from "./usagePresentation";
import { UsageQuickViewModal } from "./UsageQuickViewOverlay";
import { CliProxyPage } from "./CliProxyPage";
import { UsageStripEditor } from "./UsageStripEditor";
import { usageStripAccountLabel } from "./usageStripPreferences";

const mockUsageState: { value: UsageData } = {
  value: {
    accounts: [],
    warn: 40,
    alert: 15,
    loading: false,
    error: null,
    readFailed: false,
    refresh: vi.fn(async () => {}),
    setEnabled: vi.fn(async () => {}),
    setThresholds: vi.fn(async () => {}),
    addAccount: vi.fn(async () => 2),
    removeAccount: vi.fn(async () => {}),
    connectKey: vi.fn(async () => {}),
    beginSignIn: vi.fn(async () => ({ status: "unconfigured" as const })),
    completeSignIn: vi.fn(async () => ({ status: "pending" as const })),
    cancelSignIn: vi.fn(async () => ({ status: "cancelled" as const })),
    redeemReset: vi.fn(async () => "refused" as const),
    listActiveAgents: vi.fn(async () => ({ status: "available" as const, agents: [] })),
    renameAccount: vi.fn(async () => {}),
  } as unknown as UsageData,
};

vi.mock("@/ports/usage/UsagePort", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ports/usage/UsagePort")>();
  return {
    ...actual,
    useUsage: () => mockUsageState.value,
    useUsageStripPreference: () => null,
    saveUsageStripPreference: vi.fn(() => true),
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function makeAccount(
  provider: UsageAccount["provider"],
  slot: number,
  overrides: Partial<UsageAccount> = {},
): UsageAccount {
  return {
    provider,
    slot,
    enabled: true,
    connected: true,
    account_version: `v-${provider}-${slot}`,
    auth_state: "ok",
    stale: false,
    observed_at: Math.floor(Date.now() / 1000) - 30,
    next_check_at: null,
    plan: "Pro",
    reset_credits: null,
    windows: [{ key: "week", label: "1 week", percent_left: 80, remaining_amount: null, resets_at: null, weekly: true }],
    history: [],
    ...overrides,
  };
}

describe("harness account custom labels across Usage panel, CLI Manager, and Strip Editor", () => {
  it("UsageQuickViewOverlay shows custom labels and falls back to Account N when unset", () => {
    mockUsageState.value = {
      ...mockUsageState.value,
      accounts: [
        makeAccount("agy", 1, { label: "Personal" } as Partial<UsageAccount>),
        makeAccount("agy", 2, { label: "Corporate" } as Partial<UsageAccount>),
        makeAccount("agy", 4, { label: null } as Partial<UsageAccount>),
      ],
    };

    render(<UsageQuickViewModal overlayRef={{ kind: "usage-quick-view" }} close={() => {}} />);

    expect(screen.getByText("Personal")).toBeTruthy();
    expect(screen.getByText("Corporate")).toBeTruthy();
    expect(screen.getByText("Account 4")).toBeTruthy();
    expect(screen.queryByText("Account 1")).toBeNull();
    expect(screen.queryByText("Account 2")).toBeNull();
  });

  it("CliProxyPage displays custom labels, supports inline rename by slot, and handles duplicate labels", async () => {
    const renameAccount = vi.fn(async () => {});
    const removeAccount = vi.fn(async () => {});
    mockUsageState.value = {
      ...mockUsageState.value,
      accounts: [
        makeAccount("agy", 1, { label: "Work" } as Partial<UsageAccount>),
        makeAccount("agy", 2, { label: "Work" } as Partial<UsageAccount>),
      ],
      renameAccount,
      removeAccount,
    } as unknown as UsageData;

    render(<CliProxyPage section="accounts" onSection={() => {}} />);

    // Both accounts with the same label render cleanly.
    expect(screen.getAllByText("Work").length).toBeGreaterThanOrEqual(2);

    // Clicking Rename on slot 2 opens inline editor and saves via renameAccount(provider, slot, label).
    const renameButtons = screen.getAllByRole("button", { name: /Rename/i });
    fireEvent.click(renameButtons[1]!);
    const input = screen.getByRole("textbox", { name: /Account label/i });
    fireEvent.change(input, { target: { value: "Side Project" } });
    fireEvent.click(screen.getByRole("button", { name: /^Save$/i }));

    await waitFor(() => {
      expect(renameAccount).toHaveBeenCalledWith("agy", 2, "Side Project");
    });
    expect(removeAccount).not.toHaveBeenCalled();
  });

  it("UsageStripEditor displays custom labels while keeping strip preference keys provider:slot", () => {
    const accounts = [
      makeAccount("codex", 1, { label: "Corporate" } as Partial<UsageAccount>),
      makeAccount("agy", 2, { enabled: false, label: "Personal" } as Partial<UsageAccount>),
    ];
    mockUsageState.value = {
      ...mockUsageState.value,
      accounts,
    };

    expect(
      (usageStripAccountLabel as (key: string, list?: readonly UsageAccount[]) => string)(
        "codex:1",
        accounts,
      ),
    ).toBe("Codex · Corporate");

    render(<UsageStripEditor />);
    const shown = screen.getByRole("list", { name: "Shown on the strip" });
    expect(within(shown).getByText("Codex · Corporate")).toBeTruthy();
    const available = screen.getByRole("list", { name: "Available accounts" });
    expect(within(available).getByText("Antigravity · Personal")).toBeTruthy();
  });
});
