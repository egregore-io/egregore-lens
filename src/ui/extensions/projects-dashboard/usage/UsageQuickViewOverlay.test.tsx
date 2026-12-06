// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageAccount } from "@/ports/usage/UsagePort";
import { UsageQuickViewModal } from "./UsageQuickViewOverlay";
import { projectUsageStripWindows } from "./usageStripWindows";

const { usage, navigate } = vi.hoisted(() => ({
  usage: {
    accounts: [] as UsageAccount[],
    warn: 40,
    alert: 15,
    loading: false,
    readFailed: false,
    error: null as string | null,
  },
  navigate: vi.fn(),
}));

vi.mock("@/ports/usage/UsagePort", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/ports/usage/UsagePort")>(),
  useUsage: () => usage,
}));
vi.mock("@/stores/workbench/navigation/NavigationProvider", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/stores/workbench/navigation/NavigationProvider")>(),
  useNavigationOptional: () => ({ to: navigate }),
}));
vi.mock("./UsageStripEditor", () => ({
  UsageStripEditor: () => <div>Choose strip accounts</div>,
}));

const now = 1_800_000_000;

function account(provider: UsageAccount["provider"], overrides: Partial<UsageAccount> = {}): UsageAccount {
  return {
    provider,
    slot: 1,
    connected: true,
    account_version: "revision",
    enabled: true,
    stale: false,
    auth_state: "ok",
    windows: [{
      key: "seven_day",
      label: "7-day limit",
      percent_left: 64,
      remaining_amount: null,
      resets_at: now + 7200,
      weekly: true,
    }],
    observed_at: now - 30,
    next_check_at: now + 300,
    plan: null,
    reset_credits: null,
    history: [],
    ...overrides,
  };
}

function openUsage(close = vi.fn()) {
  render(<UsageQuickViewModal overlayRef={{ kind: "usage-quick-view" }} close={close} />);
  return close;
}

function rows(provider: string) {
  return within(screen.getByRole("list", { name: `${provider} accounts` })).getAllByRole("listitem");
}

describe("v23 CLI Manager Usage quick view", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    usage.accounts = [];
    usage.loading = usage.readFailed = false;
    usage.error = null;
    navigate.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("groups providers in a stable order and sorts accounts by slot within each group", () => {
    usage.accounts = [account("glm"), account("codex", { slot: 3 }), account("claude"), account("codex", { slot: 1 })];
    openUsage();
    expect(within(screen.getByRole("dialog")).getAllByRole("heading", { level: 3 }).map(heading => heading.textContent))
      .toEqual(["Claude", "Codex", "GLM"]);
    expect(within(rows("Codex")[0]).getByText("Account 1")).toBeTruthy();
    expect(within(rows("Codex")[1]).getByText("Account 3")).toBeTruthy();
  });

  it("shows one truthful auth state for Codex and GLM, including native readings", () => {
    usage.accounts = [
      account("codex", { connected: false, account_version: null }),
      account("codex", { slot: 2, auth_state: "expired", windows: [] }),
      account("glm", { connected: false, account_version: null }),
      account("glm", { slot: 2, auth_state: "no_access", windows: [] }),
    ];
    const close = openUsage();
    for (const provider of ["Codex", "GLM"]) {
      const signedIn = within(rows(provider)[0]);
      expect(signedIn.getByText("Signed in")).toBeTruthy();
      expect(signedIn.queryByRole("button", { name: /sign in/i })).toBeNull();
    }
    const expired = within(rows("Codex")[1]);
    expect(expired.getByText("Login expired")).toBeTruthy();
    expect(expired.queryByText("Signed in")).toBeNull();
    const noAccess = within(rows("GLM")[1]);
    expect(noAccess.getByText("No access on this plan")).toBeTruthy();
    expect(noAccess.queryByText("Signed in")).toBeNull();
    fireEvent.click(expired.getByRole("button", { name: "Sign in to Codex account 2" }));
    expect(close).toHaveBeenCalledWith({ restoreFocus: false });
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ params: { section: "accounts" } }));
  });

  it("clearly marks retained data and never infers sign-out from a failed refresh", () => {
    usage.readFailed = true;
    usage.accounts = [
      account("codex"),
      account("glm", { connected: false, auth_state: "not_seen", observed_at: null, windows: [] }),
    ];
    openUsage();
    const retained = rows("Codex")[0];
    expect(within(retained).getByText("Last known")).toBeTruthy();
    expect(within(retained).getByText("64% left")).toBeTruthy();
    expect(retained.querySelector(".lens-usage-quick-current-track")).toBeNull();
    const unverified = within(rows("GLM")[0]);
    expect(unverified.getByText("Usage unavailable")).toBeTruthy();
    expect(unverified.queryByRole("button", { name: /sign in/i })).toBeNull();
    expect(unverified.queryByText(/% left/)).toBeNull();
  });

  it("makes a live 2% reading explicit, distinguishes unavailable account 2, and preserves measured zero", () => {
    const [weekly] = account("agy").windows;
    usage.accounts = [
      account("agy", { windows: [{ ...weekly, percent_left: 2 }] }),
      account("agy", { slot: 2, auth_state: "not_seen", stale: true, observed_at: null, windows: [] }),
      account("agy", { slot: 3, windows: [{ ...weekly, percent_left: 0 }] }),
    ];
    openUsage();
    const [low, unavailable, zero] = rows("Antigravity");
    expect(within(low).getByText("2% left")).toBeTruthy();
    expect(within(low).getByText("Very low")).toBeTruthy();
    expect(within(unavailable).getByText("Connected")).toBeTruthy();
    expect(within(unavailable).getByText("Usage unavailable")).toBeTruthy();
    expect(within(unavailable).queryByText("0% left")).toBeNull();
    expect(within(zero).getByText("0% left")).toBeTruthy();
  });

  it("exposes both named allowance readings in the dialog without hovering the rail", () => {
    const [weekly] = account("codex").windows;
    const short = {
      ...weekly,
      key: "secondary",
      label: "5-hour limit",
      weekly: false,
      resets_at: now + 500,
      percent_left: 58,
    };
    usage.accounts = [
      account("codex", { windows: [{ ...weekly, percent_left: 0 }, short] }),
      account("codex", { slot: 2, windows: [{ ...weekly, percent_left: 0 }] }),
    ];
    openUsage();
    const dialog = within(screen.getByRole("dialog", { name: "Usage" }));
    expect(document.activeElement).toBe(dialog.getByRole("button", { name: "Edit strip" }));
    const [paired, weeklyOnly] = rows("Codex").map(row => within(row));
    expect(within(paired.getByText("1 week").parentElement!).getByText("0% left")).toBeTruthy();
    expect(within(paired.getByText("5 hours").parentElement!).getByText("58% left")).toBeTruthy();
    const unreported = within(weeklyOnly.getByText("5 hours").parentElement!);
    expect(unreported.getByText("Not reported")).toBeTruthy();
    expect(unreported.queryByText("0% left")).toBeNull();
  });

  it("does not treat a 301-second-old undated native 2% reading as current", () => {
    const [weekly] = account("codex").windows;
    usage.accounts = [
      account("codex", {
        observed_at: now - 301,
        windows: [{ ...weekly, resets_at: null, percent_left: 2 }],
      }),
    ];
    openUsage();
    const retained = rows("Codex")[0];
    expect(within(retained).getByText("2% left")).toBeTruthy();
    expect(within(retained).getByText("Last known")).toBeTruthy();
    expect(within(retained).queryByText("Very low")).toBeNull();
    expect(retained.querySelector(".lens-usage-quick-current-track")).toBeNull();
  });

  it("distinguishes an elapsed window from missing data and a disabled monitor", () => {
    const [weekly] = account("codex").windows;
    usage.accounts = [
      account("codex", { windows: [{ ...weekly, resets_at: now - 1, percent_left: 2 }] }),
      account("codex", { slot: 2, enabled: false }),
    ];
    openUsage();
    const [elapsed, disabled] = rows("Codex").map(row => within(row));
    expect(within(elapsed.getByText("1 week").parentElement!).getByText("Awaiting update")).toBeTruthy();
    expect(within(elapsed.getByText("5 hours").parentElement!).getByText("Not reported")).toBeTruthy();
    expect(elapsed.queryByText("2% left")).toBeNull();
    expect(disabled.getByText("Monitoring off")).toBeTruthy();
    expect(disabled.queryByText("64% left")).toBeNull();
  });

  it("retains an Antigravity native count of zero under its real bucket name without a rail percentage", () => {
    const native = account("agy", {
      connected: false,
      account_version: null,
      windows: [{
        key: "gemini-daily",
        label: "Gemini daily",
        percent_left: null,
        remaining_amount: 0,
        resets_at: now + 3600,
        weekly: false,
      }],
    });
    usage.accounts = [native];
    openUsage();

    const row = rows("Antigravity")[0];
    const daily = within(within(row).getByText("Gemini daily").parentElement!);
    expect(daily.getByText("0 left")).toBeTruthy();
    expect(daily.getByText("Resets in 1h 0m")).toBeTruthy();
    expect(daily.queryByText("0% left")).toBeNull();
    expect(daily.queryByText("Very low")).toBeNull();
    expect(row.querySelector(".lens-usage-quick-current-track")).toBeNull();
    expect(projectUsageStripWindows(native, now, false).map(({ status, percent }) => ({ status, percent }))).toEqual([
      { status: "unreported", percent: null },
      { status: "unreported", percent: null },
    ]);
  });

  it("keeps OpenCode and GLM monthly values under their producer labels and retains freshness", () => {
    const goMonthly = {
      key: "monthly",
      label: "Monthly",
      percent_left: 63,
      remaining_amount: null,
      resets_at: now + 7200,
      weekly: false,
    };
    const glmMonthly = {
      ...goMonthly,
      key: "monthly_tools",
      label: "Monthly tool calls",
      percent_left: 2,
      resets_at: null,
    };
    usage.accounts = [
      account("opencode-go", { windows: [goMonthly] }),
      account("glm", { windows: [glmMonthly], observed_at: now - 301 }),
      account("glm", { slot: 2, windows: [{ ...glmMonthly, resets_at: now - 1 }] }),
    ];
    openUsage();

    const openCode = within(rows("OpenCode Go")[0]);
    const monthly = within(openCode.getByText("Monthly").parentElement!);
    expect(monthly.getByText("63% left")).toBeTruthy();
    expect(monthly.getByText("Resets in 2h 0m")).toBeTruthy();
    const [retained, elapsed] = rows("GLM").map(row => within(row));
    const lastKnownTools = within(retained.getByText("Monthly tool calls").parentElement!);
    expect(lastKnownTools.getByText("2% left")).toBeTruthy();
    expect(lastKnownTools.getByText("Last known")).toBeTruthy();
    expect(lastKnownTools.queryByText("Very low")).toBeNull();
    const expiredTools = within(elapsed.getByText("Monthly tool calls").parentElement!);
    expect(expiredTools.getByText("Awaiting update")).toBeTruthy();
    expect(expiredTools.queryByText("2% left")).toBeNull();
    for (const entry of usage.accounts) {
      expect(projectUsageStripWindows(entry, now, false).map(reading => reading.status))
        .toEqual(["unreported", "unreported"]);
    }
  });

  it("opens and closes the strip editor without dismissing the quick view", () => {
    const close = openUsage();
    const edit = screen.getByRole("button", { name: "Edit strip" });
    expect(edit.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Choose strip accounts")).toBeNull();
    fireEvent.click(edit);
    expect(edit.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Choose strip accounts")).toBeTruthy();
    fireEvent.click(edit);
    expect(edit.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Choose strip accounts")).toBeNull();
    expect(close).not.toHaveBeenCalled();
  });
});
